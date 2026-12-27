// The wiki of a workspace: collections of pages. «plane-sdk» in the `Not recorded:` comments is the Python SDK of Plane,
// its `api/collections/` and `models/`.
import type { CollectionRow } from '../rows.ts';
import { type Context, created, ok, page, PAGE_QUERY, Refused, type Route, text } from './route.ts';

/** Not recorded: an unknown collection is 404, as the plan of the weekly report expects. */
function collectionOf({ server, params }: Context): CollectionRow {
	const found = server.collections.get(params.collection);
	if (found === undefined) throw new Refused(404);
	return found;
}

export const wikiRoutes: Route[] = [
	{
		method: 'GET',
		path: '/collections/:collection/',
		// Not recorded: `access` is 0 for a public collection (seen on a live Plane) and 1 for a private one (plane-sdk).
		handle: (context) => {
			const { id, name, access } = collectionOf(context);
			return ok({ id, name, access });
		},
	},
	{
		method: 'GET',
		path: '/collections/:collection/members/',
		query: PAGE_QUERY,
		// Not recorded: a bare array of memberships, each with an id of its own; 2 is the right to edit (plane-sdk).
		handle: (context) => {
			const { id, members } = collectionOf(context);
			return ok(
				members.map((member) => ({ id: `${id}-${member}`, collection: id, member, access: 2 })),
			);
		},
	},
	{
		method: 'GET',
		path: '/collections/:collection/pages/',
		query: PAGE_QUERY,
		// Not recorded: a row is a place in the collection with the page inside (plane-sdk). Nor that an archived page is
		// listed, and in what order.
		handle: (context) => {
			const { id } = collectionOf(context);
			const rows = [...context.server.pages.values()]
				.filter((row) => row.collection_id === id)
				.map((row) => ({
					page_collection_id: `place-${row.id}`,
					collection_id: id,
					parent_id: null,
					page: row,
				}));
			return page(context.query, rows);
		},
	},
	{
		method: 'POST',
		path: '/pages/',
		fields: [
			'name',
			'description_html',
			'collection_id',
			'is_locked',
			'external_source',
			'external_id',
		],
		// Not recorded: all of this route. The 409 for a taken `external_id` and that an archived page does not hold it are
		// what the plan of the weekly report expects; an unknown collection is 404.
		handle: ({ server, body }) => {
			const collection = text(body.collection_id) ?? '';
			if (!server.collections.has(collection)) throw new Refused(404);
			const source = text(body.external_source);
			const externalId = text(body.external_id);
			const taken = [...server.pages.values()].find(
				(row) =>
					externalId !== null &&
					row.external_id === externalId &&
					row.external_source === source &&
					row.archived_at === null,
			);
			if (taken !== undefined) throw new Refused(409, { id: taken.id });
			return created(
				server.addPage({
					name: text(body.name) ?? '',
					description_html: text(body.description_html) ?? '<p></p>',
					collection_id: collection,
					is_locked: body.is_locked === true,
					external_source: source,
					external_id: externalId,
				}),
			);
		},
	},
];
