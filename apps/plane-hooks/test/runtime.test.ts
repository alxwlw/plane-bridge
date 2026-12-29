import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CYRILLIC } from '@alxwlw/plane-kit/testing';
import type { LogEntry } from '@alxwlw/plane-kit/log';
import { describe, expect, test } from 'bun:test';

import {
	CACHE_TTL_MS,
	DEFAULT_PRIORITY,
	type GitHubAppConfig,
	type Tenant,
} from '../src/config.ts';
import type { PullEvent } from '../src/delivery/index.ts';
import type { GitHubApp } from '../src/github/app.ts';
import { PLANE_HOOKS_SCOPES, RELEASE_SCOPES } from '../src/plane.ts';
import { createRuntimes, type RuntimeDeps } from '../src/runtime.ts';
import { Store } from '../src/store.ts';
import { serviceConfigOf, tenantOf, TEST_KEY_PEM } from './config-fixture.ts';
import { FakeGitHub } from './fake-github.ts';
import { FakePlane, itemsOf, labelsOf, releasesIn } from './fake-plane.ts';

const app = (name: string, appId: number, owner: string): Tenant['github'][number] => ({
	name,
	appId,
	owner,
	privateKeyPem: TEST_KEY_PEM,
	webhookSecret: `${name}-secret`,
});

/** One FakeGitHub per App, so a client tells which App it came from; `installed` lists repos per App. */
function setup(
	tenants: Tenant[],
	installed: Record<string, string[]> = {},
	store: Store = new Store(':memory:'),
) {
	const logs: LogEntry[] = [];
	const lookups: string[] = [];
	const clientCalls: string[] = [];
	const hubs = new Map<string, FakeGitHub>();
	let clock = Date.parse('2026-10-28T12:00:00Z');
	const plane = FakePlane.delivery();
	const githubApp = (config: GitHubAppConfig): GitHubApp => {
		const hub = new FakeGitHub();
		hubs.set(config.name, hub);
		return {
			config,
			client: (installation) => {
				clientCalls.push(`${config.name} ${installation}`);
				return hub;
			},
			installationFor: async (repo) => {
				lookups.push(`${config.name} ${repo}`);
				return (installed[config.name] ?? []).includes(repo) ? config.appId * 10 : null;
			},
			health: async () => ({ appOk: true, failed: 0 }),
		};
	};
	const deps: RuntimeDeps = {
		store,
		log: (entry) => logs.push(entry),
		now: () => clock,
		plane: () => plane,
		githubApp,
		// A retried job does not wait.
		sleep: async () => {},
	};
	const runtimes = createRuntimes(serviceConfigOf(tenants), deps);
	return {
		runtimes,
		plane,
		store,
		logs,
		lookups,
		clientCalls,
		hub: (name: string) => hubs.get(name),
		advance: (ms: number) => {
			clock += ms;
		},
	};
}

/** A delivery of the PR `acme/api#1`, which names ENG-1 unless the title says otherwise. */
function pullEvent(
	over: { title?: string; merged?: boolean; mergeSha?: string | null } = {},
): PullEvent {
	return {
		kind: 'pull_request',
		appId: 1_000_001,
		installationId: 10_000_010,
		action: over.merged ? 'closed' : 'opened',
		deliveryId: 'd1',
		pull: {
			repo: 'acme/api',
			number: 1,
			url: 'https://github.com/acme/api/pull/1',
			title: 'ENG-1 change',
			body: '',
			head: 'feat/retries',
			base: 'main',
			draft: false,
			state: over.merged ? 'closed' : 'open',
			merged: false,
			mergeSha: null,
			...over,
		},
	};
}

/** The runtime of the tenant `acme`. */
function acme(w: ReturnType<typeof setup>) {
	const runtime = w.runtimes.tenants.get('acme');
	if (runtime === undefined) throw new Error('no runtime');
	return runtime;
}

const twoApps = () =>
	tenantOf({ github: [app('acme', 1_000_001, 'acme'), app('beta', 1_000_002, 'Beta-Org')] });

