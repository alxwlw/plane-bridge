import { PlaneApiError } from '@alxwlw/plane-app/http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'bun:test';

import type { Rollout } from '../src/rollout.ts';
import { Store } from '../src/store.ts';
import {
	checkRunPayload,
	dokployBuild,
	dokployRequest,
	githubRequest,
	statusPayload,
	tenantOf,
	vercelRequest,
	world,
} from './server-harness.ts';
import { itemsOf } from './fake-plane.ts';

/** One production deploy of acme/api/a1 seen twice: by GitHub's `deployment_status` and by Vercel's webhook. */
async function deployTwice(options: { vercelInput: boolean; creator: string }) {
	const base = tenantOf();
	const tenant = {
		...base,
		delivery: {
			...base.delivery!,
			repos: [
				{ repo: 'acme/api', environments: [{ name: 'Production', state: 'Done', release: false }] },
			],
		},
		inputs: { ...base.inputs, vercel: options.vercelInput ? 'vercel-secret' : null },
	};
	const w = world({ tenants: [tenant] });
	w.gh.commit('a0', [], 'init');
	w.gh.commit('a1', ['a0'], 'ENG-1 change (#1)');
	w.gh.pull({ repo: 'acme/api', number: 1, title: 'ENG-1 change' }).mergePull('acme/api', 1, 'a1');
	w.gh.deploy('acme/api', 'Production', 'a0', 'success', options.creator);
	const id = w.gh.deploy('acme/api', 'Production', 'a1', 'success', options.creator);
	const item = w.plane.addWorkItem('ENG-1', 'In Review');
	await w.send(
		githubRequest(
			'deployment_status',
			statusPayload(
				'success',
				{
					id,
					sha: 'a1',
					environment: 'Production',
					creator: { login: options.creator },
					created_at: '2026-10-28T09:00:00Z',
				},
				{ created_at: '2026-10-28T10:00:00Z' },
			),
		),
	);
	if (options.vercelInput) {
		await w.send(
			vercelRequest('acme', {
				id: 'e',
				type: 'deployment.succeeded',
				createdAt: 1791281400000,
				payload: {
					project: { id: 'prj' },
					deployment: {
						id: 'dpl',
						url: 'x.vercel.app',
						name: 'api',
						meta: {
							githubCommitRef: 'main',
							githubCommitSha: 'a1',
							githubCommitOrg: 'acme',
							githubCommitRepo: 'api',
						},
					},
					target: 'production',
				},
			}),
		);
	}
	const moved = w.plane.server.commentsOf(item).some((c) => c.external_id?.startsWith('state:'));
	return { w, moved, marks: w.logs.filter((line) => line.annotation === 'deploy') };
}

describe('the annotation of a deploy', () => {
	test('the GitHub path keeps the mark of a Vercel deploy when the Vercel input is off', async () => {
		const { moved, marks } = await deployTwice({ vercelInput: false, creator: 'vercel[bot]' });
		expect(moved).toBe(true);
		expect(marks.map((line) => [line.event, line.source])).toEqual([['deploy.marked', 'github']]);
	});

	test('a GitHub deploy by anyone else keeps its mark when the Vercel input is on', async () => {
		const { moved, marks } = await deployTwice({ vercelInput: true, creator: 'octocat' });
		expect(moved).toBe(true);
		expect(
			marks.filter((line) => line.event === 'deploy.marked').map((line) => line.source),
		).toEqual(['github']);
	});

	test('a Vercel production deploy is marked once: succeeded, promoted and the GitHub twin', async () => {
		const { w, moved, marks } = await deployTwice({ vercelInput: true, creator: 'vercel[bot]' });
		// `succeeded` and the twin leave no mark: it comes with `promoted`.
		expect(marks).toEqual([]);
		// The GitHub deployment still moves the work item and writes its own line.
		expect(moved).toBe(true);
		expect(w.lines('deploy').map((line) => [line.source, line.annotation])).toEqual([
			['github', undefined],
		]);
		await w.send(
			vercelRequest('acme', {
				id: 'e2',
				type: 'deployment.promoted',
				createdAt: 1791281402000,
				payload: {
					project: { id: 'prj' },
					deployment: {
						id: 'dpl',
						url: 'x.vercel.app',
						name: 'api',
						meta: {
							githubCommitSha: 'a1',
							githubCommitOrg: 'acme',
							githubCommitRepo: 'api',
						},
					},
				},
			}),
		);
		expect(w.logs.filter((line) => line.annotation === 'deploy')).toEqual([
			expect.objectContaining({
				event: 'deploy.marked',
				source: 'vercel',
				env: 'production',
				sha: 'a1',
			}),
		]);
	});
});

