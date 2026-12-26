// Adapted from apps/plane-discord/src/runtime.ts.
import { planeHttp, type Upsert } from '@alxwlw/plane-app/http';
import { cached, cachedBy } from '@alxwlw/plane-kit/cache';

import type { Tenant } from './config.ts';
import { type MiroApi, MiroClient } from './miro/rest.ts';
import { botTokenAuth, type Fetch } from './plane/auth.ts';
import {
	type NewComment,
	type NewWorkItem,
	type PlaneApi,
	PlaneClient,
	type ProjectSummary,
	type SearchHit,
	type StateSummary,
	type WorkItem,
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

declare const seenProject: unique symbol;
declare const seenItem: unique symbol;

/** A project the tenant may see. Only the runtime makes one: code without it cannot ask Plane about the project. */
export type VisibleProject = { readonly projectId: string; readonly [seenProject]: true };
/**
 * A work item the tenant may see; its project is visible too, so it serves wherever a project does. It says the item
 * was visible when checked: it lives inside one handler, is not stored and not queued.
 */
export type VisibleItem = VisibleProject & { readonly id: string; readonly [seenItem]: true };

export type SeenWorkItem = WorkItem & VisibleItem;

/** `PlaneApi` for what the tenant may see: a pass stands for the pair of ids. There is no read of a work item here. */
export type SeenPlane = {
	botUserId(): Promise<string>;
	createWorkItem(project: VisibleProject, item: NewWorkItem): Promise<Upsert>;
	createLink(
		item: VisibleItem,
		link: { url: string; title: string },
	): Promise<'created' | 'exists'>;
	updateDescription(item: VisibleItem, html: string): Promise<void>;
	findCommentByExternalId(
		item: VisibleItem,
		source: string,
		externalIds: readonly string[],
	): Promise<{ id: string } | null>;
	createComment(item: VisibleItem, comment: NewComment): Promise<Upsert>;
};

export type TenantRuntime = {
	tenant: Tenant;
	/** Plane for what the tenant may see. A read of a work item is `read` below: it checks the answer. */
	plane: SeenPlane;
	miro: MiroApi;
	/**
	 * Projects without hiddenProjects and without archived ones (probe: the bot sees archived projects); cached
	 * CACHE_TTL_MS.
	 */
	projects(): Promise<ProjectSummary[]>;
	/** Whether the panel may name the project; false: hidden, archived or unknown even to a fresh list. */
	offers(projectId: string): Promise<boolean>;
	/** A project named by an event, a stored row or a request; null: hidden. Asks Plane nothing. */
	project(projectId: string): VisibleProject | null;
	/** The same item, when its project is visible. */
	visible<T extends { id: string; projectId: string }>(item: T): (T & VisibleItem) | null;
	/** null: gone from Plane, or archived, draft, in triage. */
	read(project: VisibleProject, workItemId: string): Promise<SeenWorkItem | null>;
	/** Work items by key or text, in projects the panel offers. */
	search(query: string): Promise<SearchHit[]>;
	/** `<identifier>-<sequenceId>` from the full (unfiltered) project list; throws if a fresh one does not have the project either. */
	keyOf(item: VisibleItem, sequenceId: number): Promise<string>;
	/** null: the project has no such state. */
	state(item: VisibleItem, stateId: string): Promise<StateSummary | null>;
	/** Display names in the order of `ids`; ids that are not workspace members are dropped. */
	memberNames(ids: readonly string[]): Promise<string[]>;
};

function seenPlane(plane: PlaneApi): SeenPlane {
	return {
		botUserId: () => plane.botUserId(),
		createWorkItem: (project, item) => plane.createWorkItem(project.projectId, item),
		createLink: (item, link) => plane.createLink(item.projectId, item.id, link),
		updateDescription: (item, html) => plane.updateDescription(item.projectId, item.id, html),
		findCommentByExternalId: (item, source, externalIds) =>
			plane.findCommentByExternalId(item.projectId, item.id, source, externalIds),
		createComment: (item, comment) => plane.createComment(item.projectId, item.id, comment),
	};
}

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
	// The only two places that issue a pass.
	const project = (projectId: string) =>
		hidden.has(projectId) ? null : ({ projectId } as VisibleProject);
	const visible = <T extends { id: string; projectId: string }>(item: T) =>
		hidden.has(item.projectId) ? null : (item as T & VisibleItem);
	return {
		tenant,
		plane: seenPlane(plane),
		miro,
		project,
		visible,
		async read(seen, workItemId) {
			const found = await plane.getWorkItem(seen.projectId, workItemId);
			return found === null ? null : visible(found);
		},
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
			const offeredIds = new Set(list.filter(offered).map((p) => p.id));
			return hits.filter((h) => offeredIds.has(h.projectId));
		},
		async keyOf(item, sequenceId) {
			const listed = (list: ProjectSummary[]) => list.find((p) => p.id === item.projectId);
			const found = listed(await allProjects.get((list) => listed(list) !== undefined));
			if (found === undefined) throw new UnknownProject();
			return `${found.identifier}-${sequenceId}`;
		},
		async state(item, stateId) {
			const listed = (list: StateSummary[]) => list.find((s) => s.id === stateId);
			const cache = statesOf(item.projectId);
			return listed(await cache.get((list) => listed(list) !== undefined)) ?? null;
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
