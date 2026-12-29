import { type Fetch, installationHttp } from '@alxwlw/plane-app';
import { PlaneApiError, type Upsert } from '@alxwlw/plane-app/http';
import { cached, cachedBy } from '@alxwlw/plane-kit/cache';

import { scopesOf, type Tenant, usesIntake } from './config.ts';
import {
	type CommentDetail,
	type IntakeStatus,
	type MemberSummary,
	type NewComment,
	type NewIntakeItem,
	type NewWorkItem,
	type PlaneApi,
	PlaneClient,
	type ProjectSummary,
	type StateSummary,
	type WorkItem,
} from './plane/client.ts';
import { type UserMap, userMap, workItemKey } from './text.ts';
import { sightOf, type VisibleItem, type VisibleProject } from './visibility.ts';

export const CACHE_TTL_MS = 10 * 60_000;

/** `PlaneApi` for what the server may see: a pass stands for the pair of ids. There is no read of a work item here. */
export type SeenPlane = {
	botUserId(): Promise<string>;
	getWorkItemModules(item: VisibleItem, moduleIds: readonly string[]): Promise<string[]>;
	getComment(item: VisibleItem, commentId: string): Promise<CommentDetail>;
	findWorkItemByExternalId(
		project: VisibleProject,
		source: string,
		externalId: string,
	): Promise<{ id: string } | null>;
	createWorkItem(project: VisibleProject, item: NewWorkItem): Promise<Upsert>;
	findCommentByExternalId(
		item: VisibleItem,
		source: string,
		externalIds: readonly string[],
	): Promise<{ id: string } | null>;
	createComment(item: VisibleItem, comment: NewComment): Promise<Upsert>;
	createRunActivity(runId: string, body: string): Promise<void>;
	createIntakeItem(project: VisibleProject, item: NewIntakeItem): Promise<{ id: string }>;
};

export type SeenWorkItem = WorkItem & VisibleItem;

/**
 * `lists`, `keyOf`, `state` and `members` ask Plane again when their cache misses (`plane-kit/cache`), so callers
 * never refresh anything; `locate` walks the cached projects as they are, and reads of work items are not cached.
 */
export type TenantRuntime = {
	tenant: Tenant;
	users: UserMap;
	/** Plane for what this server may see. Reads of a work item are below: they check it. */
	plane: SeenPlane;
	/** null: hidden from this server. Asks Plane nothing. */
	project(projectId: string): VisibleProject | null;
	/** Projects to choose from: visible, not archived. null while cold. Synchronous: a Discord modal has 3 s. */
	offered(): ProjectSummary[] | null;
	/** null: a hidden label. Reads the item only when its project has hidden labels. */
	item(project: VisibleProject, workItemId: string): Promise<VisibleItem | null>;
	/**
	 * The item as Plane has it now; for a tenant that uses Intake, also that of a request not accepted. null: a hidden
	 * label; an item Plane does not have throws its 404, a deleted one its 403.
	 */
	read(project: VisibleProject, workItemId: string): Promise<SeenWorkItem | null>;
	/** `read` without the Intake record: a request not accepted throws the 404. It says where an item is shown. */
	readById(project: VisibleProject, workItemId: string): Promise<SeenWorkItem | null>;
	/**
	 * The Intake record of an item; an item that reads without one counts as accepted. null: no record and the item is
	 * not readable either, or the item is hidden from this server.
	 */
	request(
		project: VisibleProject,
		workItemId: string,
	): Promise<{ status: IntakeStatus; duplicateOf: string | null; item: SeenWorkItem } | null>;
	/** null: no such key, or hidden: the two look the same. */
	readByKey(key: string): Promise<SeenWorkItem | null>;
	/** The project that holds an item known only by its id, hidden or not: ask `project` before using it. */
	locate(workItemId: string): Promise<string | null>;
	/** Whether Plane lists the project, asked before an item of it is read: Plane may refuse that read. */
	lists(project: VisibleProject): Promise<boolean>;
	/** null: Plane does not list the project. */
	keyOf(item: VisibleItem, sequenceId: number): Promise<string | null>;
	/** null: the project has no such state. */
	state(item: VisibleItem, stateId: string): Promise<StateSummary | null>;
	/** By id; an id that is not a member is left out. No ids, no request. */
	members(ids: readonly string[]): Promise<ReadonlyMap<string, MemberSummary>>;
};

export type Runtime = TenantRuntime & {
	/** Loads projects and the bot user in the background-friendly way: one promise, rejects on the first failure. */
	warm(): Promise<void>;
};

function seenPlane(plane: PlaneApi): SeenPlane {
	return {
		botUserId: () => plane.botUserId(),
		getWorkItemModules: (item, moduleIds) =>
			plane.getWorkItemModules(item.projectId, item.id, moduleIds),
		getComment: (item, commentId) => plane.getComment(item.projectId, item.id, commentId),
		findCommentByExternalId: (item, source, externalIds) =>
			plane.findCommentByExternalId(item.projectId, item.id, source, externalIds),
		createComment: (item, comment) => plane.createComment(item.projectId, item.id, comment),
		findWorkItemByExternalId: (project, source, externalId) =>
			plane.findWorkItemByExternalId(project.projectId, source, externalId),
		createWorkItem: (project, item) => plane.createWorkItem(project.projectId, item),
		createRunActivity: (runId, body) => plane.createRunActivity(runId, body),
		createIntakeItem: (project, item) => plane.createIntakeItem(project.projectId, item),
	};
}

