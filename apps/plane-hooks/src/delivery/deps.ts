import { ttl } from '@alxwlw/plane-kit/ttl';

import { CACHE_TTL_MS, type Tenant } from '../config.ts';
import type { GitHubApi } from '../github/client.ts';
import { messages } from '../i18n.ts';
import type { PlaneApi, ProjectSummary, StateSummary } from '../plane.ts';
import { publishRelease } from '../release.ts';
import type { Store } from '../store.ts';
import type { DeployDeps } from './deploy.ts';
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

/** The deps of one event: caches are the tenant's, what an environment runs is asked afresh. */
export function eventsOf(ports: DeliveryPorts): () => DeployDeps {
	const { tenant, plane, github, store, warnOnce, now } = ports;
	const projects = ttl(() => plane.listProjects(), CACHE_TTL_MS, now);
	const states = new Map<string, () => Promise<StateSummary[]>>();
	const shared: Omit<DeployDeps, 'contains'> = {
		tenant,
		plane,
		github,
		projects: (): Promise<readonly ProjectSummary[]> => projects(),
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
		releases: (draft, items) =>
			publishRelease({ plane, messages: messages(tenant.locale) }, draft, items),
		cursor: store.cursorFor(tenant.id),
	};
	// The `contains` memo lives as long as one event, never as long as the tenant.
	return () => ({ ...shared, contains: containsVia(github) });
}
