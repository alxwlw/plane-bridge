// Archive semantics: rows 14 of apps/plane-hooks/scripts/probe-plane.ts.
import { itemOf, ok, page, PAGE_QUERY, Refused, type Route } from './route.ts';

const CLOSED = new Set<string | undefined>(['completed', 'cancelled']);

export const archiveRoutes: Route[] = [
	{
		method: 'POST',
		path: '/projects/:project/work-items/:item/archive/',
		handle: (context) => {
			const item = itemOf(context);
			if (!CLOSED.has(context.server.states.get(item.state)?.group)) throw new Refused(400);
			item.archived_at = context.server.itemTime();
			return ok({ archived_at: item.archived_at });
		},
	},
	{
		method: 'DELETE',
		path: '/projects/:project/work-items/:item/unarchive/',
		handle: (context) => {
			const item = itemOf(context);
			if (item.archived_at === null) throw new Refused(404);
			item.archived_at = null;
			return { status: 204 };
		},
	},
	{
		method: 'GET',
		path: '/projects/:project/archived-work-items/',
		query: PAGE_QUERY,
		handle: ({ server, query, params }) =>
			page(
				query,
				[...server.items.values()].filter(
					(item) => item.project === params.project && item.archived_at !== null,
				),
			),
	},
];
