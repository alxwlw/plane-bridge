import { describe, expect, test } from 'bun:test';

import { deployRule, recordCheckDeploy } from '../src/checks.ts';
import type { GitHubApi } from '../src/github/client.ts';
import type { CheckRun } from '../src/github/webhook.ts';
import { tenantOf } from './config-fixture.ts';
import { FakeGitHub } from './fake-github.ts';
import { checkRunBody } from './github-bodies.ts';

const SHA = 'f'.repeat(40);
const DETAILS = 'https://dash.cloudflare.com/workers-builds/7001';
const rules = tenantOf().checks;

/** The run `checkRunBody()` stands for, as the parser normalises it. */
function runOf(over: Partial<CheckRun> = {}): CheckRun {
	const body = checkRunBody();
	return {
		id: body.id as number,
		repo: 'acme/api',
		name: body.name as string,
		app: 'cloudflare-workers-and-pages',
		sha: body.head_sha as string,
		branch: 'main',
		conclusion: 'success',
		detailsUrl: body.details_url as string,
		...over,
	};
}

describe('deployRule', () => {
	test('успешный check run с тем же App, именем, репозиторием и веткой — правило', () => {
		expect(deployRule(rules, runOf())).toEqual(rules[0]!);
	});

	test.each([
		['app', { app: 'github-actions' }],
		['name', { name: 'check / check' }],
		['repo', { repo: 'acme/web' }],
		['branch', { branch: 'preview' }],
	] as const)('отличие в %s — правила нет', (_field, over) => {
		expect(deployRule(rules, runOf(over))).toBeNull();
	});

	test('репозиторий сравнивается без учёта регистра', () => {
		expect(deployRule(rules, runOf({ repo: 'ACME/Api' }))).toEqual(rules[0]!);
	});

	test('check run без ветки не подходит никакому правилу', () => {
		expect(deployRule(rules, runOf({ branch: null }))).toBeNull();
	});

	test.each(['failure', 'timed_out'])(
		'упавший check run (conclusion %p) — то же правило',
		(conclusion) => {
			expect(deployRule(rules, runOf({ conclusion }))).toEqual(rules[0]!);
		},
	);

	test.each(['cancelled', 'neutral', 'skipped', 'action_required', 'stale', null])(
		'conclusion %p — правила нет',
		(conclusion) => {
			expect(deployRule(rules, runOf({ conclusion }))).toBeNull();
		},
	);
});

describe('recordCheckDeploy', () => {
	function world(configure: (gh: FakeGitHub) => void = () => undefined) {
		const gh = new FakeGitHub();
		gh.visibility('acme/api', 'private');
		configure(gh);
		const requested: string[] = [];
		const deps = {
			tenant: tenantOf(),
			github: async (repo: string): Promise<GitHubApi | null> => {
				requested.push(repo);
				return gh;
			},
		};
		return { gh, deps, requested };
	}

	test('успех — Deployment на коммит check run и статус success со ссылкой details_url', async () => {
		const { gh, deps } = world();
		expect(await recordCheckDeploy(deps, runOf())).toEqual({
			action: 'recorded',
			deploymentId: 1,
		});
		expect(gh.calls).toEqual([
			'repoVisibility acme/api',
			`createDeployment acme/api production ${SHA}`,
			`createDeploymentStatus acme/api 1 success ${DETAILS}`,
		]);
		const [record] = await gh.listDeployments('acme/api', 'production', 5);
		expect(record).toMatchObject({
			repo: 'acme/api',
			sha: SHA,
			environment: 'production',
			description: 'Workers Builds: api',
		});
		expect((await gh.latestStatus('acme/api', 1))?.state).toBe('success');
	});

	test.each(['failure', 'timed_out'])(
		'conclusion %p — Deployment на коммит check run и статус failure со ссылкой details_url',
		async (conclusion) => {
			const { gh, deps } = world();
			expect(await recordCheckDeploy(deps, runOf({ conclusion }))).toEqual({
				action: 'recorded',
				deploymentId: 1,
			});
			expect(gh.calls).toEqual([
				'repoVisibility acme/api',
				`createDeployment acme/api production ${SHA}`,
				`createDeploymentStatus acme/api 1 failure ${DETAILS}`,
			]);
			expect((await gh.latestStatus('acme/api', 1))?.state).toBe('failure');
		},
	);

	test('имя из 200 знаков — описание ровно 140 знаков с многоточием', async () => {
		const name = 'n'.repeat(200);
		const gh = new FakeGitHub().visibility('acme/api', 'private');
		const deps = {
			tenant: tenantOf({
				checks: [
					{
						app: 'cloudflare-workers-and-pages',
						name,
						repo: 'acme/api',
						branch: 'main',
						environment: 'production',
					},
				],
			}),
			github: async () => gh,
		};
		await recordCheckDeploy(deps, runOf({ name }));
		const [record] = await gh.listDeployments('acme/api', 'production', 1);
		expect(Array.from(record?.description ?? '')).toHaveLength(140);
		expect(record?.description?.endsWith('…')).toBe(true);
	});

	test('без details_url статус пишется без log_url', async () => {
		const { gh, deps } = world();
		await recordCheckDeploy(deps, runOf({ detailsUrl: null }));
		expect(gh.calls.at(-1)).toBe('createDeploymentStatus acme/api 1 success -');
	});

	test('публичный репозиторий — public_repo, Deployment не создан', async () => {
		const { gh, deps } = world((g) => g.visibility('acme/api', 'public'));
		expect(await recordCheckDeploy(deps, runOf())).toEqual({ action: 'public_repo' });
		expect(gh.calls).toEqual(['repoVisibility acme/api']);
	});

	test('App не покрывает репозиторий — no_app, запрошен репозиторий правила', async () => {
		const { gh, deps, requested } = world();
		const result = await recordCheckDeploy(
			{ ...deps, github: async (repo) => (requested.push(repo), null) },
			runOf(),
		);
		expect(result).toEqual({ action: 'no_app' });
		expect(requested).toEqual(['acme/api']);
		expect(gh.calls).toEqual([]);
	});

	test('видимость репозитория неизвестна — no_app, Deployment не создан', async () => {
		const { gh, deps } = world((g) => g.visibility('acme/api', null));
		expect(await recordCheckDeploy(deps, runOf())).toEqual({ action: 'no_app' });
		expect(gh.calls).toEqual(['repoVisibility acme/api']);
	});

	test('правила нет — unmapped, GitHub не вызван', async () => {
		const { gh, deps, requested } = world();
		const result = await recordCheckDeploy({ ...deps, tenant: tenantOf({ checks: [] }) }, runOf());
		expect(result).toEqual({ action: 'unmapped' });
		expect(requested).toEqual([]);
		expect(gh.calls).toEqual([]);
	});
});
