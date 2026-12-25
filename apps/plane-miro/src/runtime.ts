// Adapted from apps/plane-discord/src/runtime.ts.
import { planeHttp } from '@alxwlw/plane-app/http';
import { cached, cachedBy } from '@alxwlw/plane-kit/cache';

import type { Tenant } from './config.ts';
import { type MiroApi, MiroClient } from './miro/rest.ts';
import { botTokenAuth, type Fetch } from './plane/auth.ts';
import {
	type PlaneApi,
	PlaneClient,
	type ProjectSummary,
	type SearchHit,
	type StateSummary,
} from './plane/client.ts';
import type { Store } from './store.ts';

export const CACHE_TTL_MS = 10 * 60_000;

/** `LAB-40`: what the panel's search takes for a key, not for text. */
const WORK_ITEM_KEY = /^[A-Za-z][A-Za-z0-9]{0,11}-\d{1,9}$/;

/** keyOf: the project is not in the workspace's project list (deleted, or created after the last reload). */
export class UnknownProject extends Error {
	override name = 'UnknownProject';

	constructor() {
		super('unknown project');
	}
}

export type TenantRuntime = {
	tenant: Tenant;
	plane: PlaneApi;
	miro: MiroApi;
	/**
	 * Projects without hiddenProjects and without archived ones (probe: the bot sees archived projects); cached
	 * CACHE_TTL_MS.
	 */
	projects(): Promise<ProjectSummary[]>;
	/** Whether the panel may name the project; false: hidden, archived or unknown even to a fresh list. */
	offers(projectId: string): Promise<boolean>;
	isHidden(projectId: string): boolean;
	/** Work items by key or text, in projects the panel offers. */
	search(query: string): Promise<SearchHit[]>;
	/** `<identifier>-<sequenceId>` from the full (unfiltered) project list; throws if a fresh one does not have the project either. */
	keyOf(projectId: string, sequenceId: number): Promise<string>;
	/** null: the project has no such state. */
	state(projectId: string, stateId: string): Promise<StateSummary | null>;
	/** Display names in the order of `ids`; ids that are not workspace members are dropped. */
	memberNames(ids: readonly string[]): Promise<string[]>;
};

export function createRuntime(
	tenant: Tenant,
	deps: {
		planeUrl: string;
		store: Store;
		fetch?: Fetch;
		now?: () => number;
		minGapMs?: number;
		plane?: PlaneApi;
		miro?: MiroApi;
	},
): TenantRuntime {
	const plane =
		deps.plane ??
		new PlaneClient(
			planeHttp({
				planeUrl: deps.planeUrl,
				workspace: tenant.workspace,
				fetch: deps.fetch,
				auth: botTokenAuth({
					planeUrl: deps.planeUrl,
					clientId: tenant.auth.clientId,
					clientSecret: tenant.auth.clientSecret,
					appInstallationId: tenant.auth.appInstallationId,
					fetch: deps.fetch,
					now: deps.now,
				}),
			}),
			tenant.auth.appInstallationId,
		);
	const miro =
		deps.miro ??
		new MiroClient({
			token: () => deps.store.getMiroToken(tenant.miroTeamId),
			fetch: deps.fetch,
		});
	const cache = { ttlMs: CACHE_TTL_MS, minGapMs: deps.minGapMs, now: deps.now };
	const hidden = new Set(tenant.hiddenProjects);
	const allProjects = cached(() => plane.listProjects(), cache);
	const statesOf = cachedBy((projectId) => plane.listStates(projectId), cache);
	const members = cached(() => plane.listMembers(), cache);
	const offered = (p: ProjectSummary) => !p.archived && !hidden.has(p.id);
	return {
		tenant,
		plane,
		miro,
		async projects() {
			return (await allProjects.get()).filter(offered);
		},
		async offers(projectId) {
			if (hidden.has(projectId)) return false;
			// Asked again for an archived one too: it may have been restored since the load.
			const open = (list: ProjectSummary[]) => list.some((p) => p.id === projectId && !p.archived);
			return open(await allProjects.get(open));
		},
		async search(query) {
			let hits: SearchHit[];
			if (WORK_ITEM_KEY.test(query)) {
				const key = query.toUpperCase();
				const found = await plane.getWorkItemByKey(key);
				hits =
					found === null
						? []
						: [{ id: found.id, projectId: found.projectId, key, name: found.name }];
			} else {
				hits = await plane.searchWorkItems(query);
			}
			// A hit of a project the list does not have: the project may be newer than the list.
			const list = await allProjects.get((all) =>
				hits.every((h) => all.some((p) => p.id === h.projectId)),
			);
			const visible = new Set(list.filter(offered).map((p) => p.id));
			return hits.filter((h) => visible.has(h.projectId));
		},
		isHidden: (projectId) => hidden.has(projectId),
		async keyOf(projectId, sequenceId) {
			const listed = (list: ProjectSummary[]) => list.find((p) => p.id === projectId);
			const project = listed(await allProjects.get((list) => listed(list) !== undefined));
			if (project === undefined) throw new UnknownProject();
			return `${project.identifier}-${sequenceId}`;
		},
		async state(projectId, stateId) {
			const listed = (list: StateSummary[]) => list.find((s) => s.id === stateId);
			return listed(await statesOf(projectId).get((list) => listed(list) !== undefined)) ?? null;
		},
		async memberNames(ids) {
			if (ids.length === 0) return [];
			const list = await members.get((all) => ids.every((id) => all.some((m) => m.id === id)));
			const byId = new Map(list.map((m) => [m.id, m.displayName]));
			return ids.flatMap((id) => {
				const name = byId.get(id);
				return name === undefined ? [] : [name];
			});
		},
	};
}