/** Production of acme/api runs a0; `main` is at a1, which PR ENG-1 brought in; ENG-1 waits on staging. */
function awaitingRollout() {
	const w = world({ loop: true });
	w.gh.commit('a0', [], 'init');
	w.gh.commit('a1', ['a0'], 'ENG-1 change (#1)');
	w.gh.pull({ repo: 'acme/api', number: 1, title: 'ENG-1 change' }).mergePull('acme/api', 1, 'a1');
	w.gh.branch('acme/api', 'main', 'a1');
	w.gh.deploy('acme/api', 'production', 'a0', 'success');
	const item = w.plane.addWorkItem('ENG-1', 'On staging');
	return {
		w,
		item,
		state: () => itemsOf(w.plane).find((candidate) => candidate.id === item)?.state,
	};
}

/** The rollout of a1 reached production: the work item moved, one note, one mark — the GitHub path's. */
function expectDelivered({ w, item, state }: ReturnType<typeof awaitingRollout>) {
	expect(state()).toBe('eng-done');
	expect(w.plane.server.commentsOf(item).map((c) => c.external_id)).toContain(
		`deployed:${item}:acme/api:production:a1`,
	);
	expect(w.logs.filter((line) => line.annotation === 'deploy').map((line) => line.source)).toEqual([
		'github',
	]);
}

describe('a rollout recorded on GitHub comes back', () => {
	test('a successful Dokploy build moves the work item', async () => {
		const rollout = awaitingRollout();
		const res = await rollout.w.send(dokployRequest('acme', dokployBuild('success')));
		expect(res.status).toBe(202);
		expectDelivered(rollout);
	});

	test('a successful deploy check run moves the work item', async () => {
		const rollout = awaitingRollout();
		await rollout.w.send(
			githubRequest('check_run', checkRunPayload('completed', { head_sha: 'a1' })),
		);
		expectDelivered(rollout);
	});

	test('a failed deploy check run opens the incident', async () => {
		const { w, state } = awaitingRollout();
		await w.send(
			githubRequest(
				'check_run',
				checkRunPayload('completed', { head_sha: 'a1', conclusion: 'failure' }),
			),
		);
		expect(
			itemsOf(w.plane)
				.filter((i) => i.project === 'p-inc')
				.map((i) => i.external_id),
		).toEqual(['deploy:acme/api:production']);
		expect(state()).toBe('eng-on-staging');
	});

	test('the loop refuses a status of a repository its bodies are not about', async () => {
		const { gh } = world({ loop: true });
		const id = await gh.createDeployment('acme/web', {
			sha: 'a1',
			environment: 'production',
			description: 'hub',
		});
		await expect(gh.createDeploymentStatus('acme/web', id, 'success', null)).rejects.toThrow(
			'not acme/web',
		);
	});
});

describe('a queued rollout of a Vercel switch', () => {
	// The job as the Vercel input queues it.
	const productionTenant = () => {
		const base = tenantOf();
		return {
			...base,
			delivery: {
				...base.delivery!,
				repos: [
					{
						repo: 'acme/api',
						environments: [{ name: 'Production', state: 'Done', release: false }],
					},
				],
			},
		};
	};
	const rolloutOf = (repo: string | null): Rollout => ({
		source: 'vercel',
		state: 'live',
		environment: 'production',
		sha: 'a1',
		title: 'api → production · a1',
		creator: null,
		incident: null,
		work: {
			kind: 'switch',
			switched: {
				kind: 'promoted',
				project: 'api',
				repo,
				sha: 'a1',
				at: '2026-10-28T10:00:00.000Z',
				url: null,
			},
		},
	});
	const marked = [
		{
			event: 'deploy.marked',
			tenant: 'acme',
			source: 'vercel',
			annotation: 'deploy',
			title: 'api → production · a1',
			env: 'production',
			sha: 'a1',
		},
	];

	test('GitHub has a record of it: the deploy runs and the rollout is marked', async () => {
		const w = world({ tenants: [productionTenant()] });
		w.gh.commit('a1', [], 'ENG-1 change');
		w.gh.deploy('acme/api', 'Production', 'a1', 'success', 'vercel[bot]');
		const item = w.plane.addWorkItem('ENG-1', 'In Review');
		w.runtime().submit('rollout', null, rolloutOf('acme/api'));
		await w.idle();
		expect(itemsOf(w.plane).find((candidate) => candidate.id === item)?.state).toBe('eng-done');
		expect(w.lines('deploy').map((l) => [l.source, l.action])).toEqual([['vercel', 'delivered']]);
		expect(w.lines('deploy.marked')).toEqual(marked);
		expect(w.lines('vercel.switch')).toEqual([]);
	});

	test('no record, or no repository: a warn line, no deploy, still a mark', async () => {
		for (const repo of ['acme/api', null]) {
			const w = world({ tenants: [productionTenant()] });
			w.runtime().submit('rollout', null, rolloutOf(repo));
			await w.idle();
			expect(w.lines('vercel.switch')).toEqual([
				{
					event: 'vercel.switch',
					level: 'warn',
					tenant: 'acme',
					kind: 'promoted',
					project: 'api',
					action: 'no_deploy',
				},
			]);
			expect(w.lines('deploy')).toEqual([]);
			expect(w.lines('deploy.marked')).toEqual(marked);
			expect(w.store.inboxFailedList()).toEqual([]);
		}
	});
});

