import { CYRILLIC } from '@alxwlw/plane-kit/testing';
import { LOCALES } from '@alxwlw/plane-kit/locale';
import { describe, expect, test } from 'bun:test';

import type { Tenant } from '../src/config.ts';
import { githubRollout } from '../src/github/rollout.ts';
import type { GitHubEvent } from '../src/github/webhook.ts';
import { tenantOf } from './config-fixture.ts';

type StatusEvent = Extract<GitHubEvent, { kind: 'deployment_status' }>;

const NOW = () => new Date('2026-10-28T12:00:00Z');
const SHA = 'abcdef0123456789abcdef0123456789abcdef01';

function event(state: StatusEvent['state'], deployment: Partial<StatusEvent['deployment']> = {}) {
	return {
		kind: 'deployment_status',
		appId: 1000001,
		deliveryId: 'd-1',
		installationId: 77,
		deployment: {
			id: 501,
			repo: 'acme/api',
			sha: SHA,
			environment: 'production',
			creator: 'github-actions[bot]',
			description: null,
			...deployment,
		},
		state,
		logUrl: 'https://example.com/deploys/501',
		at: '2026-10-28T11:59:00.000Z',
	} satisfies StatusEvent;
}

/** The incident signal of the rollout; null — no rollout, or one without an incident. */
const signalOf = (status: StatusEvent, tenant: Tenant, now?: () => Date) =>
	githubRollout(status, tenant, now)?.incident?.signal ?? null;

describe('githubRollout', () => {
	test('провал CI в production — инцидент deploy:<repo>:production, urgent', () => {
		expect(signalOf(event('failure'), tenantOf(), NOW)).toMatchObject({
			status: 'firing',
			source: 'github',
			at: '2026-10-28T12:00:00.000Z',
			key: 'deploy:acme/api:production',
			occurrence: '501',
			title: 'Деплой упал: acme/api → production · abcdef0',
			priority: 'urgent',
			label: 'deploy-failed',
			env: 'production',
		});
	});

	test('error — тоже провал; ссылка на лог в описании и в заметке', () => {
		const signal = signalOf(event('error'), tenantOf());
		expect(signal).toMatchObject({ status: 'firing' });
		const firing = signal as Extract<typeof signal, { status: 'firing' }>;
		expect(firing.bodyHtml).toBe(
			`<p>Репозиторий: <code>acme/api</code>, окружение: <code>production</code></p><p>Коммит: <a href="https://github.com/acme/api/commit/${SHA}">abcdef0</a></p><p><a href="https://example.com/deploys/501">Лог деплоя</a></p>`,
		);
		expect(firing.bodyHtml).toContain('<a href="https://example.com/deploys/501">Лог деплоя</a>');
		expect(firing.noteHtml).toBe(
			'<p>Деплой упал: <code>abcdef0</code>, <a href="https://example.com/deploys/501">Лог деплоя</a></p>',
		);
	});

	test('провал в staging — high', () => {
		const signal = signalOf(event('failure', { environment: 'staging', id: 502 }), tenantOf());
		expect(signal).toMatchObject({
			key: 'deploy:acme/api:staging',
			occurrence: '502',
			priority: 'high',
		});
	});

	test('окружение не из конфига — null', () => {
		expect(signalOf(event('failure', { environment: 'preview' }), tenantOf())).toBeNull();
	});

	test('репозиторий без правила — null', () => {
		expect(signalOf(event('failure', { repo: 'other/api' }), tenantOf())).toBeNull();
	});

	test('тенант без delivery — null', () => {
		expect(signalOf(event('failure'), tenantOf({ delivery: null }))).toBeNull();
	});

	test('без ссылки на лог — описание и заметка без неё', () => {
		const signal = signalOf({ ...event('failure'), logUrl: null }, tenantOf()) as Extract<
			ReturnType<typeof signalOf>,
			{ status: 'firing' }
		>;
		expect(signal.noteHtml).toBe('<p>Деплой упал: <code>abcdef0</code></p>');
		expect(signal.bodyHtml).not.toContain('Лог деплоя');
	});

	test('заголовок обрезается до 200 символов', () => {
		const repo = `acme/${'x'.repeat(300)}`;
		const tenant = tenantOf({
			delivery: {
				states: { review: 'In Review', done: 'Done' },
				hold: [],
				repos: [
					{ repo: 'acme/*', environments: [{ name: 'production', state: 'Done', release: true }] },
				],
				projects: {},
			},
		});
		const signal = signalOf(event('failure', { repo }), tenant) as Extract<
			ReturnType<typeof signalOf>,
			{ status: 'firing' }
		>;
		expect(Array.from(signal.title)).toHaveLength(200);
		expect(signal.title.endsWith('…')).toBe(true);
	});

	test('успех — Погас того же ключа', () => {
		expect(signalOf(event('success', { id: 503 }), tenantOf(), NOW)).toMatchObject({
			status: 'resolved',
			at: '2026-10-28T12:00:00.000Z',
			source: 'github',
			key: 'deploy:acme/api:production',
			noteHtml: '<p>Деплой снова проходит: <code>abcdef0</code></p>',
		});
	});

	test('промежуточные состояния — не выкат', () => {
		for (const state of ['in_progress', 'queued', 'pending', 'inactive'] as const) {
			expect(githubRollout(event(state), tenantOf())).toBeNull();
		}
	});
});

