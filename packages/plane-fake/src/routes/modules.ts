// Modules, and the relations of a work item.
import { listed } from './items.ts';
import { itemOf, ok, page, PAGE_QUERY, Refused, type Route } from './route.ts';

export const moduleRoutes: Route[] = [
	{
		method: 'GET',
		path: '/projects/:project/modules/',
		query: PAGE_QUERY,
		handle: ({ server, query, params }) =>
			page(
				query,
				[...server.modules.values()]
					.filter((m) => m.project === params.project)
					.map(({ id, project, name }) => ({ id, project, name })),
			),
	},
	{
		method: 'GET',
		path: '/projects/:project/modules/:module/module-issues/',
		query: PAGE_QUERY,
		handle: ({ server, query, params }) => {
			const module = server.modules.get(params.module);
			if (module === undefined || module.project !== params.project) throw new Refused(404);
			// Not recorded: oldest first (Community source, api/views/module.py:667).
			return page(
				query,
				listed(server, module.project).filter((item) => module.items.includes(item.id)),
			);
		},
	},
	{
		method: 'GET',
		path: '/projects/:project/work-items/:item/relations/',
		handle: (context) => {
			const { id } = itemOf(context);
			const { relations } = context.server;
			const blocks = relations.filter((r) => r.type === 'blocks');
			const relates = relations.filter((r) => r.type === 'relates');
			// Constant keys, seen from the item asked.
			return ok({
				blocking: blocks.filter((r) => r.from === id).map((r) => r.to),
				blocked_by: blocks.filter((r) => r.to === id).map((r) => r.from),
				relates_to: relates
					.filter((r) => r.from === id || r.to === id)
					.map((r) => (r.from === id ? r.to : r.from)),
				duplicate: [],
				start_after: [],
				start_before: [],
				finish_after: [],
				finish_before: [],
			});
		},
	},
];
