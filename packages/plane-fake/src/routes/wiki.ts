// The wiki of a workspace: collections of pages. «plane-sdk» in the `Not recorded:` comments is the Python SDK of Plane,
// its `api/collections/` and `models/`.
import type { CollectionRow, PageRow } from '../rows.ts';
import { type Context, created, ok, page, PAGE_QUERY, Refused, type Route, text } from './route.ts';

/** Not recorded: an unknown collection is 404, as the plan of the weekly report expects. */
function collectionOf({ server, params }: Context): CollectionRow {
	const found = server.collections.get(params.collection);
	if (found === undefined) throw new Refused(404);
	return found;
}

/** A page without the fields an answer of Plane does not have. */
const without = (row: PageRow, names: readonly string[]) =>
	Object.fromEntries(Object.entries(row).filter(([name]) => !names.includes(name)));

export const wikiRoutes: Route[] = [
	{
		method: 'GET',
		path: '/collections/:collection/',
		// Not recorded: `access` is 0 for a public collection and 1 for a private one, and the owner stands in `owned_by_id`
		// (seen on a live Plane 2026-12-27).
		handle: (context) => {
			const row = collectionOf(context);
			return ok({ id: row.id, name: row.name, access: row.access, owned_by_id: row.owned_by_id });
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
		// Not recorded: a row is a place in the collection with the page inside, which shows no `external_id` and no body
		// (seen on a live Plane 2026-12-27). Nor that an archived page is listed, and in what order.
		handle: (context) => {
			const { id } = collectionOf(context);
			const rows = [...context.server.pages.values()]
				.filter((row) => row.collection_id === id)
				.map((row) => ({
					page_collection_id: `place-${row.id}`,
					collection_id: id,
					parent_id: null,
					page: without(row, ['description_html', 'external_source', 'external_id']),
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
			const made = server.addPage({
				name: text(body.name) ?? '',
				description_html: text(body.description_html) ?? '<p></p>',
				collection_id: collection,
				is_locked: body.is_locked === true,
				external_source: source,
				external_id: externalId,
			});
			// The answer does not name the collection: seen on a live Plane 2026-12-27.
			return created(without(made, ['collection_id']));
		},
	},
];
