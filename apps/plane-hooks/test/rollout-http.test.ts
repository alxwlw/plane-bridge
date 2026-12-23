import { PlaneApiError } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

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
	const moved = w.plane.commentsOf(item).some((c) => c.external_id.startsWith('state:'));
	return { w, moved, marks: w.logs.filter((line) => line.annotation === 'deploy') };
}

describe('the annotation of a deploy', () => {
	test('a Vercel production deploy is marked once when the Vercel input is on', async () => {
		const { w, moved, marks } = await deployTwice({ vercelInput: true, creator: 'vercel[bot]' });
		expect(marks).toHaveLength(1);
		expect(marks[0]?.event).not.toBe('deploy');
		// The GitHub deployment still moves the work item and writes its own line, without a mark.
		expect(moved).toBe(true);
		expect(w.lines('deploy').map((line) => [line.source, line.annotation])).toEqual([
			['github', undefined],
		]);
	});

	test('the GitHub path keeps the mark of a Vercel deploy when the Vercel input is off', async () => {
		const { moved, marks } = await deployTwice({ vercelInput: false, creator: 'vercel[bot]' });
		expect(moved).toBe(true);
		expect(marks.map((line) => [line.event, line.source])).toEqual([['deploy', 'github']]);
	});

	test('a GitHub deploy by anyone else keeps its mark when the Vercel input is on', async () => {
		const { moved, marks } = await deployTwice({ vercelInput: true, creator: 'octocat' });
		expect(moved).toBe(true);
		expect(marks.filter((line) => line.event === 'deploy').map((line) => line.source)).toEqual([
			'github',
		]);
	});

	test.failing(
		'a Vercel production deploy is marked once: succeeded, promoted and the GitHub twin',
		async () => {
			const { w } = await deployTwice({ vercelInput: true, creator: 'vercel[bot]' });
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
			expect(w.logs.filter((line) => line.annotation === 'deploy')).toHaveLength(1);
		},
	);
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
		state: () => w.plane.workItems.find((candidate) => candidate.id === item)?.state,
	};
}

/** The rollout of a1 reached production: the work item moved, one note, one mark — the GitHub path's. */
function expectDelivered({ w, item, state }: ReturnType<typeof awaitingRollout>) {
	expect(state()).toBe('eng-done');
	expect(w.plane.commentsOf(item).map((c) => c.external_id)).toContain(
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
		expect(res.status).toBe(200);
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
			w.plane.workItems.filter((i) => i.project === 'p-inc').map((i) => i.external_id),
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

describe('a failed rollout while Plane is down', () => {
	test.failing(
		'a Dokploy build that failed while Plane was down still opens its incident',
		async () => {
			const w = world();
			w.plane.failNext('createWorkItem', new PlaneApiError(503, 'POST', '/work-items/'));
			await w.send(dokployRequest('acme', dokployBuild('error')));
			expect(w.plane.workItems.map((i) => i.external_id)).toContain('dokploy:api:build');
		},
	);
});
