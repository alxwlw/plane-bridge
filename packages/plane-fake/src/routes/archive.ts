// Archive semantics: rows 14 of apps/plane-hooks/scripts/probe-plane.ts.
import { itemOf, ok, page, PAGE_QUERY, Refused, type Route } from './route.ts';

export const CLOSED: ReadonlySet<string | undefined> = new Set(['completed', 'cancelled']);

export const archiveRoutes: Route[] = [
	{
		method: 'POST',
		path: '/projects/:project/work-items/:item/archive/',
		handle: (context) => {
			const item = itemOf(context);
			// A number and a text instead of `error`: recorded in 'a closed work item is archived and brought back'.
			if (!CLOSED.has(context.server.states.get(item.state)?.group))
				throw new Refused(400, {}, { error_code: 0, error_message: 'refused' });
			// Not recorded: archiving an archived item answers 200. No source: neither the probe nor the Community
			// source, which has no archive route in api/urls/work_item.py, says what Plane does.
			item.archived_at = context.server.itemTime();
			// A change of the work item, and so is its return: recorded in 'a work item is found by external id' and 'a closed
			// work item is archived and brought back'.
			item.updated_at = context.server.itemTime();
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
			item.updated_at = context.server.itemTime();
			return { status: 204 };
		},
	},
	{
		method: 'GET',
		path: '/projects/:project/archived-work-items/',
		query: PAGE_QUERY,
		// Not recorded: the list is oldest first. No source: api/urls/work_item.py of the Community source has no such
		// route; the list of its web app is newest first unless asked otherwise (app/views/issue/archive.py:111), and
		// whether Plane orders this one the same way is not known.
		handle: ({ server, query, params }) =>
			page(
				query,
				[...server.items.values()].filter(
					(item) => item.project === params.project && item.archived_at !== null,
				),
			),
	},
];
