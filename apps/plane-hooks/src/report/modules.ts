// What is out of order in the modules of the projects at the time of the build. No network and no clock.
import type { ReportItem, ReportModule, ReportProject, ReportState } from './client.ts';
import { type ItemRef, keyNumber, names } from './digest.ts';

/** A module and the ids of its work items as Plane lists them. */
export type FiledModule = ReportModule & { items: readonly string[] };
export type ModuleRef = { project: { id: string; identifier: string }; id: string; name: string };
export type ModuleOrder = {
	unfiledAfterDays: number;
	/** Open, in no module, created more than `unfiledAfterDays` days before `now`; `days`: whole days since. */
	unfiled: Array<ItemRef & { days: number }>;
	/**
	 * Not closed, with no open work item, and either with a work item or `in-progress`. One with an id that is not among
	 * `items` is left out.
	 */
	idle: ModuleRef[];
	/** Closed, with open work items. */
	leftovers: Array<ModuleRef & { open: ItemRef[] }>;
};

const DAY = 86_400_000;
const OPEN_GROUPS: ReadonlySet<string> = new Set(['backlog', 'unstarted', 'started']);
/** Every other status is an open module, one we do not know too. */
const CLOSED_STATUSES: ReadonlySet<string> = new Set(['completed', 'cancelled']);

const refOf = ({ key, name }: ReportItem): ItemRef => ({ key, name });

export function moduleOrderOf(
	data: {
		projects: readonly ReportProject[];
		states: ReadonlyMap<string, ReportState>;
		items: readonly ReportItem[];
		/** By project; a project that is not here has modules off and is left out. */
		modules: ReadonlyMap<string, readonly FiledModule[]>;
	},
	opts: { now: number; unfiledAfterDays: number },
): ModuleOrder {
	const byId = new Map(data.items.map((item) => [item.id, item]));
	const isOpen = (item: ReportItem) => OPEN_GROUPS.has(data.states.get(item.stateId)?.group ?? '');
	const order: ModuleOrder = {
		unfiledAfterDays: opts.unfiledAfterDays,
		unfiled: [],
		idle: [],
		leftovers: [],
	};
	for (const project of data.projects.toSorted((a, b) =>
		names.compare(a.identifier, b.identifier),
	)) {
		const modules = data.modules.get(project.id);
		if (!modules) continue;
		const filed = new Set(modules.flatMap((module) => module.items));
		const unfiled = data.items
			.filter((item) => item.projectId === project.id && isOpen(item) && !filed.has(item.id))
			.map((item) => ({ item, age: opts.now - Date.parse(item.createdAt) }))
			.filter(({ age }) => age > opts.unfiledAfterDays * DAY)
			.toSorted((a, b) => b.age - a.age || keyNumber(a.item) - keyNumber(b.item));
		for (const { item, age } of unfiled) {
			order.unfiled.push({ ...refOf(item), days: Math.floor(age / DAY) });
		}

		for (const module of modules.toSorted((a, b) => names.compare(a.name, b.name))) {
			const ref: ModuleRef = {
				project: { id: project.id, identifier: project.identifier },
				id: module.id,
				name: module.name,
			};
			// undefined: an item that came into the module after the items were read. It may be open.
			const items = module.items.map((id) => byId.get(id));
			const open = items.filter((item) => item !== undefined).filter(isOpen);
			if (CLOSED_STATUSES.has(module.status)) {
				if (open.length === 0) continue;
				const sorted = open.toSorted((a, b) => keyNumber(a) - keyNumber(b));
				order.leftovers.push({ ...ref, open: sorted.map(refOf) });
			} else if (
				open.length === 0 &&
				!items.includes(undefined) &&
				(items.length > 0 || module.status === 'in-progress')
			) {
				order.idle.push(ref);
			}
		}
	}
	return order;
}
