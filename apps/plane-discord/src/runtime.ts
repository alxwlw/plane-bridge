import { PlaneApiError, planeHttp } from '@alxwlw/plane-app/http';
import { cached, cachedBy } from '@alxwlw/plane-kit/cache';

import type { Tenant } from './config.ts';
import { botTokenAuth, type Fetch } from './plane/auth.ts';
import {
	type MemberSummary,
	type PlaneApi,
	PlaneClient,
	type ProjectSummary,
	type StateSummary,
} from './plane/client.ts';
import { type UserMap, userMap, workItemKey } from './text.ts';

export const CACHE_TTL_MS = 10 * 60_000;

/** A lookup that misses its cache asks Plane again (`plane-kit/cache`): the callers never refresh anything. */
export type TenantRuntime = {
	tenant: Tenant;
	plane: PlaneApi;
	users: UserMap;
	/** Projects to choose from: not archived. null while cold. Synchronous: a Discord modal has 3 s. */
	offered(): ProjectSummary[] | null;
	/** The project that holds an item known only by its id; null when no listed project has it. */
	locate(workItemId: string): Promise<string | null>;
	/** Whether Plane lists the project. */
	lists(projectId: string): Promise<boolean>;
	/** null: Plane does not list the project. */
	keyOf(projectId: string, sequenceId: number): Promise<string | null>;
	/** null: the project has no such state. */
	state(projectId: string, stateId: string): Promise<StateSummary | null>;
	/** By id; an id that is not a member is left out. No ids, no request. */
	members(ids: readonly string[]): Promise<ReadonlyMap<string, MemberSummary>>;
};

export type Runtime = TenantRuntime & {
	/** Loads projects and the bot user in the background-friendly way: one promise, rejects on the first failure. */
	warm: () => Promise<void>;
};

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
			planeHttp({
				planeUrl: options.planeUrl,
				workspace: tenant.workspace,
				fetch: options.fetch,
				auth: botTokenAuth({
					planeUrl: options.planeUrl,
					clientId: tenant.auth.clientId,
					clientSecret: tenant.auth.clientSecret,
					appInstallationId: tenant.auth.appInstallationId,
					fetch: options.fetch,
					now,
				}),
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
	return {
		tenant,
		plane,
		users: userMap(tenant.users),
		offered: () => projects.last()?.filter((p) => !p.archived) ?? null,
		async locate(workItemId) {
			for (const project of await projects.get()) {
				try {
					await plane.getWorkItem(project.id, workItemId);
				} catch (error) {
					if (error instanceof PlaneApiError && error.status === 404) continue;
					throw error;
				}
				return project.id;
			}
			return null;
		},
		lists: async (projectId) => (await listedProject(projectId)) !== undefined,
		async keyOf(projectId, sequenceId) {
			const project = await listedProject(projectId);
			return project === undefined ? null : workItemKey(project.identifier, sequenceId);
		},
		async state(projectId, stateId) {
			const listed = (list: StateSummary[]) => list.find((s) => s.id === stateId);
			return listed(await states(projectId).get((list) => listed(list) !== undefined)) ?? null;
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
}
