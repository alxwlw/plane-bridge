import { created, ok, page, PAGE_QUERY, person, Refused, type Route } from './route.ts';

export const directoryRoutes: Route[] = [
	{
		method: 'GET',
		path: '/projects/',
		query: PAGE_QUERY,
		// `intake_view` is shown when it is on: a row without it is a project without Intake.
		handle: ({ server, query }) =>
			page(
				query,
				[...server.projects.values()].map(({ intake_view: on, ...row }) =>
					on ? { ...row, intake_view: on } : row,
				),
			),
	},
	{
		// No page like every other list but a bare array of all of them: recorded in 'members are listed'.
		method: 'GET',
		path: '/members/',
		query: PAGE_QUERY,
		handle: ({ server }) => ok([...server.members.values()].map(person)),
	},
	{
		method: 'GET',
		// By `sequence`: recorded in 'a new project has a state of every group'.
		path: '/projects/:project/states/',
		query: PAGE_QUERY,
		handle: ({ server, query, params }) =>
			page(
				query,
				[...server.states.values()]
					.filter((s) => s.project === params.project)
					.toSorted((a, b) => a.sequence - b.sequence),
			),
	},
	{
		method: 'GET',
		// Newest first: recorded in 'labels are listed'.
		path: '/projects/:project/labels/',
		query: PAGE_QUERY,
		handle: ({ server, query, params }) =>
			page(
				query,
				[...server.labels.values()].filter((l) => l.project === params.project).toReversed(),
			),
	},
	{
		method: 'POST',
		path: '/projects/:project/labels/',
		// The colour is taken and not kept: no answer of the fake carries it.
		fields: ['name', 'color'],
		handle: ({ server, params, body }) => {
			const name = body.name as string;
			// A name is unique in its project: recorded in 'a label is made once'.
			const same = [...server.labels.values()].find(
				(l) => l.project === params.project && l.name === name,
			);
			if (same !== undefined)
				throw new Refused(409, {
					error: 'Label with the same name already exists in the project',
					id: same.id,
					name,
				});
			const label = server.addLabel({ project: params.project, name });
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
