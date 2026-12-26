import type { ItemRow } from '../rows.ts';
import type { PlaneServer } from '../server.ts';
import {
	created,
	itemOf,
	ok,
	page,
	PAGE_QUERY,
	pause,
	Refused,
	type Route,
	text,
} from './route.ts';

/** The work items of a project that lists show: ids in `assignees` and `labels`, no archived one. */
export function listed(server: PlaneServer, project: string): ItemRow[] {
	return [...server.items.values()].filter(
		(item) => item.project === project && item.archived_at === null,
	);
}

/** One work item as Plane answers it: objects instead of ids; an archived one is not there. */
function detail(server: PlaneServer, item: ItemRow): Record<string, unknown> {
	if (item.archived_at !== null) throw new Refused(404);
	return {
		...item,
		assignees: item.assignees.map(
			(id) => server.members.get(id) ?? { id, display_name: id, avatar_url: null },
		),
		labels: item.labels?.map((id) => ({ id, name: server.labels.get(id)?.name ?? id })) ?? null,
	};
}

export const itemRoutes: Route[] = [
	{
		method: 'GET',
		path: '/projects/:project/work-items/',
		query: [...PAGE_QUERY, 'external_id', 'external_source'],
		handle: ({ server, query, params }) => {
			const externalId = query.get('external_id');
			const source = query.get('external_source');
			if (externalId === null || source === null)
				return page(query, listed(server, params.project ?? ''));
			// This read sees an archived item.
			const found = [...server.items.values()].find(
				(item) =>
					item.project === params.project &&
					item.external_id === externalId &&
					item.external_source === source,
			);
			if (found === undefined) throw new Refused(404);
			return ok(found);
		},
	},
	{
		method: 'POST',
		path: '/projects/:project/work-items/',
		fields: ['name', 'description_html', 'priority', 'labels', 'external_id', 'external_source'],
		handle: async ({ server, params, body }) => {
			const project = params.project ?? '';
			const source = text(body.external_source);
			const externalId = text(body.external_id);
			const existing =
				source === null || externalId === null
					? undefined
					: [...server.items.values()].find(
							(item) =>
								item.project === project &&
								item.external_id === externalId &&
								item.external_source === source,
						);
			await pause();
			if (existing !== undefined) throw new Refused(409, { id: existing.id });
			const html = text(body.description_html);
			const item = server.addItem({
				project,
				name: text(body.name) ?? '',
				description_html: html,
				description_stripped: stripped(html),
				priority: text(body.priority) ?? 'none',
				labels: Array.isArray(body.labels) ? (body.labels as string[]) : [],
				external_source: source,
				external_id: externalId,
			});
			server.createdItems.push(item);
			return created(item);
		},
	},
	{
		method: 'GET',
		path: '/projects/:project/work-items/:item/',
		handle: (context) => ok(detail(context.server, itemOf(context))),
	},
	{
		method: 'PATCH',
		path: '/projects/:project/work-items/:item/',
		fields: ['state', 'description_html'],
		handle: (context) => {
			const item = itemOf(context);
			const state = text(context.body.state);
			if (state !== null) item.state = state;
			const html = text(context.body.description_html);
			if (html !== null) {
				item.description_html = html;
				item.description_stripped = stripped(html);
			}
			item.updated_at = context.server.itemTime();
			return ok(item);
		},
	},
	{
		method: 'GET',
		path: '/work-items/search/',
		query: ['search'],
		handle: ({ server, query }) => {
			const search = query.get('search') ?? '';
			const needle = search.toLowerCase();
			// Any number of the query matches that number in every project (probe of plane-miro).
			const numbers = new Set((search.match(/\d+/g) ?? []).map(Number));
			const issues = [...server.items.values()]
				.filter(
					(item) =>
						item.archived_at === null &&
						(item.name.toLowerCase().includes(needle) || numbers.has(item.sequence_id)),
				)
				.map((item) => ({
					id: item.id,
					name: item.name,
					sequence_id: item.sequence_id,
					project__identifier: server.projects.get(item.project)?.identifier,
					project_id: item.project,
				}));
			return ok({ issues });
		},
	},
	{
		method: 'GET',
		path: '/work-items/:key/',
		handle: ({ server, params }) => {
			const [, identifier, number] = /^(.+)-(\d+)$/.exec(params.key ?? '') ?? [];
			const project = [...server.projects.values()].find((p) => p.identifier === identifier);
			if (project === undefined) throw new Refused(404);
			// Not recorded: from Plane's source, apps/api/plane/api/views/issue.py.
			if (server.forbidden.has(project.id)) throw new Refused(403);
			const item = [...server.items.values()].find(
				(i) => i.project === project.id && i.sequence_id === Number(number),
			);
			if (item === undefined) throw new Refused(404);
			return ok(detail(server, item));
		},
	},
];

/** `description_stripped`, which Plane derives from the HTML. */
function stripped(html: string | null): string | null {
	return (
		html
			?.replace(/<[^>]*>/g, ' ')
			.replace(/\s+/g, ' ')
			.trim() ?? null
	);
}
