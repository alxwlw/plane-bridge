import { created, ok, page, PAGE_QUERY, type Route, text } from './route.ts';

export const directoryRoutes: Route[] = [
	{
		method: 'GET',
		path: '/projects/',
		query: PAGE_QUERY,
		handle: ({ server, query }) => page(query, [...server.projects.values()]),
	},
	{
		// Not recorded: a page like every other list (plan of DX-264, phase 14).
		method: 'GET',
		path: '/members/',
		query: PAGE_QUERY,
		handle: ({ server, query }) => page(query, [...server.members.values()]),
	},
	{
		method: 'GET',
		path: '/projects/:project/states/',
		query: PAGE_QUERY,
		handle: ({ server, query, params }) =>
			page(
				query,
				[...server.states.values()].filter((s) => s.project === params.project),
			),
	},
	{
		method: 'GET',
		path: '/projects/:project/labels/',
		query: PAGE_QUERY,
		handle: ({ server, query, params }) =>
			page(
				query,
				[...server.labels.values()].filter((l) => l.project === params.project),
			),
	},
	{
		method: 'POST',
		path: '/projects/:project/labels/',
		// The colour is taken and not kept: no answer of the fake carries it.
		fields: ['name', 'color'],
		handle: ({ server, params, body }) => {
			const label = server.addLabel({ project: params.project ?? '', name: text(body.name) ?? '' });
			return created(label);
		},
	},
	{
		// Not recorded: the answer needs a bot token; shape from packages/plane-app/src/bot.ts.
		method: 'GET',
		path: '/auth/o/app-installation/',
		base: 'origin',
		query: ['id'],
		handle: ({ server, query }) => ok({ id: query.get('id'), app_bot: server.botId }),
	},
];
