import { PlaneServer, type Spied, spy } from '@alxwlw/plane-fake';

import { type MemberSummary, PlaneClient, type ProjectSummary } from '../src/plane/client.ts';

/** The app's own client over a Plane in memory. Seed and read `server`; `calls` and `failNext` go by the client's method names. */
export class FakePlane extends PlaneClient {
	readonly calls: string[];
	readonly failNext: Spied<PlaneClient>['failNext'];

	constructor(readonly server: PlaneServer = new PlaneServer()) {
		super(server.http(), 'inst-1');
		const spied = spy<PlaneClient>(this);
		this.calls = spied.calls;
		this.failNext = spied.failNext;
	}
}

/** Adds projects as the application reads them back. */
export function addProjects({ server }: FakePlane, projects: readonly ProjectSummary[]): void {
	for (const { id, identifier, name, archived } of projects)
		server.addProject({
			id,
			identifier,
			name,
			archived_at: archived ? '2026-10-07T00:00:00Z' : null,
		});
}

/** The members of the Plane, in place of the ones it had. */
export function setMembers({ server }: FakePlane, ...members: MemberSummary[]): void {
	server.members.clear();
	for (const { id, displayName, avatarUrl } of members)
		server.addMember({ id, display_name: displayName, avatar_url: avatarUrl });
}

/**
 * Plane lists one member without a name. The client refuses an empty `display_name` of a row, so the answer of
 * `listMembers` is given here.
 */
export function listNameless(plane: FakePlane, id: string): void {
	plane.listMembers = () => Promise.resolve([{ id, displayName: '', avatarUrl: null }]);
}

/** Archives a work item: reads by id and by key answer 404. */
export function archive({ server }: FakePlane, workItemId: string): void {
	const item = server.items.get(workItemId);
	if (item === undefined) throw new Error(`archive: no work item ${workItemId}`);
	item.archived_at = '2026-10-07T00:00:00Z';
}

/** Plane stops listing these projects; they stay on the server, so their routes answer as before. */
export function unlist(plane: FakePlane, ...ids: string[]): void {
	const list = plane.listProjects.bind(plane);
	plane.listProjects = async () => (await list()).filter((project) => !ids.includes(project.id));
}
