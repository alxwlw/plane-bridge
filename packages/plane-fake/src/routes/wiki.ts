// The wiki of a workspace: collections of pages.
import type { CollectionRow, PageRow } from '../rows.ts';
import { type Context, created, ok, page, PAGE_QUERY, Refused, type Route, text } from './route.ts';

/**
 * An unknown collection is 403: recorded in 'report: a private collection says so'. A bot outside a private collection is
 * told 404 (probe of 2026-12-27), which the fake, with one caller, does not answer.
 * Not recorded: the same for its members, taken from that read.
 */
function collectionOf({ server, params }: Context): CollectionRow {
	const found = server.collections.get(params.collection);
	if (found === undefined) throw new Refused(403);
	return found;
}

/** A page without the fields an answer of Plane does not have. */
const without = (row: PageRow, names: readonly string[]) =>
	Object.fromEntries(Object.entries(row).filter(([name]) => !names.includes(name)));

export const wikiRoutes: Route[] = [
	{
		method: 'GET',
		path: '/collections/:collection/',
		// `access` is 0 for a public collection and 1 for a private one, and the owner stands in `owned_by_id`: recorded in
		// 'report: a private collection says so'.
		handle: (context) => {
			const row = collectionOf(context);
			return ok({ id: row.id, name: row.name, access: row.access, owned_by_id: row.owned_by_id });
		},
	},
	{
		method: 'GET',
		path: '/collections/:collection/members/',
		query: PAGE_QUERY,
		// A bare array of memberships, each with an id of its own and the member: recorded in 'report: a private collection
		// says so'.
		handle: (context) => {
			const { id, members } = collectionOf(context);
			return ok(members.map((member) => ({ id: `${id}-${member}`, member })));
		},
	},
	{
		method: 'GET',
		path: '/pages/',
		query: PAGE_QUERY,
		// Every page, the archived too, as flat rows without `external_id`: recorded in 'report: a page of the week is
		// found'. The three rows of that tape are newest first; Plane promises no order. That a bot does not see a page of a private collection it is not in is not held here (probe of
		// 2026-12-27).
		handle: ({ server, query }) =>
			page(
				query,
				[...server.pages.values()].toReversed().map((row) => ({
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
		// 201, locked, with `external_id` in the answer: recorded in 'report: a page of the week is found'.
		// Not recorded: a repeated `external_id` makes a second page, for Plane does not guard against one (probe of
		// 2026-12-27). Nor an unknown collection: 403 is taken from the read of one.
		handle: ({ server, body }) => {
			// A body without the id finds none.
			const collection = server.collections.get(text(body.collection_id) as string);
			if (collection === undefined) throw new Refused(403);
			const made = server.addPage({
				name: text(body.name) ?? '',
				description_html: text(body.description_html) ?? '<p></p>',
				collection_id: collection.id,
				is_locked: body.is_locked === true,
				external_source: text(body.external_source),
				external_id: text(body.external_id),
			});
			// The answer does not name the collection: recorded in 'report: a page of the week is found'.
			return created(without(made, ['collection_id']));
		},
	},
];
