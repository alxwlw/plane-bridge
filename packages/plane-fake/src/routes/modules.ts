// Modules, and the relations of a work item.
import { listed } from './items.ts';
import { itemOf, ok, page, PAGE_QUERY, type Route } from './route.ts';

export const moduleRoutes: Route[] = [
	{
		method: 'GET',
		// Newest first: recorded in 'modules are listed with their work items'.
		path: '/projects/:project/modules/',
		query: PAGE_QUERY,
		handle: ({ server, query, params }) =>
			page(
				query,
				[...server.modules.values()]
					.filter((m) => m.project === params.project)
					.toReversed()
					.map(({ id, project, name }) => ({ id, project, name })),
			),
	},
	{
		method: 'GET',
		path: '/projects/:project/modules/:module/module-issues/',
		query: PAGE_QUERY,
		handle: ({ server, query, params }) => {
			// Not recorded: a module nobody has, or one of another project, is an empty page, not a refusal (Community source,
			// api/views/module.py:661-725: the list is filtered by the ids, the module is never looked up).
			const module = server.modules.get(params.module);
			const items = module?.project === params.project ? module.items : [];
			// Oldest first: recorded in 'the modules of a work item are found', where the module got the younger one first.
			return page(
				query,
				listed(server, params.project).filter((item) => items.includes(item.id)),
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
