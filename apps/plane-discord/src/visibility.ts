// What a server may see. Every other module asks here instead of reading the lists of the tenant.
import type { Tenant } from './config.ts';
import type { TenantRuntime } from './runtime.ts';

/** True for a project the tenant hides, or one outside its `projects` when it lists them. */
export const isHidden = (tenant: Tenant, projectId: string): boolean =>
	tenant.hiddenProjects.includes(projectId) ||
	(tenant.projects !== null && !tenant.projects.includes(projectId));

/** By an item already read. Unknown labels hide the item in a project that has hidden labels. */
export const isItemHidden = (
	tenant: Tenant,
	item: { projectId: string; labels: readonly string[] | null },
): boolean =>
	tenant.hiddenLabels.some(
		(hidden) =>
			hidden.projectId === item.projectId &&
			(item.labels === null || item.labels.includes(hidden.labelId)),
	);

/** Reads the item only when a hidden label can be on it: its project is named in `hiddenLabels`. */
export async function isItemHiddenById(
	rt: TenantRuntime,
	projectId: string,
	workItemId: string,
): Promise<boolean> {
	if (!rt.tenant.hiddenLabels.some((hidden) => hidden.projectId === projectId)) return false;
	return isItemHidden(rt.tenant, await rt.plane.getWorkItem(projectId, workItemId));
}

/** The one tenant that answers an agent mention: the first whose projects hold it, else the first of the workspace. */
export function mentionOwner(
	tenants: Iterable<Tenant>,
	workspaceId: string,
	projectId: string,
): string | null {
	const inWorkspace = [...tenants].filter((t) => t.workspaceId === workspaceId);
	return (inWorkspace.find((t) => !isHidden(t, projectId)) ?? inWorkspace[0])?.id ?? null;
}
