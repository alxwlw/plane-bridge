// What a server may see, and the passes that say so. Only the runtime issues them (`sightOf`): a handler cannot ask
// Plane about a project or a work item without one, so a forgotten check does not compile.
import type { Tenant } from './config.ts';

declare const seenProject: unique symbol;
declare const seenItem: unique symbol;

/** A project the tenant may see. Only the runtime makes one: code without it cannot ask Plane about the project. */
export type VisibleProject = { readonly projectId: string; readonly [seenProject]: true };
/**
 * A work item the tenant may see; its project is visible too, so it serves wherever a project does. It says the item
 * was visible when checked: it lives inside one handler, is not stored and not queued.
 */
export type VisibleItem = VisibleProject & { readonly id: string; readonly [seenItem]: true };

type Labelled = { id: string; projectId: string; labels: readonly string[] | null };

export type Sight = {
	project(projectId: string): VisibleProject | null;
	/** By an item already read. Unknown labels hide it in a project that has hidden labels. */
	item<T extends Labelled>(item: T): (T & VisibleItem) | null;
	/** Whether an item of the project can carry a hidden label: only then is it read before it is let through. */
	labelled(project: VisibleProject): boolean;
};

/** The rule of one tenant. For the runtime alone: everybody else gets passes from it. */
export const sightOf = (tenant: Tenant): Sight => {
	// A project the tenant hides, or one outside its `projects` when it lists them.
	const sees = (projectId: string): boolean =>
		!tenant.hiddenProjects.includes(projectId) &&
		(tenant.projects === null || tenant.projects.includes(projectId));
	return {
		project: (projectId) => (sees(projectId) ? ({ projectId } as VisibleProject) : null),
		item: <T extends Labelled>(item: T) => {
			const hidden =
				!sees(item.projectId) ||
				tenant.hiddenLabels.some(
					(label) =>
						label.projectId === item.projectId &&
						(item.labels === null || item.labels.includes(label.labelId)),
				);
			return hidden ? null : (item as T & VisibleItem);
		},
		labelled: (project) =>
			tenant.hiddenLabels.some((label) => label.projectId === project.projectId),
	};
};

/** The one tenant that answers an agent mention: the first whose projects hold it, else the first of the workspace. */
export function mentionOwner(
	tenants: Iterable<Tenant>,
	workspaceId: string,
	projectId: string,
): string | null {
	const inWorkspace = [...tenants].filter((t) => t.workspaceId === workspaceId);
	const sees = (t: Tenant) => sightOf(t).project(projectId) !== null;
	return (inWorkspace.find(sees) ?? inWorkspace[0])?.id ?? null;
}
