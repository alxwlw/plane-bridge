import { describe, expect, test } from 'bun:test';

import type { Tenant } from '../src/config.ts';
import type { DeployFact, PullEvent } from '../src/delivery/index.ts';
import { syncTask } from '../src/delivery/sync.ts';
import { tenantOf } from './config-fixture.ts';
import { BASE_PULL, deliveryWorld, fact } from './delivery-world.ts';

const BASE_DELIVERY = tenantOf().delivery as NonNullable<Tenant['delivery']>;

function tenantRepos(repos: NonNullable<Tenant['delivery']>['repos']): Tenant {
	return tenantOf({ delivery: { ...BASE_DELIVERY, repos } });
}

describe('what an environment runs decides where a merged PR stands', () => {
	/** ENG-1 in In Progress with the merged acme/api#1; commits c1 <- c2 <- c3. */
	function merged(mergeSha: string, tenant?: Tenant) {
		const w = deliveryWorld({ tenant });
		const id = w.item('ENG-1', 'In Progress', [['acme/api', 1]]);
		w.gh.commit('c1', [], 'one').commit('c2', ['c1'], 'two').commit('c3', ['c2'], 'three');
		w.gh.pull({ repo: 'acme/api', number: 1, title: 'ENG-1 api' });
		w.gh.mergePull('acme/api', 1, mergeSha);
		const state = async () => {
			await syncTask(w.event(), 'ENG-1', w.pr());
			return w.stateOf(id);
		};
		return { ...w, id, state };
	}

	test('a deploy of a later commit carries it', async () => {
		const w = merged('c1');
		w.gh.deploy('acme/api', 'staging', 'c2', 'success');
		expect(await w.state()).toBe('eng-on-staging');
	});

	test('a deploy of an earlier commit does not', async () => {
		const w = merged('c3');
		w.gh.deploy('acme/api', 'staging', 'c2', 'success');
		expect(await w.state()).toBe('eng-in-review');
	});

	test('a failed deploy on top is skipped', async () => {
		const w = merged('c1');
		w.gh.deploy('acme/api', 'staging', 'c2', 'success');
		w.gh.deploy('acme/api', 'staging', 'c3', 'failure');
		expect(await w.state()).toBe('eng-on-staging');
	});

	test('a failed deploy does not count as one', async () => {
		const w = merged('c2');
		w.gh.deploy('acme/api', 'staging', 'c1', 'success');
		w.gh.deploy('acme/api', 'staging', 'c3', 'failure');
		expect(await w.state()).toBe('eng-in-review');
	});

	test('no deploy yet', async () => {
		const w = merged('c1');
		expect(await w.state()).toBe('eng-in-review');
	});

	test('the deployed commit is gone after a force-push', async () => {
		const w = merged('c1');
		w.gh.deploy('acme/api', 'staging', 'c2', 'success');
		w.gh.removeCommit('c2');
		expect(await w.state()).toBe('eng-in-review');
	});

	test('a repository no App covers', async () => {
		const staging = { name: 'staging', state: 'On staging', release: false };
		const w = deliveryWorld({
			tenant: tenantRepos([...BASE_DELIVERY.repos, { repo: 'other/lib', environments: [staging] }]),
		});
		const id = w.item('ENG-1', 'In Progress');
		w.gh.commit('c1', [], 'one');
		w.gh.deploy('other/lib', 'staging', 'c1', 'success');
		const pull = {
			...BASE_PULL,
			repo: 'other/lib',
			number: 3,
			url: 'https://github.com/other/lib/pull/3',
			title: 'ENG-1 lib',
			state: 'closed' as const,
			merged: true,
			mergeSha: 'c1',
		};
		await syncTask(w.event(), 'ENG-1', w.pr(pull), [pull]);
		expect(w.stateOf(id)).toBe('eng-in-review');
	});

	test('one deployed merge commit says nothing about another of the same repository', async () => {
		const w = merged('c1');
		w.gh
			.pull({ repo: 'acme/api', number: 2, title: 'ENG-1 api, again' })
			.mergePull('acme/api', 2, 'c3');
		w.plane.links.push({
			id: 'l-2',
			project: 'p-eng',
			workItemId: w.id,
			url: 'https://github.com/acme/api/pull/2',
			title: 'GitHub: acme/api#2',
		});
		w.gh.deploy('acme/api', 'staging', 'c2', 'success');
		expect(await w.state()).toBe('eng-in-review');
	});

	test('a deploy from a side branch does not carry it', async () => {
		const w = merged('c2');
		w.gh.commit('d1', ['c1'], 'side');
		w.gh.deploy('acme/api', 'staging', 'd1', 'success');
		expect(await w.state()).toBe('eng-in-review');
	});

	test('two PRs of one environment ask for its deployments once', async () => {
		const w = merged('c1');
		w.gh
			.pull({ repo: 'acme/api', number: 2, title: 'ENG-1 api, again' })
			.mergePull('acme/api', 2, 'c2');
		w.plane.links.push({
			id: 'l-2',
			project: 'p-eng',
			workItemId: w.id,
			url: 'https://github.com/acme/api/pull/2',
			title: 'GitHub: acme/api#2',
		});
		const deploymentId = w.gh.deploy('acme/api', 'staging', 'c2', 'success');
		expect(await w.state()).toBe('eng-on-staging');
		const calls = (prefix: string) => w.gh.calls.filter((c) => c.startsWith(prefix));
		expect(calls('listDeployments')).toEqual([
			'listDeployments acme/api production 20',
			'listDeployments acme/api staging 20',
		]);
		expect(calls('latestStatus')).toEqual([`latestStatus acme/api ${deploymentId}`]);
		// Each merge commit is still compared with what runs.
		expect(calls('compare')).toEqual(['compare acme/api c1...c2', 'compare acme/api c2...c2']);
	});

	test("one repository's deploy says nothing about another", async () => {
		const environments = [{ name: 'staging', state: 'On staging', release: false }];
		const w = deliveryWorld({
			tenant: tenantRepos([
				{ repo: 'acme/api', environments },
				{ repo: 'acme/web', environments },
			]),
		});
		const id = w.item('ENG-1', 'In Progress', [
			['acme/api', 1],
			['acme/web', 2],
		]);
		w.gh.commit('c1', [], 'one');
		w.gh.pull({ repo: 'acme/api', number: 1, title: 'ENG-1 api' }).mergePull('acme/api', 1, 'c1');
		w.gh.pull({ repo: 'acme/web', number: 2, title: 'ENG-1 web' }).mergePull('acme/web', 2, 'c1');
		w.gh.deploy('acme/api', 'staging', 'c1', 'success');
		await syncTask(w.event(), 'ENG-1', w.pr());
		expect(w.stateOf(id)).toBe('eng-in-review');
	});

	test('a failed lookup is asked again', async () => {
		const w = merged('c1');
		w.gh.deploy('acme/api', 'staging', 'c1', 'success');
		const list = w.gh.listDeployments.bind(w.gh);
		// One event's memory: the second ask goes through the same deps.
		const deps = w.event();
		let failures = 1;
		w.gh.listDeployments = async (...args) => {
			if (failures-- > 0) throw new Error('network');
			return list(...args);
		};
		await expect(syncTask(deps, 'ENG-1', w.pr())).rejects.toThrow('network');
		await syncTask(deps, 'ENG-1', w.pr());
		expect(w.stateOf(w.id)).toBe('eng-on-staging');
	});

	test('one event asks about an environment once', async () => {
		const w = deliveryWorld();
		const first = w.item('ENG-1', 'In Progress');
		const second = w.item('ENG-2', 'In Progress');
		w.gh.commit('c1', [], 'one');
		w.gh.pull({ repo: 'acme/api', number: 1, title: 'ENG-1 ENG-2 fix' });
		w.gh.mergePull('acme/api', 1, 'c1');
		w.gh.deploy('acme/api', 'staging', 'c1', 'success');
		const event: PullEvent = {
			kind: 'pull_request',
			appId: 1000001,
			deliveryId: 'd1',
			installationId: 1,
			action: 'closed',
			pull: {
				...BASE_PULL,
				title: 'ENG-1 ENG-2 fix',
				state: 'closed',
				merged: true,
				mergeSha: 'c1',
			},
		};
		await w.delivery.pullRequest(event);
		const asked = (environment: string) =>
			w.gh.calls.filter((c) => c === `listDeployments acme/api ${environment} 20`).length;
		expect([asked('production'), asked('staging')]).toEqual([1, 1]);
		expect(w.gh.calls.filter((c) => c === 'compare acme/api c1...c1')).toHaveLength(1);
		expect([w.stateOf(first), w.stateOf(second)]).toEqual(['eng-on-staging', 'eng-on-staging']);
	});
});