describe('githubRollout: the rollout around the signal', () => {
	test('a success is a live deploy whose fact takes `at` from the status', () => {
		// `at` is the status's own time: neither the processing time (NOW) nor anything else stands in.
		expect(githubRollout(event('success'), tenantOf(), NOW)).toMatchObject({
			source: 'github',
			state: 'live',
			environment: 'production',
			sha: SHA,
			title: 'acme/api → production · abcdef0',
			creator: 'github-actions[bot]',
			incident: { event: 'deployment.success' },
		});
		expect(githubRollout(event('success'), tenantOf(), NOW)?.work).toEqual({
			kind: 'deploy',
			fact: {
				repo: 'acme/api',
				environment: 'production',
				sha: SHA,
				deploymentId: 501,
				logUrl: 'https://example.com/deploys/501',
				at: '2026-10-28T11:59:00.000Z',
			},
		});
	});

	test('a success outside the rules: no environment, no incident, still a deploy', () => {
		const rollout = githubRollout(event('success', { environment: 'preview' }), tenantOf());
		expect(rollout).toMatchObject({
			state: 'live',
			environment: null,
			incident: null,
			work: { kind: 'deploy', fact: { environment: 'preview' } },
		});
	});

	test('a failure: the event name carries the state, the mark takes the title of the signal', () => {
		for (const state of ['failure', 'error'] as const) {
			expect(githubRollout(event(state), tenantOf({ locale: 'en' }))).toMatchObject({
				source: 'github',
				state: 'failed',
				environment: 'production',
				sha: SHA,
				title: 'Deploy failed: acme/api → production · abcdef0',
				incident: { event: `deployment.${state}` },
				work: null,
			});
		}
	});

	test('the creator is carried, whoever it is: the twin rule is not decided here', () => {
		const rollout = githubRollout(event('failure', { creator: 'vercel[bot]' }), tenantOf());
		expect(rollout).toMatchObject({ creator: 'vercel[bot]', state: 'failed' });
	});
});

describe('githubRollout by locale', () => {
	test('GitHub deployment failure in English', () => {
		const signal = signalOf(event('failure'), tenantOf({ locale: 'en' }), NOW);
		expect(signal).toMatchObject({
			title: 'Deploy failed: acme/api → production · abcdef0',
			bodyHtml: `<p>Repository: <code>acme/api</code>, environment: <code>production</code></p><p>Commit: <a href="https://github.com/acme/api/commit/${SHA}">abcdef0</a></p><p><a href="https://example.com/deploys/501">Deploy log</a></p>`,
			noteHtml:
				'<p>Deploy failed: <code>abcdef0</code>, <a href="https://example.com/deploys/501">Deploy log</a></p>',
		});
		expect(JSON.stringify(signal)).not.toMatch(CYRILLIC);
	});

	test('GitHub deployment recovery in English', () => {
		const signal = signalOf(event('success', { id: 503 }), tenantOf({ locale: 'en' }), NOW);
		expect(signal).toMatchObject({ noteHtml: '<p>Deploy passes again: <code>abcdef0</code></p>' });
		expect(JSON.stringify(signal)).not.toMatch(CYRILLIC);
	});

	test('GitHub signal identity does not depend on the locale', () => {
		for (const state of ['failure', 'success'] as const) {
			const [en, ru] = LOCALES.map((locale) => signalOf(event(state), tenantOf({ locale }), NOW));
			const pick = (s: typeof en) =>
				s && {
					status: s.status,
					source: s.source,
					key: s.key,
					at: s.at,
					...(s.status === 'firing'
						? { occurrence: s.occurrence, priority: s.priority, label: s.label, env: s.env }
						: {}),
				};
			expect(pick(en)).toEqual(pick(ru));
			expect(pick(en)).not.toBeNull();
		}
	});
});