describe('runtime: GitHub по владельцу репозитория', () => {
	test('runtime: github(repo) — App владельца репозитория; чужой владелец — null', async () => {
		const w = setup([twoApps()], { acme: ['acme/api'], beta: ['beta-org/web'] });
		const runtime = acme(w);
		expect(await runtime.github('acme/api')).toBe(w.hub('acme') as FakeGitHub);
		// The owner matches without regard to case.
		expect(await runtime.github('beta-org/web')).toBe(w.hub('beta') as FakeGitHub);
		expect(await runtime.github('other/repo')).toBeNull();
		// The owner's App, but not installed on that repository.
		expect(await runtime.github('acme/secret')).toBeNull();
		expect(w.lookups).toEqual(['acme acme/api', 'beta beta-org/web', 'acme acme/secret']);
	});

	test('установка репозитория кешируется на 10 минут, потом спрашивается снова', async () => {
		const w = setup([tenantOf()], { acme: ['acme/api'] });
		const runtime = acme(w);
		await runtime.github('acme/api');
		await runtime.github('ACME/API');
		w.advance(CACHE_TTL_MS - 1);
		await runtime.github('acme/api');
		expect(w.lookups).toEqual(['acme acme/api']);
		w.advance(1);
		await runtime.github('acme/api');
		expect(w.lookups).toEqual(['acme acme/api', 'acme acme/api']);
	});

	test('клиент App один на установку: другой репозиторий и повторный запрос его не пересоздают', async () => {
		const w = setup([twoApps()], { acme: ['acme/api', 'acme/web'], beta: ['beta-org/web'] });
		const runtime = acme(w);
		await runtime.github('acme/api');
		await runtime.github('acme/web');
		w.advance(CACHE_TTL_MS);
		await runtime.github('acme/api');
		await runtime.github('beta-org/web');
		expect(w.clientCalls).toEqual(['acme 10000010', 'beta 10000020']);
	});

	test('apps — по id App, с runtime его тенанта', () => {
		const w = setup([twoApps(), tenantOf({ id: 'gamma', github: [app('gamma', 7, 'gamma')] })]);
		expect([...w.runtimes.apps.keys()]).toEqual([1_000_001, 1_000_002, 7]);
		expect(w.runtimes.apps.get(1_000_002)?.runtime.tenant.id).toBe('acme');
		expect(w.runtimes.apps.get(7)?.runtime.tenant.id).toBe('gamma');
		expect(w.runtimes.apps.get(7)?.app.config.name).toBe('gamma');
	});
});