describe('a promote GitHub has no record of', () => {
	const environments = [{ name: 'production', state: 'Done', release: false }];
	const hour = (h: number) => `2026-10-28T1${h}:00:00.000Z`;

	/**
	 * acme/api and acme/web go to production. ENG-1 has acme/api#1 (merged as a1, after a0) and, when `twoPulls`,
	 * acme/web#2 (merged as b1, after b0).
	 */
	function production(twoPulls: boolean) {
		const w = deliveryWorld({
			tenant: tenantRepos([
				{ repo: 'acme/api', environments },
				{ repo: 'acme/web', environments },
			]),
		});
		w.gh.commit('a0', [], 'init').commit('a1', ['a0'], 'ENG-1 api (#1)');
		w.gh.commit('b0', [], 'init').commit('b1', ['b0'], 'ENG-1 web (#2)');
		const id = w.item('ENG-1', 'In Progress');
		const pulls = twoPulls ? (['api', 'web'] as const) : (['api'] as const);
		for (const [i, name] of pulls.entries()) {
			const repo = `acme/${name}`;
			w.gh.pull({ repo, number: i + 1, title: `ENG-1 ${name}` });
			w.gh.mergePull(repo, i + 1, i === 0 ? 'a1' : 'b1');
			w.plane.links.push({
				id: `l-${name}`,
				project: 'p-eng',
				workItemId: id,
				url: `https://github.com/${repo}/pull/${i + 1}`,
				title: `GitHub: ${repo}#${i + 1}`,
			});
		}
		const handle = (over: Partial<DeployFact> & { repo: string; sha: string; at: string }) =>
			w.delivery.deploy(fact(over.sha, { environment: 'production', ...over }));
		/** A deploy GitHub records: a successful deployment, then its event. */
		const deploy = (name: 'api' | 'web', sha: string, h: number) => {
			const repo = `acme/${name}`;
			const deploymentId = w.gh.deploy(repo, 'production', sha, 'success', undefined, hour(h));
			return handle({ repo, sha, at: hour(h), deploymentId });
		};
		/** A promote: the event alone, GitHub has no deployment for it. */
		const promote = (sha: string, h: number) =>
			handle({ repo: 'acme/api', sha, at: hour(h), deploymentId: null });
		return { ...w, id, deploy, promote };
	}

	/** api a0, web b0, api a1, api back to a0 by `back`, web b1. */
	async function apiTakenBack(back: 'promote' | 'deploy') {
		const w = production(true);
		await w.deploy('api', 'a0', 0);
		await w.deploy('web', 'b0', 1);
		await w.deploy('api', 'a1', 2);
		if (back === 'promote') await w.promote('a0', 3);
		else await w.deploy('api', 'a0', 3);
		await w.deploy('web', 'b1', 4);
		return w.stateOf(w.id);
	}

	test('a task whose PR was promoted away does not reach Done with the other repository', async () => {
		expect(await apiTakenBack('promote')).toBe('eng-in-review');
	});

	test('the same way back through a new GitHub deployment holds it', async () => {
		expect(await apiTakenBack('deploy')).toBe('eng-in-review');
	});

	test('promoted back and forth, the task moves when its commit is live again', async () => {
		const w = production(false);
		await w.deploy('api', 'a0', 0);
		await w.deploy('api', 'a1', 1);
		await w.plane.setWorkItemState('p-eng', w.id, 'eng-in-review');
		await w.promote('a0', 2);
		await w.promote('a1', 3);
		expect(w.stateOf(w.id)).toBe('eng-done');
	});

	test('a promote forward counts for the next deploy of another repository', async () => {
		const w = production(true);
		await w.deploy('api', 'a0', 0);
		await w.deploy('web', 'b0', 1);
		await w.promote('a1', 2);
		await w.deploy('web', 'b1', 3);
		expect(w.stateOf(w.id)).toBe('eng-done');
	});

	test('a deploy whose delivery was lost counts through GitHub', async () => {
		const w = production(true);
		await w.deploy('api', 'a0', 0);
		await w.deploy('web', 'b0', 1);
		w.gh.deploy('acme/api', 'production', 'a1', 'success', undefined, hour(2));
		await w.deploy('web', 'b1', 3);
		expect(w.stateOf(w.id)).toBe('eng-done');
	});

	test('a promote back to the commit the cursor names outlives a deploy whose delivery was lost', async () => {
		const w = production(true);
		w.cursor.set('acme/api', 'production', 'a0', hour(0));
		w.gh.deploy('acme/api', 'production', 'a1', 'success', undefined, hour(1));
		await w.promote('a0', 2);
		await w.deploy('web', 'b1', 3);
		expect(w.stateOf(w.id)).toBe('eng-in-review');
	});

	test('a late delivery of the standing commit leaves the time of the cursor', async () => {
		const w = production(false);
		w.cursor.set('acme/api', 'production', 'a0', hour(2));
		await w.promote('a0', 1);
		expect(w.event().cursor.get('acme/api', 'production')).toEqual({ sha: 'a0', at: hour(2) });
	});

	test("at the same time GitHub's record wins", async () => {
		const w = production(true);
		w.cursor.set('acme/api', 'production', 'a0', hour(1));
		w.gh.deploy('acme/api', 'production', 'a1', 'success', undefined, hour(1));
		await w.deploy('web', 'b1', 2);
		expect(w.stateOf(w.id)).toBe('eng-done');
	});

	test('with every recorded deployment failed the cursor still knows', async () => {
		const w = production(true);
		w.cursor.set('acme/api', 'production', 'a1');
		for (let i = 0; i < 20; i++) w.gh.deploy('acme/api', 'production', 'a0', 'failure');
		await w.deploy('web', 'b1', 2);
		expect(w.stateOf(w.id)).toBe('eng-done');
	});

	test('a deploy counts for its own environment before the cursor is written', async () => {
		const w = production(false);
		await w.deploy('api', 'a0', 0);
		await w.deploy('api', 'a1', 1);
		await w.plane.setWorkItemState('p-eng', w.id, 'eng-in-review');
		await w.promote('a0', 2);
		await w.promote('a1', 3);
		expect(w.stateOf(w.id)).toBe('eng-done');
	});

	test('a late job does not move a work item past a rollback GitHub already records', async () => {
		const w = production(false);
		await w.deploy('api', 'a0', 0);
		// GitHub has the rollback to a0 before the job of the a1 deploy runs.
		const late = w.gh.deploy('acme/api', 'production', 'a1', 'success', undefined, hour(1));
		w.gh.deploy('acme/api', 'production', 'a0', 'success', undefined, hour(2));
		await w.delivery.deploy(
			fact('a1', { environment: 'production', at: hour(1), deploymentId: late }),
		);
		expect(w.stateOf(w.id)).toBe('eng-in-review');
	});
});
