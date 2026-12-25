import type { Tenant } from '../src/config.ts';
import type { DeployResult } from '../src/delivery/deploy.ts';
import { type DeliveryPorts, type EventDeps, eventsOf } from '../src/delivery/deps.ts';
import { createDelivery, type DeployFact, type Delivery } from '../src/delivery/index.ts';
import type { SyncCause } from '../src/delivery/sync.ts';
import type { GitHubApi, Pull } from '../src/github/client.ts';
import type { PlaneApi } from '../src/plane.ts';
import { Store } from '../src/store.ts';
import { tenantOf } from './config-fixture.ts';
import { FakeGitHub } from './fake-github.ts';
import { type FakeLink, FakePlane } from './fake-plane.ts';

export const REPO = 'acme/api';

export const BASE_PULL: Pull = {
	repo: 'acme/api',
	number: 1,
	url: 'https://github.com/acme/api/pull/1',
	title: 't',
	body: '',
	head: 'h',
	base: 'main',
	draft: false,
	state: 'open',
	merged: false,
	mergeSha: null,
};

/**
 * FakePlane + FakeGitHub behind the service's own assembly of the delivery deps, for the `acme` tenant unless
 * another is given; no App covers repos under `other/`. Projects and states are cached as in the service, and the
 * clock stands still: a test prepares them before the first event.
 */
export function deliveryWorld(
	options: {
		tenant?: Tenant;
		plane?: FakePlane;
		/** What the ports get instead of the fakes: a wrapper of `plane`, of the GitHub lookup, or a store. */
		wrapPlane?: (plane: FakePlane) => PlaneApi;
		github?: (gh: FakeGitHub) => (repo: string) => Promise<GitHubApi | null>;
		store?: DeliveryPorts['store'];
	} = {},
) {
	const tenant = options.tenant ?? tenantOf();
	const plane = options.plane ?? FakePlane.delivery();
	const gh = new FakeGitHub();
	const warns: Array<{ reason: string; entry: Record<string, string> }> = [];
	const own = new Store(':memory:');
	const store = options.store ?? own;
	const ports: DeliveryPorts = {
		tenant,
		plane: options.wrapPlane?.(plane) ?? plane,
		github: options.github?.(gh) ?? (async (repo) => (repo.startsWith('other/') ? null : gh)),
		store,
		warnOnce: (reason, entry) => warns.push({ reason, entry }),
		now: () => Date.parse('2026-10-28T12:00:00.000Z'),
	};
	const delivery: Delivery = createDelivery(ports);
	/** Fresh deps of one event, as the handlers get them. */
	const event: () => EventDeps = eventsOf(ports);
	/** The journal, without tenant and time. */
	const moves = () => {
		if (options.store)
			throw new Error(
				"moves() reads the journal of the world's own store, and `options.store` replaced it: it would be empty whatever happened; read the journal of the store you passed",
			);
		return own.journalSince('2026-01-01T00:00:00.000Z').map(({ key, from, to, cause }) => ({
			key,
			from,
			to,
			cause,
		}));
	};
	const deployCursor = store.cursorFor(tenant.id);
	/** `get` answers the sha; `set` seeds a cursor of 09:00, older than every fact. */
	const cursor = {
		get: (repo: string, env: string) => deployCursor.get(repo, env)?.sha ?? null,
		set: (repo: string, env: string, sha: string, at = '2026-10-28T09:00:00.000Z') =>
			deployCursor.set(repo, env, sha, at),
	};
	/** A work item in `state`, linked to each `[repo, number]`; returns its id. */
	const item = (key: string, state: string, pulls: Array<[string, number]> = []) => {
		const id = plane.addWorkItem(key, state);
		const project = plane.workItems.find((w) => w.id === id)?.project as string;
		for (const [repo, number] of pulls) {
			plane.links.push({
				id: `l-${repo}-${number}`,
				project,
				workItemId: id,
				url: `https://github.com/${repo}/pull/${number}`,
				title: `GitHub: ${repo}#${number}`,
			});
		}
		return id;
	};
	const stateOf = (id: string) => plane.workItems.find((w) => w.id === id)?.state;
	const linksOf = (id: string): FakeLink[] => plane.links.filter((l) => l.workItemId === id);
	/** The ids of a work item's comments' external ids, in creation order. */
	const commentIds = (id: string) => plane.commentsOf(id).map((c) => c.external_id);
	const pr = (pull: Pull | null = null, deliveryId = 'd1'): Extract<SyncCause, { kind: 'pr' }> => ({
		kind: 'pr',
		pull: pull ?? ({ repo: 'acme/api', number: 1, url: '' } as Pull),
		deliveryId,
	});
	return {
		plane,
		gh,
		delivery,
		event,
		warns,
		moves,
		cursor,
		item,
		stateOf,
		linksOf,
		commentIds,
		pr,
	};
}

export function tenantProjects(projects: Record<string, Record<string, string | null>>) {
	const base = tenantOf().delivery as NonNullable<Tenant['delivery']>;
	return tenantOf({ delivery: { ...base, projects } });
}

export function fact(sha: string, over: Partial<DeployFact> = {}): DeployFact {
	return {
		repo: REPO,
		environment: 'staging',
		sha,
		deploymentId: null,
		logUrl: 'https://github.com/acme/api/actions/runs/1',
		at: '2026-10-28T10:00:00.000Z',
		...over,
	};
}

/** A squash-merged PR: the commit, the PR with a key in its title, its merge. */
export function squash(
	w: ReturnType<typeof deliveryWorld>,
	sha: string,
	parent: string,
	number: number,
	key: string,
) {
	w.gh.commit(sha, [parent], `${key} change (#${number})`);
	w.gh.pull({ repo: REPO, number, title: `${key} change` }).mergePull(REPO, number, sha);
}

export const keysOf = (r: DeployResult) => r.notes.map((n) => n.key);
