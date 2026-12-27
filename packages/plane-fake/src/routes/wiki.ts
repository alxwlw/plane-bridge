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
		// Not recorded: a bare array of memberships, each with an id of its own and the member (probe of 2026-12-27 and
		// plane-sdk).
		handle: (context) => {
			const { id, members } = collectionOf(context);
			return ok(members.map((member) => ({ id: `${id}-${member}`, member })));
		},
	},
	{
		method: 'GET',
		path: '/pages/',
		query: PAGE_QUERY,
		// Not recorded: every page the bot sees, the archived too, as flat rows without `external_id` (probe of
		// 2026-12-27). In what order Plane lists them is not known.
		handle: ({ server, query }) =>
			page(
				query,
				[...server.pages.values()].map((row) => ({
					id: row.id,
					name: row.name,
					collection_id: row.collection_id,
					archived_at: row.archived_at,
				})),
			),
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
		// Not recorded: all of this route. A repeated `external_id` makes a second page: Plane does not guard against one
		// (probe of 2026-12-27). An unknown collection is 404.
		handle: ({ server, body }) => {
			const collection = text(body.collection_id) ?? '';
			if (!server.collections.has(collection)) throw new Refused(404);
			const made = server.addPage({
				name: text(body.name) ?? '',
				description_html: text(body.description_html) ?? '<p></p>',
				collection_id: collection,
				is_locked: body.is_locked === true,
				external_source: text(body.external_source),
				external_id: text(body.external_id),
			});
			// The answer does not name the collection: seen on a live Plane 2026-12-27.
			return created(without(made, ['collection_id']));
		},
	},
];