describe('the work of a queued rollout', () => {
	// Only an ignored deploy holds the mark back: a preview and a recorded build count as done.
	test('a preview and a record leave the mark to the rollout', async () => {
		const works: Rollout['work'][] = [
			{
				kind: 'preview',
				preview: { project: 'api', repo: null, branch: null, url: 'https://x.example', sha: null },
			},
			{ kind: 'record', build: { app: 'web', at: '2026-10-29T10:10:00.000Z', url: null } },
		];
		for (const work of works) {
			const w = world();
			const rollout: Rollout = {
				source: 'vercel',
				state: 'live',
				environment: 'production',
				sha: null,
				title: 'api → production',
				creator: null,
				incident: null,
				work,
			};
			w.runtime().submit('rollout', null, rollout);
			await w.idle();
			expect(w.lines('deploy.marked').map((l) => l.title)).toEqual(['api → production']);
		}
	});
});

describe('a rollout job runs again', () => {
	/** acme/api: staging had a0 and now has a1; the status of the a1 deployment is about to arrive. */
	function stagingDeploy(options: { store?: Store } = {}) {
		const w = world(options);
		w.gh.commit('a0', [], 'init');
		w.gh.commit('a1', ['a0'], 'ENG-1 change (#1)');
		w.gh
			.pull({ repo: 'acme/api', number: 1, title: 'ENG-1 change' })
			.mergePull('acme/api', 1, 'a1');
		w.gh.deploy('acme/api', 'staging', 'a0', 'success');
		const id = w.gh.deploy('acme/api', 'staging', 'a1', 'success');
		const item = w.plane.addWorkItem('ENG-1', 'In Review');
		const request = () =>
			githubRequest(
				'deployment_status',
				statusPayload('success', { id, sha: 'a1', environment: 'staging' }),
			);
		return { w, item, request };
	}

	test('GitHub is down once: one incident report, one deploy, one mark', async () => {
		const { w, item, request } = stagingDeploy();
		const compare = w.gh.compare.bind(w.gh);
		let calls = 0;
		w.gh.compare = async (repo, base, head) => {
			calls += 1;
			if (calls === 1) throw new TypeError('fetch failed');
			return compare(repo, base, head);
		};
		await w.send(request());
		expect(w.lines('job.retry').map((l) => l.label)).toEqual(['github#1']);
		expect(w.lines('deployment.success')).toHaveLength(1);
		expect(w.lines('deploy.marked')).toHaveLength(1);
		expect(
			w.plane.server.commentsOf(item).filter((c) => c.external_id?.startsWith('deployed:')),
		).toHaveLength(1);
	});

	test('a restart between the deploy and its incident writes the incident alone', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'plane-hooks-rollout-'));
		const path = join(dir, 'hub.sqlite');
		try {
			const old = stagingDeploy({ store: new Store(path) });
			// The report never answers: the process stops with the incident job still pending.
			const reporting = Promise.withResolvers<void>();
			old.w.runtime().incidents = {
				report: () => {
					reporting.resolve();
					return new Promise(() => {});
				},
			};
			await old.w.handler(old.request());
			await reporting.promise;
			expect(old.w.lines('deploy.marked')).toHaveLength(1);
			expect(old.w.store.inboxPending().map((job) => job.kind)).toEqual(['incident']);
			old.w.store.close();

			const next = world({ store: new Store(path) });
			await next.idle();
			expect(next.lines('deployment.success').map((l) => [l.key, l.action])).toEqual([
				['deploy:acme/api:staging', 'noop'],
			]);
			expect([next.lines('deploy'), next.lines('deploy.marked')]).toEqual([[], []]);
			expect([next.store.inboxPending(), next.store.inboxFailedList()]).toEqual([[], []]);
			next.store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('a failed rollout while Plane is down', () => {
	test('a Dokploy build that failed while Plane was down still opens its incident', async () => {
		const w = world();
		w.plane.failNext('createWorkItem', new PlaneApiError(503, 'POST', '/work-items/'));
		const res = await w.send(dokployRequest('acme', dokployBuild('error')));
		expect([res.status, await res.text()]).toEqual([202, 'accepted']);
		expect(itemsOf(w.plane).map((i) => i.external_id)).toContain('dokploy:api:build');
	});

	/** The one mark of the failed build. */
	const failedBuildMark = {
		event: 'deploy.marked',
		tenant: 'acme',
		source: 'dokploy',
		annotation: 'deploy',
		title: 'Сборка упала: api',
		env: 'production',
	};
	const marks = (w: ReturnType<typeof world>) =>
		w.logs.filter((line) => line.annotation === 'deploy');

	test('only a failed build of an app in dokploy.apps is marked: another app and a backup are not', async () => {
		const failedBackup = {
			title: 'Database Backup Failed',
			applicationName: 'pg',
			databaseName: 'orders',
			type: 'error',
			status: 'error',
			timestamp: '2026-10-29T03:00:00.000Z',
		};
		const cases = [
			{ body: dokployBuild('error'), key: 'dokploy:api:build', marked: [failedBuildMark] },
			{
				body: dokployBuild('error', { applicationName: 'web' }),
				key: 'dokploy:web:build',
				marked: [],
			},
			{ body: failedBackup, key: 'dokploy:pg/orders:backup', marked: [] },
		];
		for (const { body, key, marked } of cases) {
			const w = world();
			await w.send(dokployRequest('acme', body));
			expect(itemsOf(w.plane).map((i) => i.external_id)).toEqual([key]);
			expect(marks(w)).toEqual(marked);
		}
	});

	test('Plane down for every retry: the failed build waits in the inbox', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'plane-hooks-dokploy-'));
		const path = join(dir, 'hub.sqlite');
		try {
			const old = world({ store: new Store(path) });
			old.runtime().incidents = {
				report: async () => {
					throw new PlaneApiError(503, 'POST', '/work-items/');
				},
			};
			const res = await old.send(dokployRequest('acme', dokployBuild('error')));
			expect([res.status, await res.text()]).toEqual([202, 'accepted']);
			const [failed, ...others] = old.store.inboxFailedList();
			expect([failed?.kind, others]).toEqual(['incident', []]);
			expect(old.lines('job.dropped').map((l) => l.label)).toEqual([`incident#${failed?.id}`]);
			expect(marks(old)).toEqual([failedBuildMark]);
			expect(old.store.inboxRetry(failed?.id ?? 0)).toBe(true);
			old.store.close();

			const next = world({ store: new Store(path) });
			await next.idle();
			expect(itemsOf(next.plane).map((i) => i.external_id)).toEqual(['dokploy:api:build']);
			expect(marks(next)).toEqual([]);
			expect([next.store.inboxPending(), next.store.inboxFailedList()]).toEqual([[], []]);
			next.store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('firing and resolved keep their order when Plane fails once', async () => {
		const w = world();
		w.gh.branch('acme/api', 'main', 'a1');
		w.plane.failNext('createWorkItem', new PlaneApiError(503, 'POST', '/work-items/'));
		// The gate holds the queue until both rollouts are in it, so both incident jobs are queued before the
		// first report fails: only then can a retry behind the queue put "Resolved" ahead of the firing.
		const gate = Promise.withResolvers<void>();
		w.runtime().queue.push('gate', () => gate.promise);
		await w.handler(dokployRequest('acme', dokployBuild('error')));
		await w.handler(dokployRequest('acme', dokployBuild('success')));
		gate.resolve();
		await w.idle();
		const [incident, ...others] = itemsOf(w.plane);
		expect(others).toEqual([]);
		expect(w.plane.server.commentsOf(incident?.id ?? '').map((c) => c.external_id)).toEqual([
			'dokploy:api:build:2026-10-29T10:05:00.000Z:firing',
			'dokploy:api:build:2026-10-29T10:05:00.000Z:resolved',
		]);
		expect(w.lines('job.retry')).toHaveLength(1);
	});
});
