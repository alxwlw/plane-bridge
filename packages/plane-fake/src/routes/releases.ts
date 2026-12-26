// Workspace releases. Not recorded: no edition the recording runs on answers them; from apps/plane-hooks.
import type { ReleaseRow } from '../rows.ts';
import type { PlaneServer } from '../server.ts';
import { created, ok, page, PAGE_QUERY, Refused, type Route, text } from './route.ts';

function releaseOf(server: PlaneServer, id: string | undefined): ReleaseRow {
	const release = server.releases.get(id ?? '');
	if (release === undefined) throw new Refused(404);
	return release;
}

export const releaseRoutes: Route[] = [
	{
		method: 'GET',
		path: '/releases/',
		query: PAGE_QUERY,
		handle: ({ server, query }) =>
			page(
				query,
				[...server.releases.values()].map(
					({ changelog: _changelog, work_items: _items, ...row }) => row,
				),
			),
	},
	{
		method: 'POST',
		path: '/releases/',
		fields: ['name', 'status', 'release_date', 'external_source', 'external_id'],
		// Not recorded: the answer to a repeated external_id is unknown, so a release is always made.
		handle: ({ server, body }) => {
			const release: ReleaseRow = {
				id: server.nextId('r'),
				name: text(body.name) ?? '',
				status: text(body.status) ?? '',
				release_date: text(body.release_date) ?? '',
				external_source: text(body.external_source) ?? '',
				external_id: text(body.external_id) ?? '',
				changelog: '',
				work_items: [],
			};
			server.releases.set(release.id, release);
			return created(release);
		},
	},
	{
		method: 'PATCH',
		path: '/releases/:release/changelog/',
		fields: ['description_html'],
		handle: ({ server, params, body }) => {
			releaseOf(server, params.release).changelog = text(body.description_html) ?? '';
			return ok({});
		},
	},
	{
		method: 'POST',
		path: '/releases/:release/work-items/',
		fields: ['work_item_ids'],
		handle: ({ server, params, body }) => {
			const release = releaseOf(server, params.release);
			const ids = Array.isArray(body.work_item_ids) ? (body.work_item_ids as string[]) : [];
			release.work_items = [...new Set([...release.work_items, ...ids])];
			return created({});
		},
	},
];