describe('runtime: кеши и предупреждения', () => {
	test('проекты и состояния — ttl 10 минут', async () => {
		const w = setup([tenantOf()], { acme: ['acme/api'] });
		const { delivery } = acme(w);
		w.plane.addWorkItem('ENG-1', 'In Progress');
		const count = (method: string) => w.plane.calls.filter((call) => call === method).length;
		await delivery.pullRequest(pullEvent());
		await delivery.pullRequest(pullEvent());
		expect([count('listProjects'), count('listStates')]).toEqual([1, 1]);
		// Ten minutes to the millisecond, written out: the constant is under test here.
		w.advance(10 * 60_000 - 1);
		await delivery.pullRequest(pullEvent());
		expect([count('listProjects'), count('listStates')]).toEqual([1, 1]);
		w.advance(1);
		await delivery.pullRequest(pullEvent());
		expect([count('listProjects'), count('listStates')]).toEqual([2, 2]);
	});

	test('states are cached per project: each work item moves within its own', async () => {
		const w = setup([tenantOf()], { acme: ['acme/api'] });
		const eng = w.plane.addWorkItem('ENG-1', 'In Progress');
		const qa = w.plane.addWorkItem('QA-2', 'In Progress');
		await acme(w).delivery.pullRequest(pullEvent({ title: 'ENG-1 QA-2 change' }));
		expect(w.plane.calls.filter((call) => call === 'listStates')).toHaveLength(2);
		const stateOf = (id: string) => itemsOf(w.plane).find((item) => item.id === id)?.state;
		expect([stateOf(eng), stateOf(qa)]).toEqual(['eng-in-review', 'qa-in-review']);
	});

	test('a failed read of the states is not kept', async () => {
		const w = setup([tenantOf()], { acme: ['acme/api'] });
		const { delivery } = acme(w);
		const eng = w.plane.addWorkItem('ENG-1', 'In Progress');
		w.plane.failNext('listStates');
		await expect(delivery.pullRequest(pullEvent())).rejects.toMatchObject({ status: 500 });
		await delivery.pullRequest(pullEvent());
		expect(w.plane.calls.filter((call) => call === 'listStates')).toHaveLength(2);
		expect(itemsOf(w.plane).find((item) => item.id === eng)?.state).toBe('eng-in-review');
	});

	test('a warning of delivery reaches the log of the runtime', async () => {
		// The App of the owner is installed nowhere.
		const w = setup([tenantOf()]);
		await acme(w).delivery.deploy({
			repo: 'acme/api',
			environment: 'staging',
			sha: 's1',
			deploymentId: null,
			logUrl: null,
			at: '2026-10-28T12:00:00.000Z',
		});
		expect(w.logs).toEqual([
			{
				event: 'warning',
				level: 'warn',
				tenant: 'acme',
				reason: 'no_app:acme/api',
				repo: 'acme/api',
			},
		]);
	});

	test('warnOnce — одна строка на причину на процесс', () => {
		const w = setup([tenantOf()]);
		const runtime = acme(w);
		runtime.warnOnce('state_missing:QA:Done', { project: 'QA', state: 'Done' });
		runtime.warnOnce('state_missing:QA:Done', { project: 'QA', state: 'Done' });
		runtime.warnOnce('no_app:acme/web', { repo: 'acme/web' });
		expect(w.logs).toEqual([
			{
				event: 'warning',
				level: 'warn',
				tenant: 'acme',
				reason: 'state_missing:QA:Done',
				project: 'QA',
				state: 'Done',
			},
			{
				event: 'warning',
				level: 'warn',
				tenant: 'acme',
				reason: 'no_app:acme/web',
				repo: 'acme/web',
			},
		]);
	});

	test('память об окружении — на событие: каждое событие спрашивает GitHub заново', async () => {
		const w = setup([tenantOf()], { acme: ['acme/api'] });
		const { delivery } = acme(w);
		const hub = w.hub('acme') as FakeGitHub;
		w.plane.addWorkItem('ENG-1', 'In Progress');
		w.plane.addWorkItem('ENG-2', 'In Progress');
		hub.commit('s0', [], 'ENG-1 ENG-2 change');
		const merged = pullEvent({ title: 'ENG-1 ENG-2 change', merged: true, mergeSha: 's0' });
		const listed = () =>
			hub.calls.filter((call) => call === 'listDeployments acme/api production 20').length;
		await delivery.pullRequest(merged);
		expect(listed()).toBe(1);
		await delivery.pullRequest(merged);
		expect(listed()).toBe(2);
	});

	test('a move is written to the journal with the tenant and the service clock', async () => {
		const w = setup([tenantOf()], { acme: ['acme/api'] });
		w.plane.addWorkItem('ENG-1', 'In Progress');
		await acme(w).delivery.pullRequest(pullEvent());
		expect(w.store.journalSince('2026-01-01T00:00:00.000Z')).toEqual([
			{
				tenant: 'acme',
				key: 'ENG-1',
				from: 'In Progress',
				to: 'In Review',
				cause: 'pr:acme/api#1',
				at: '2026-10-28T12:00:00.000Z',
			},
		]);
	});

	test('тенант без incidents — сообщение об инциденте ничего не делает', async () => {
		const w = setup([
			tenantOf({ incidents: null, inputs: { grafana: null, vercel: 'v', dokploy: null } }),
		]);
		const result = await w.runtimes.tenants.get('acme')?.incidents.report({
			status: 'resolved',
			source: 'vercel',
			key: 'deploy:x',
			at: '2026-10-28T12:00:00.000Z',
			noteHtml: '<p>x</p>',
		});
		expect(result).toEqual({ action: 'noop', workItemId: null });
		expect(w.plane.calls).toEqual([]);
	});

	test('инциденты: проект ищется раз в 10 минут, метки — одним репортёром на проект', async () => {
		const w = setup([tenantOf()]);
		const incidents = w.runtimes.tenants.get('acme')?.incidents;
		const firing = (key: string) => ({
			status: 'firing' as const,
			source: 'grafana' as const,
			key,
			occurrence: '2026-10-28T10:00:00Z',
			at: '2026-10-28T10:00:00Z',
			title: key,
			bodyHtml: '',
			noteHtml: '<p>x</p>',
			priority: 'high' as const,
			label: 'alert' as const,
		});
		await incidents?.report(firing('fp-1'));
		await incidents?.report(firing('fp-2'));
		const count = (method: string) => w.plane.calls.filter((call) => call === method).length;
		expect([count('listProjects'), count('listLabels')]).toEqual([1, 1]);
		expect(itemsOf(w.plane).filter((i) => i.project === 'p-inc')).toHaveLength(2);
	});
});

