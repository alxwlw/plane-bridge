import { created, ok, page, PAGE_QUERY, person, Refused, type Route } from './route.ts';

export const directoryRoutes: Route[] = [
	{
		method: 'GET',
		path: '/projects/',
		query: PAGE_QUERY,
		// A project says whether it has Intake: recorded in 'projects are listed'.
		handle: ({ server, query }) => page(query, [...server.projects.values()]),
	},
	{
		// No page like every other list but a bare array of all of them: recorded in 'members are listed'.
		method: 'GET',
		path: '/members/',
		query: PAGE_QUERY,
		handle: ({ server }) =>
			ok([...server.members.values()].map((row) => ({ ...person(row), is_bot: row.is_bot }))),
	},
	{
		method: 'GET',
		// By `sequence`: recorded in 'a new project has a state of every group'.
		// Not recorded: the state of group `triage` is not listed (Community source, db/models/state.py:65-69,95: the default
		// manager leaves it out; api/views/state.py:54-62 lists through it).
		path: '/projects/:project/states/',
		query: PAGE_QUERY,
		handle: ({ server, query, params }) =>
			page(
				query,
				[...server.states.values()]
					.filter((s) => s.project === params.project && s.group !== 'triage')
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