export function createRuntime(
	tenant: Tenant,
	options: {
		planeUrl: string;
		fetch?: Fetch;
		now?: () => number;
		minGapMs?: number;
		/** A ready client, used instead of the one built from the tenant. */
		plane?: PlaneApi;
	},
): Runtime {
	const now = options.now ?? (() => Date.now());
	const plane =
		options.plane ??
		new PlaneClient(
			installationHttp({
				planeUrl: options.planeUrl,
				tenant,
				scopes: scopesOf(tenant),
				fetch: options.fetch,
				now,
			}),
			tenant.auth.appInstallationId,
		);
	const cache = { ttlMs: CACHE_TTL_MS, minGapMs: options.minGapMs, now };
	const projects = cached(() => plane.listProjects(), cache);
	const states = cachedBy((projectId) => plane.listStates(projectId), cache);
	const members = cached(() => plane.listMembers(), cache);
	const listedProject = async (projectId: string) => {
		const listed = (list: ProjectSummary[]) => list.find((p) => p.id === projectId);
		return listed(await projects.get((list) => listed(list) !== undefined));
	};
	// The rule is asked at call time, of the tenant the runtime holds then.
	const sight = () => sightOf(runtime.tenant);
	const readById = async (project: VisibleProject, workItemId: string) =>
		sight().item(await plane.getWorkItem(project.projectId, workItemId));
	// Plane does not show the work item of a request by id until it is accepted: the Intake record carries it.
	const read = async (project: VisibleProject, workItemId: string) => {
		try {
			return await readById(project, workItemId);
		} catch (error) {
			if (!(error instanceof PlaneApiError) || error.status !== 404) throw error;
			if (!usesIntake(runtime.tenant)) throw error;
			const found = await plane.getIntakeItem(project.projectId, workItemId);
			if (found === null) throw error;
			return sight().item(found.item);
		}
	};
	const runtime: Runtime = {
		tenant,
		plane: seenPlane(plane),
		users: userMap(tenant.users),
		project: (projectId) => sight().project(projectId),
		offered: () =>
			projects.last()?.filter((p) => !p.archived && sight().project(p.id) !== null) ?? null,
		async item(project, workItemId) {
			if (sight().labelled(project)) return read(project, workItemId);
			return sight().item({ id: workItemId, projectId: project.projectId, labels: null });
		},
		read,
		readById,
		async request(project, workItemId) {
			const found = await plane.getIntakeItem(project.projectId, workItemId);
			if (found !== null) {
				const item = sight().item(found.item);
				return item === null ? null : { ...found, item };
			}
			// No record shown, yet the item reads: it was accepted (after its snooze had run out, for one).
			try {
				const item = sight().item(await plane.getWorkItem(project.projectId, workItemId));
				return item === null ? null : { status: 'accepted', duplicateOf: null, item };
			} catch (error) {
				// A deleted work item is refused by id with 403, not 404.
				if (error instanceof PlaneApiError && (error.status === 404 || error.status === 403))
					return null;
				throw error;
			}
		},
		async readByKey(key) {
			const found = await plane.getWorkItemByKey(key);
			return found === null ? null : sight().item(found);
		},
		async locate(workItemId) {
			for (const project of await projects.get()) {
				try {
					await plane.getWorkItem(project.id, workItemId);
				} catch (error) {
					// The projects are those Plane listed to the bot, up to ten minutes ago (`CACHE_TTL_MS`), so a refusal is
					// taken to speak of the item: Plane answers 403 for one the project never had or one transferred out of it,
					// 404 for the latter when the project had read it shortly before.
					if (error instanceof PlaneApiError && (error.status === 404 || error.status === 403))
						continue;
					throw error;
				}
				return project.id;
			}
			return null;
		},
		lists: async (project) => (await listedProject(project.projectId)) !== undefined,
		async keyOf(item, sequenceId) {
			const project = await listedProject(item.projectId);
			return project === undefined ? null : workItemKey(project.identifier, sequenceId);
		},
		async state(item, stateId) {
			const listed = (list: StateSummary[]) => list.find((s) => s.id === stateId);
			const cache = states(item.projectId);
			return listed(await cache.get((list) => listed(list) !== undefined)) ?? null;
		},
		async members(ids) {
			if (ids.length === 0) return new Map();
			const list = await members.get((all) => ids.every((id) => all.some((m) => m.id === id)));
			return new Map(list.filter((m) => ids.includes(m.id)).map((m) => [m.id, m]));
		},
		async warm() {
			await Promise.all([plane.botUserId(), projects.reload()]);
		},
	};
	return runtime;
}
