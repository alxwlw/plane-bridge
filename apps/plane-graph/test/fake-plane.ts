import { PlaneServer, type Spied, spy } from '@alxwlw/plane-fake';

import type { CopyView } from '../src/contract.ts';
import { PlaneClient } from '../src/plane/client.ts';

/** The app's own client over a Plane in memory. Seed and read `server`; `calls` and `failNext` go by the client's method names. */
export class FakePlane extends PlaneClient {
	readonly calls: string[];
	readonly failNext: Spied<PlaneClient>['failNext'];

	constructor(readonly server: PlaneServer = new PlaneServer()) {
		super(server.http());
		const spied = spy<PlaneClient>(this);
		this.calls = spied.calls;
		this.failNext = spied.failNext;
	}
}

/** Puts the content of a copy into the Plane behind `plane`. A `parent` edge is the item's own field, not a relation. */
export function seed({ server }: FakePlane, view: CopyView): void {
	for (const project of view.projects) server.addProject(project);
	// Plane names every state; the copy's type allows none, and the client refuses an empty one.
	for (const { projectId, name, ...state } of view.states)
		server.addState({ ...state, name: name ?? state.group, project: projectId });
	for (const { projectId, ...label } of view.labels)
		server.addLabel({ ...label, project: projectId });
	for (const { projectId, itemIds, ...module } of view.modules)
		server.addModule({ ...module, project: projectId, items: [...itemIds] });
	for (const item of view.items)
		server.addItem({
			id: item.id,
			project: item.projectId,
			sequence_id: item.sequenceId,
			name: item.name,
			description_stripped: item.description,
			state: item.stateId,
			parent: item.parentId,
			labels: [...item.labelIds],
			start_date: item.startDate,
			created_at: item.createdAt,
			updated_at: item.updatedAt,
		});
	for (const { from, to, type } of view.edges)
		if (type !== 'parent') server.relations.push({ from, to, type });
}
