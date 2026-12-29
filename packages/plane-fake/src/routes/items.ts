import type { ItemRow } from '../rows.ts';
import type { PlaneServer } from '../server.ts';
import {
	created,
	itemOf,
	ok,
	page,
	PAGE_QUERY,
	pause,
	person,
	Refused,
	type Route,
	text,
} from './route.ts';

/** Plane's limit of a search. */
const SEARCH_LIMIT = 10;

/**
 * The work items of a project that lists show, oldest first: ids in `assignees` and `labels`, no archived one.
 * Not recorded: the order of the ids in `labels` of a row, which the fake keeps as given. Plane has none to copy: the
 * Community source makes them a set before it writes them (api/serializers/issue.py:143-152).
 */
export function listed(server: PlaneServer, project: string): ItemRow[] {
	return [...server.items.values()]
		.filter(
			(item) => item.project === project && item.archived_at === null && !inTriage(server, item),
		)
		.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/**
 * Whether the work item is in the state group `triage`, as that of a request of Intake that is not accepted. The read by
 * id, the list and the search do not show such a one, and it is not edited; its comments, links, the lookup by
 * `external_id` and, for a request, the read by key see it.
 * Hidden by id is 404: recorded in 'a request is filed into Intake', 'a request is declined', 'a request is snoozed' and
 * 'a request is a duplicate'; its comments before a decision are, in the first of them.
 * Not recorded: the list, the search and the edit (Community source, api/views/issue.py:434,836,2491 read
 * `Issue.issue_objects`, which leaves triage out), nor the lookup, the links and the comments after a decision
 * (:380,1182,1464,1558 read `Issue.objects`, which keeps it).
 */
function inTriage(server: PlaneServer, item: ItemRow): boolean {
	return server.states.get(item.state)?.group === 'triage';
}

/**
 * The rows of a list with the fields `fields` names, or whole without it.
 * Nothing else is in a row then: recorded in 'report: an archived work item is listed'.
 */
export function narrowed(query: URLSearchParams, rows: readonly ItemRow[]): readonly unknown[] {
	const names = query.get('fields')?.split(',');
	if (names === undefined) return rows;
	return rows.map((row) =>
		Object.fromEntries(Object.entries(row).filter(([name]) => names.includes(name))),
	);
}

/** `description_html` of a work item made without one: recorded in 'a work item is read by key'. */
export const NO_DESCRIPTION = '<p></p>';

/**
 * One work item as Plane answers it: objects instead of ids, the newest label first (recorded in 'plane-discord reads a
 * whole work item'). An archived one is not there (recorded in 'a work item is read by key').
 */
function detail(server: PlaneServer, item: ItemRow): Record<string, unknown> {
	if (item.archived_at !== null) throw new Refused(404);
	const made = [...server.labels.keys()];
	return {
		...item,
		assignees: item.assignees.map((id) =>
			person(server.members.get(id) ?? { id, display_name: id, avatar_url: null, is_bot: false }),
		),
		labels:
			item.labels
				?.toSorted((a, b) => made.indexOf(b) - made.indexOf(a))
				.map((id) => ({ id, name: server.labels.get(id)?.name ?? id })) ?? null,
	};
}

/**
 * Refuses with 400 what a write names and the project does not have, whether another project has it or none does.
 * Not recorded: what is refused and with what status (Community source, api/serializers/issue.py:142-159; a label
 * nobody has, :61-65). The body of the refusal is not copied: the fake
 * answers its usual one.
 */
function ofProject(
	rows: ReadonlyMap<string, { project: string }>,
	project: string,
	ids: readonly unknown[],
): void {
	if (ids.some((id) => rows.get(id as string)?.project !== project)) throw new Refused(400);
}

export const itemRoutes: Route[] = [
	{
		method: 'GET',
		path: '/projects/:project/work-items/',
		query: [...PAGE_QUERY, 'external_id', 'external_source', 'fields'],
		handle: ({ server, query, params }) => {
			const externalId = query.get('external_id');
			const source = query.get('external_source');
			// Not recorded: one half of the pair is not a lookup (Community source, api/views/issue.py:382).
			// The list is newest first: recorded in 'work items are listed newest first'.
			if (!externalId || !source)
				return page(query, narrowed(query, listed(server, params.project).toReversed()));
			// This read sees an archived item: recorded in 'a work item is found by external id'.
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
			const { project } = params;
			const source = text(body.external_source);
			const externalId = text(body.external_id);
			const labels = Array.isArray(body.labels) ? (body.labels as string[]) : [];
			// Before the taken pair is looked at (Community source, api/views/issue.py:523-545).
			ofProject(server.labels, project, labels);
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
			const html = text(body.description_html) ?? NO_DESCRIPTION;
			const item = server.addItem({
				project,
				name: body.name as string,
				description_html: html,
				description_stripped: stripped(html),
				priority: text(body.priority) ?? 'none',
				labels,
				external_source: source,
				external_id: externalId,
			});
			server.createdItems.push(structuredClone(item));
			return created(item);
		},
	},
	{
		method: 'GET',
		path: '/projects/:project/work-items/:item/',
		handle: (context) => {
			const item = itemOf(context);
			if (inTriage(context.server, item)) throw new Refused(404);
			const body = detail(context.server, item);
			context.server.noteRead(item.id);
			return ok(body);
		},
	},
	{
		method: 'PATCH',
		path: '/projects/:project/work-items/:item/',
		fields: ['state', 'description_html'],
		handle: (context) => {
			// An archived work item takes a state: recorded in 'the state of an archived work item is set'. Not recorded: that
			// it takes a description too, taken from that.
			const item = itemOf(context);
			if (inTriage(context.server, item)) throw new Refused(404);
			const state = text(context.body.state);
			if (state !== null) {
				ofProject(context.server.states, item.project, [state]);
				context.server.move(item.id, state);
			}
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
			// No words find nothing: recorded in 'an empty search finds nothing'.
			if (search === '') return ok({ issues: [] });
			const needle = search.toLowerCase();
			// Any number of the query matches that number in every project (probe of plane-miro).
			const numbers = new Set((search.match(/\d+/g) ?? []).map(Number));
			const issues = [...server.items.values()]
				.filter(
					(item) =>
						item.archived_at === null &&
						!inTriage(server, item) &&
						(item.name.toLowerCase().includes(needle) || numbers.has(item.sequence_id)),
				)
				// Not recorded: at most ten, the newest first (Community source, api/views/issue.py:2464,2509 and
				// db/models/issue.py:178).
				.sort((a, b) => b.created_at.localeCompare(a.created_at))
				.slice(0, SEARCH_LIMIT)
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
			const [, identifier, number] = /^(.+)-(\d+)$/.exec(params.key) ?? [];
			const project = [...server.projects.values()].find((p) => p.identifier === identifier);
			// An unknown prefix is 404 (recorded in 'a work item is read by key'), as is a key that is not one (read).
			if (project === undefined) throw new Refused(404);
			// Not recorded: 403 for a project the bot is not in (Community source, utils/permissions/project.py:98-105).
			if (server.forbidden.has(project.id)) throw new Refused(403);

			const item = [...server.items.values()].find(
				(i) => i.project === project.id && i.sequence_id === Number(number),
			);
			// The work item of a request is there by key whatever became of the request, unlike by id: recorded in 'a request
			// is filed into Intake', 'a request is declined', 'a request is snoozed' and 'a request is a duplicate'.
			// Not recorded: that a work item in triage without a request is not.
			if (item === undefined || (inTriage(server, item) && !server.intakes.has(item.id)))
				throw new Refused(404);
			return ok(detail(server, item));
		},
	},
];

/** `description_stripped`, which Plane derives from the HTML. */
export function stripped(html: string | null): string | null {
	return (
		html
			?.replace(/<[^>]*>/g, ' ')
			.replace(/\s+/g, ' ')
			.trim() ?? null
	);
}