describe('runtime: метки инцидентов', () => {
	test('incidents.labels тенанта доходят до задачи инцидента', async () => {
		const w = setup([
			tenantOf({
				incidents: { project: 'INC', priority: DEFAULT_PRIORITY, labels: ['team-a'] },
			}),
		]);
		await w.runtimes.tenants.get('acme')?.incidents.report({
			status: 'firing',
			source: 'grafana',
			key: 'fp-1',
			occurrence: '2026-10-28T10:00:00Z',
			at: '2026-10-28T10:00:00Z',
			title: 'fp-1',
			bodyHtml: '',
			noteHtml: '<p>x</p>',
			priority: 'high',
			label: 'alert',
		});
		const names = itemsOf(w.plane)[0]?.labels?.map(
			(id) => labelsOf(w.plane, 'p-inc').find((label) => label.id === id)?.name,
		);
		expect(names).toStrictEqual(['alert', 'team-a']);
	});
});

describe('runtime: release changelog locale', () => {
	test('an English tenant publishes an English changelog', async () => {
		const w = setup([tenantOf({ locale: 'en' })], { acme: ['acme/api'] });
		const runtime = acme(w);
		const hub = w.hub('acme') as FakeGitHub;
		hub.commit('s0', [], 'init');
		hub.commit('s1', ['s0'], 'ENG-1 change');
		hub.deploy('acme/api', 'production', 's0', 'success');
		const id = hub.deploy('acme/api', 'production', 's1', 'success');
		const result = await runtime.delivery.deploy({
			repo: 'acme/api',
			environment: 'production',
			sha: 's1',
			deploymentId: id,
			logUrl: null,
			at: '2026-10-28T12:00:00.000Z',
		});
		expect(result.releaseError).toBeNull();
		expect(result.release).toMatchObject({ action: 'created' });
		const changelog = releasesIn(w.plane)[0]?.changelog ?? '';
		expect(changelog).toContain('<h3>Commits</h3>');
		expect(changelog).not.toMatch(CYRILLIC);
	});
});

