import { PlaneApiError } from '@alxwlw/plane-app/http';
import { ttl } from '@alxwlw/plane-kit/ttl';

import { CACHE_TTL_MS, type Tenant } from '../config.ts';
import type { GitHubApi } from '../github/client.ts';
import { type Messages, messages } from '../i18n.ts';
import type { PlaneApi, StateSummary, WorkItemRef } from '../plane.ts';
import type { DeployCursor, Store } from '../store.ts';
import { containsVia } from './sync.ts';

export type DeliveryPorts = {
	tenant: Tenant;
	plane: PlaneApi;
	/** Installation client for the repo's owner, or null when no App of the tenant covers it. */
	github: (repo: string) => Promise<GitHubApi | null>;
	/** The deploy cursor and the journal of moves. */
	store: Pick<Store, 'cursorFor' | 'journalAdd'>;
	warnOnce: (reason: string, entry: Record<string, string>) => void;
	now: () => number;
};

/** What the handlers of one event work with. */
export type EventDeps = {
	tenant: Tenant;
	plane: PlaneApi;
	/** Installation client for the repo's owner, or null when no App of the tenant covers it. */
	github: (repo: string) => Promise<GitHubApi | null>;
	messages: Messages;
	cursor: DeployCursor;
	/** Identifiers of the workspace's projects. */
	identifiers: () => Promise<ReadonlySet<string>>;
	states: (projectId: string) => Promise<readonly StateSummary[]>;
	/** Does the environment run a commit that contains `sha`? Memoised per event. */
	contains: (repo: string, environment: string, sha: string) => Promise<boolean>;
	warnOnce: (reason: string, entry: Record<string, string>) => void;
	/**
	 * Writes the move to the journal; called right after the state write lands, before anything else can fail:
	 * a job the queue retries whole finds the work item already moved (noop), so the move is recorded where it
	 * happened.
	 */
	moved: (move: { key: string; from: string; to: string; cause: string }) => void;
};

/** The deps of one event: caches are the tenant's, what an environment runs is asked afresh. */
export function eventsOf(ports: DeliveryPorts): () => EventDeps {
	const { tenant, plane, github, store, warnOnce, now } = ports;
	const projects = ttl(() => plane.listProjects(), CACHE_TTL_MS, now);
	const states = new Map<string, () => Promise<StateSummary[]>>();
	const shared: Omit<EventDeps, 'contains'> = {
		tenant,
		plane,
		github,
		messages: messages(tenant.locale),
		cursor: store.cursorFor(tenant.id),
		identifiers: async () => new Set((await projects()).map((p) => p.identifier)),
		states: (projectId) => {
			let load = states.get(projectId);
			if (load === undefined) {
				load = ttl(() => plane.listStates(projectId), CACHE_TTL_MS, now);
				states.set(projectId, load);
			}
			return load();
		},
		warnOnce,
		moved: (move) =>
			store.journalAdd({ tenant: tenant.id, ...move, at: new Date(now()).toISOString() }),
	};
	// The `contains` memo lives as long as one event, never as long as the tenant.
	return () => ({ ...shared, contains: containsVia(github) });
}

/**
 * Runs `run` for the work item `key`. A project the bot is not a member of (403) or a work item that vanished
 * (404) must not poison the delivery queue: the key is skipped with a warning (once per project) and `fallback`
 * stands in. Every other error propagates, so the queue retries it.
 */
export async function tolerateGone<T>(
	deps: Pick<EventDeps, 'warnOnce'>,
	key: string,
	fallback: T,
	run: () => Promise<T>,
): Promise<T> {
	try {
		return await run();
	} catch (err) {
		if (!(err instanceof PlaneApiError) || (err.status !== 403 && err.status !== 404)) throw err;
		const project = key.slice(0, key.lastIndexOf('-'));
		deps.warnOnce(
			err.status === 403 ? `plane_forbidden:${project}` : `plane_not_found:${project}`,
			{
				project,
			},
		);
		return fallback;
	}
}

/** `run` on the work item `key`; no such item, a forbidden project or an item that vanished give `fallback`. */
export function withItem<T>(
	deps: Pick<EventDeps, 'plane' | 'warnOnce'>,
	key: string,
	fallback: T,
	run: (item: WorkItemRef) => Promise<T>,
): Promise<T> {
	return tolerateGone(deps, key, fallback, async () => {
		const item = await deps.plane.getWorkItemByKey(key);
		return item === null ? fallback : run(item);
	});
}
