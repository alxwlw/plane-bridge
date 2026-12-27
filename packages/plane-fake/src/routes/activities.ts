// The history of a work item. Comments are not in it.
import { itemOf, page, PAGE_QUERY, type Route } from './route.ts';

export const activityRoutes: Route[] = [
	{
		method: 'GET',
		path: '/projects/:project/work-items/:item/activities/',
		query: PAGE_QUERY,
		// Not recorded: oldest first, a page as every other list, and these fields (the activity model of plane-sdk, the
		// Python SDK of Plane).
		handle: (context) => {
			const { id } = itemOf(context);
			const rows = [...context.server.history.values()].filter((row) => row.issue === id);
			return page(
				context.query,
				rows.toSorted((a, b) => a.created_at.localeCompare(b.created_at)),
			);
		},
	},
];