describe('runtime: inbox', () => {
	test('a kind this build does not know is failed with its error, and the next job still runs', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'plane-hooks-inbox-'));
		try {
			const path = join(dir, 'hub.sqlite');
			const at = '2026-10-28T10:00:00Z';
			const old = new Store(path);
			const unknown = old.inboxAdd('acme', 'vercel.preview', null, '{}', at) as number;
			const report = {
				event: 'incident.resolve',
				signal: {
					status: 'resolved',
					source: 'github',
					key: 'deploy:acme/api:staging',
					at: '2026-10-28T10:00:00.000Z',
					noteHtml: '<p>passes</p>',
				},
			};
			old.inboxAdd('acme', 'incident', null, JSON.stringify(report), at);
			old.close();

			const w = setup([tenantOf()], {}, new Store(path));
			await acme(w).queue.idle();

			expect(w.store.inboxFailedList().map((job) => [job.id, job.error])).toEqual([
				[unknown, 'inbox kind vercel.preview is unknown to this build'],
			]);
			expect(w.store.inboxPending()).toEqual([]);
			// Dropped at the first attempt: a retry cannot teach the build the kind.
			expect(
				w.logs.filter((l) => l.event.startsWith('job.')).map((l) => [l.event, l.label, l.attempt]),
			).toEqual([['job.dropped', 'vercel.preview#1', 1]]);
			expect(
				w.logs.filter((l) => l.event === 'incident.resolve').map((l) => [l.key, l.action]),
			).toEqual([['deploy:acme/api:staging', 'noop']]);
			// The body is kept: the failed job can be put back.
			expect(w.store.inboxRetry(unknown)).toBe(true);
			expect(w.store.inboxPending().map((job) => [job.id, job.payload])).toEqual([[unknown, '{}']]);
			w.store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('runtime: настоящие клиенты', () => {
	test('Plane — бот-токен установки тенанта со скоупами приложения, затем запрос в воркспейс', async () => {
		const requests: Array<{ url: string; body: string; auth: string }> = [];
		const fetch = async (url: string, init: RequestInit) => {
			const auth = (init.headers as Record<string, string>).Authorization ?? '';
			requests.push({ url, body: typeof init.body === 'string' ? init.body : '', auth });
			if (url.endsWith('/auth/o/token/'))
				return new Response(JSON.stringify({ access_token: 'bot-token', expires_in: 36_000 }));
			return new Response(
				JSON.stringify({ results: [{ id: 'p1', identifier: 'ENG' }], next_page_results: false }),
			);
		};
		const runtimes = createRuntimes(serviceConfigOf([tenantOf()]), {
			store: new Store(':memory:'),
			log: () => {},
			fetch,
		});
		expect(await runtimes.tenants.get('acme')?.plane.listProjects()).toEqual([
			{ id: 'p1', identifier: 'ENG' },
		]);
		expect(requests.map((r) => r.url)).toEqual([
			'https://plane.example.com/auth/o/token/',
			'https://plane.example.com/api/v1/workspaces/example-ws/projects/?per_page=100',
		]);
		const token = new URLSearchParams(requests[0]?.body);
		expect(token.get('app_installation_id')).toBe('00000000-0000-4000-8000-000000000002');
		expect(token.get('scope')).toBe(PLANE_HOOKS_SCOPES.join(' '));
		// The tenant's client id and secret (Basic), then the bot token on the API call.
		expect(requests.map((r) => r.auth)).toEqual([
			`Basic ${Buffer.from('example-client-id:plane-secret').toString('base64')}`,
			'Bearer bot-token',
		]);
		expect(runtimes.apps.get(1_000_001)?.app.config.webhookSecret).toBe('gh-secret');
	});

	test('Plane — релизы идут под своим токеном, который берётся при первом релизе', async () => {
		const scopes: string[] = [];
		const calls: Array<[string, string]> = [];
		const fetch = async (url: string, init: RequestInit) => {
			if (url.endsWith('/auth/o/token/')) {
				const scope = new URLSearchParams(String(init.body)).get('scope') ?? '';
				scopes.push(scope);
				return Response.json({ access_token: `token-${scopes.length}`, expires_in: 36_000 });
			}
			const auth = (init.headers as Record<string, string>).Authorization ?? '';
			calls.push([new URL(url).pathname.replace('/api/v1/workspaces/example-ws', ''), auth]);
			return Response.json([]);
		};
		const runtimes = createRuntimes(serviceConfigOf([tenantOf()]), {
			store: new Store(':memory:'),
			log: () => {},
			fetch,
		});
		const plane = runtimes.tenants.get('acme')?.plane;
		await plane?.listProjects();
		expect(scopes).toEqual([PLANE_HOOKS_SCOPES.join(' ')]);
		await plane?.findReleaseByExternalId('github-deploy', 'acme/api@1');
		await plane?.updateReleaseChangelog('r1', '<p>x</p>');
		await plane?.addReleaseWorkItems('r1', ['w1']);
		await plane?.listProjects();
		expect(scopes).toEqual([PLANE_HOOKS_SCOPES.join(' '), RELEASE_SCOPES.join(' ')]);
		expect(calls).toEqual([
			['/projects/', 'Bearer token-1'],
			['/releases/', 'Bearer token-2'],
			['/releases/r1/changelog/', 'Bearer token-2'],
			['/releases/r1/work-items/', 'Bearer token-2'],
			['/projects/', 'Bearer token-1'],
		]);
	});

	test('Plane — приложение без прав на релизы: отказ в их токене не трогает остальные вызовы', async () => {
		const fetch = async (url: string, init: RequestInit) => {
			if (!url.endsWith('/auth/o/token/')) return Response.json([]);
			return String(init.body).includes('releases')
				? Response.json({ error: 'invalid_scope' }, { status: 400 })
				: Response.json({ access_token: 'bot-token', expires_in: 36_000 });
		};
		const runtimes = createRuntimes(serviceConfigOf([tenantOf()]), {
			store: new Store(':memory:'),
			log: () => {},
			fetch,
		});
		const plane = runtimes.tenants.get('acme')?.plane;
		if (plane === undefined) throw new Error('no runtime');
		await expect(plane.findReleaseByExternalId('github-deploy', 'acme/api@1')).rejects.toThrow(
			'400',
		);
		expect(await plane.listProjects()).toEqual([]);
	});

	test('Plane — бот-токен устаревает по часам сервиса', async () => {
		let tokens = 0;
		let clock = Date.parse('2026-10-28T12:00:00Z');
		const fetch = async (url: string) => {
			if (!url.endsWith('/auth/o/token/')) return new Response('[]');
			tokens++;
			return new Response(JSON.stringify({ access_token: 'bot-token', expires_in: 36_000 }));
		};
		const runtimes = createRuntimes(serviceConfigOf([tenantOf()]), {
			store: new Store(':memory:'),
			log: () => {},
			now: () => clock,
			fetch,
		});
		const plane = runtimes.tenants.get('acme')?.plane;
		await plane?.listProjects();
		await plane?.listProjects();
		expect(tokens).toBe(1);
		clock += 36_000_000;
		await plane?.listProjects();
		expect(tokens).toBe(2);
	});
});
