import type { Fetch } from '@alxwlw/plane-app';
import { type PlaneHttp, planeHttp } from '@alxwlw/plane-app/http';
import { isRecord } from '@alxwlw/plane-kit/record';

import { activityRoutes } from './routes/activities.ts';
import { agentRoutes } from './routes/agent.ts';
import { archiveRoutes } from './routes/archive.ts';
import { commentRoutes } from './routes/comments.ts';
import { directoryRoutes } from './routes/directory.ts';
import { intakeRoutes } from './routes/intake.ts';
import { itemRoutes, NO_DESCRIPTION, stripped } from './routes/items.ts';
import { moduleRoutes } from './routes/modules.ts';
import { releaseRoutes } from './routes/releases.ts';
import { type Params, Refused, type Route } from './routes/route.ts';
import { wikiRoutes } from './routes/wiki.ts';
import type {
	ActivityRow,
	CollectionRow,
	CommentRow,
	HistoryRow,
	IntakeRow,
	ItemRow,
	LabelRow,
	LinkRow,
	MemberRow,
	ModuleRow,
	PageRow,
	ProjectRow,
	RelationRow,
	ReleaseRow,
	StateRow,
	Via,
} from './rows.ts';

// The order matters once: `/work-items/search/` comes before `/work-items/:key/`.
const ROUTES: readonly Route[] = [
	...directoryRoutes,
	...itemRoutes,
	...commentRoutes,
	...archiveRoutes,
	...moduleRoutes,
	...releaseRoutes,
	...intakeRoutes,
	...activityRoutes,
	...wikiRoutes,
	...agentRoutes,
];

const EPOCH = Date.parse('2026-10-06T00:00:00Z');
/**
 * The mark of what is written without one of its own: a token of the API, as the key a recording is made with leaves it.
 * That a work item and a comment made with a key carry a mark is recorded in 'a work item is read by key' and
 * 'comments are listed newest first and edited'; that its kind is `api_token`, in 'report: a change of state is in the
 * history'.
 */
const TOKEN: Via = { id: 'fake-token', kind: 'api_token' };
/** How long `decide` snoozes a request for. */
export const SNOOZE_MS = 30 * 24 * 60 * 60 * 1000;

/** Plane in memory, behind HTTP. Rows are what Plane stores; every route renders them the way Plane answers. */
export class PlaneServer {
	/** The user behind the requests: the actor of created comments, `app_bot` of every installation. */
	botId = 'bot-1';
	readonly projects = new Map<string, ProjectRow>();
	readonly states = new Map<string, StateRow>();
	readonly labels = new Map<string, LabelRow>();
	readonly members = new Map<string, MemberRow>();
	readonly items = new Map<string, ItemRow>();
	readonly comments = new Map<string, CommentRow>();
	readonly links = new Map<string, LinkRow>();
	readonly modules = new Map<string, ModuleRow>();
	readonly releases = new Map<string, ReleaseRow>();
	/** Requests in Intake, by the id of the work item. */
	readonly intakes = new Map<string, IntakeRow>();
	relations: RelationRow[] = [];
	readonly activities: ActivityRow[] = [];
	/** The history of the work items. */
	readonly history = new Map<string, HistoryRow>();
	readonly collections = new Map<string, CollectionRow>();
	readonly pages = new Map<string, PageRow>();
	/** Projects that answer 403: the bot is not a member. */
	readonly forbidden = new Set<string>();
	/** Copies of the rows as POST made them, in order: a later change of a row does not reach them. */
	readonly createdItems: ItemRow[] = [];
	readonly createdComments: CommentRow[] = [];
	readonly #ids = new Map<string, number>();
	/**
	 * The projects a work item was transferred out of, by its id, and whether it had been read by id through each before
	 * it left. Beside the rows, as `#read`: no answer of Plane carries them.
	 */
	readonly #former = new Map<string, Map<string, boolean>>();
	/** The work items read by id through the project that holds them now. */
	readonly #read = new Set<string>();
	/** The highest number a work item of the project ever had. */
	readonly #numbers = new Map<string, number>();
	#itemSeconds = 0;
	#commentSeconds = 0;

	/** Every route as `GET /projects/:project/states/`, for the coverage test. */
	static readonly routes: readonly string[] = ROUTES.map((r) => `${r.method} ${r.path}`);

	/**
	 * A request as `routes` lists it: `GET /projects/p/states/` → `GET /projects/:project/states/`. The path starts where
	 * `apiPath` cuts it. One no route takes keeps its own segments from where it leaves the closest route.
	 */
	static routeOf(method: string, path: string): string {
		return `${method} ${template(ROUTES, path.split('/'))}`;
	}

	/** `fake-w-1`, `fake-c-1`, …: each kind counts on its own. */
	nextId(kind: 'w' | 'c' | 'k' | 'l' | 'm' | 'r' | 's' | 'h' | 'n' | 'p'): string {
		const next = (this.#ids.get(kind) ?? 0) + 1;
		this.#ids.set(kind, next);
		return `fake-${kind}-${next}`;
	}

	/** A second later at every call. */
	itemTime(): string {
		return new Date(EPOCH + ++this.#itemSeconds * 1000).toISOString();
	}

	addProject(row: Partial<ProjectRow> & { id: string; identifier: string }): ProjectRow {
		return keep(this.projects, {
			name: row.identifier,
			archived_at: null,
			intake_view: false,
			module_view: true,
			...row,
		});
	}

	addState(
		row: Partial<StateRow> & { id: string; project: string; name: string; group: string },
	): StateRow {
		const before = [...this.states.values()].filter((s) => s.project === row.project).length;
		return keep(this.states, { sequence: (before + 1) * 10_000, default: false, ...row });
	}

	addLabel(row: Partial<LabelRow> & { project: string; name: string }): LabelRow {
		return keep(this.labels, { ...row, id: row.id ?? this.nextId('l') });
	}

	addMember(row: Partial<MemberRow> & { id: string }): MemberRow {
		return keep(this.members, { display_name: row.id, avatar_url: null, is_bot: false, ...row });
	}

	addItem(row: Partial<ItemRow> & { project: string }): ItemRow {
		const id = row.id ?? this.nextId('w');
		const highest = this.#numbers.get(row.project) ?? 0;
		// Not recorded: the number of a deleted work item is not given again (Community source, db/models/issue.py:196-199,
		// 557-563).
		const number = row.sequence_id ?? highest + 1;
		this.#numbers.set(row.project, Math.max(highest, number));
		const states = [...this.states.values()].filter((s) => s.project === row.project);
		const at = this.itemTime();
		// What nobody gave is as Plane makes it: recorded in 'a work item is read by key'.
		const html = row.description_html === undefined ? NO_DESCRIPTION : row.description_html;
		const item = keep(this.items, {
			name: `item ${id}`,
			state: (states.find((s) => s.default) ?? states[0])?.id ?? '',
			priority: 'none',
			assignees: [],
			labels: [],
			description_html: html,
			description_stripped: stripped(html),
			external_source: null,
			external_id: null,
			parent: null,
			start_date: null,
			archived_at: null,
			created_at: at,
			updated_at: at,
			created_by: this.botId,
			created_via: TOKEN,
			last_activity_at: row.created_at ?? at,
			...row,
			id,
			sequence_id: number,
		});
		// The first record of a history: recorded in 'report: a change of state is in the history'.
		this.addActivity({
			issue: id,
			verb: 'created',
			actor: item.created_by,
			created_at: item.created_at,
			created_via: item.created_via,
		});
		return item;
	}

	/** A record of the history; `project` defaults to the one of the work item. It does not move `last_activity_at`. */
	addActivity(row: Partial<HistoryRow> & { issue: string }): HistoryRow {
		const project = row.project ?? this.items.get(row.issue)?.project;
		if (project === undefined) throw new Error(`fake Plane has no work item ${row.issue}`);
		return keep(this.history, {
			verb: 'updated',
			field: null,
			old_value: null,
			new_value: null,
			old_identifier: null,
			new_identifier: null,
			actor: this.botId,
			created_at: row.created_at ?? this.itemTime(),
			created_via: TOKEN,
			...row,
			id: row.id ?? this.nextId('h'),
			project,
		});
	}

	/**
	 * Sets the state as a write does: a record of the history, and `last_activity_at` moves (recorded in 'report: a change
	 * of state is in the history'). Not recorded: the same state again is no change (no
	 * source: nothing has tried it).
	 */
	move(itemId: string, stateId: string): void {
		const item = this.items.get(itemId);
		if (item === undefined) throw new Error(`fake Plane has no work item ${itemId}`);
		if (item.state === stateId) return;
		const at = this.itemTime();
		this.addActivity({
			issue: itemId,
			field: 'state',
			old_value: this.states.get(item.state)?.name ?? null,
			new_value: this.states.get(stateId)?.name ?? null,
			old_identifier: item.state,
			new_identifier: stateId,
			created_at: at,
		});
		item.state = stateId;
		item.last_activity_at = at;
	}

	/**
	 * Moves a work item to another project, as «Transfer» of Plane does; the same project is no change. Its id,
	 * `external_source`/`external_id`, `created_at`, parent, children and relations stay, its comments and links go with
	 * it, and it takes the next number of the new project, so the old key finds nothing, also after a transfer back. The
	 * former project answers as `itemOf` and `listedThrough` of the routes say.
	 * Not recorded: all of it (measured by hand on Commercial v4.2.1, 2026-12-29: the id, the old key and what the former
	 * project answers; the history record has `verb` `transferred` and `field` `project`; a comment posted through a
	 * former project is not on the item in its new one and is on it after a transfer back to that former one).
	 * Not recorded, and nobody measured it: the state is that of the same name, else the default one, else the first; a
	 * label stays as the one of the same name, else is dropped; `updated_at` and `last_activity_at` move; the record has
	 * no old or new value, and earlier records keep their project; module membership is not touched, so it is listed in
	 * a module of a former project again after a transfer back.
	 */
	transfer(workItemId: string, projectId: string): void {
		const item = this.items.get(workItemId);
		if (item === undefined) throw new Error(`fake Plane has no work item ${workItemId}`);
		if (!this.projects.has(projectId)) throw new Error(`fake Plane has no project ${projectId}`);
		const from = item.project;
		if (from === projectId) return;

		const states = [...this.states.values()].filter((s) => s.project === projectId);
		const name = this.states.get(item.state)?.name;
		const state = states.find((s) => s.name === name) ?? states.find((s) => s.default);
		const labels = [...this.labels.values()].filter((l) => l.project === projectId);
		for (const row of [...this.commentsOf(item.id), ...this.linksOf(item.id)])
			row.project = projectId;
		item.labels =
			item.labels?.flatMap((id) => {
				const old = this.labels.get(id)?.name;
				return labels.filter((l) => l.name === old).map((l) => l.id);
			}) ?? null;
		item.state = (state ?? states[0])?.id ?? '';
		item.sequence_id = (this.#numbers.get(projectId) ?? 0) + 1;
		this.#numbers.set(projectId, item.sequence_id);
		item.project = projectId;

		const former = this.#former.get(item.id) ?? new Map<string, boolean>();
		former.set(from, this.#read.delete(item.id)).delete(projectId);
		this.#former.set(item.id, former);

		const at = this.itemTime();
		this.addActivity({ issue: item.id, verb: 'transferred', field: 'project', created_at: at });
		item.updated_at = at;
		item.last_activity_at = at;
	}

	/** Whether the work item was in the project and has been transferred out of it. */
	wasIn(itemId: string, projectId: string): boolean {
		return this.#former.get(itemId)?.has(projectId) ?? false;
	}

	/** The work item was read by id through its project: what `readBefore` answers once it has left. */
	noteRead(itemId: string): void {
		this.#read.add(itemId);
	}

	/** Whether a former project of the work item had read it by id before it left. */
	readBefore(itemId: string, projectId: string): boolean {
		return this.#former.get(itemId)?.get(projectId) ?? false;
	}

	/**
	 * A private one lists its owner among its members, a public one lists nobody: recorded in 'report: a private collection
	 * says so'.
	 */
	addCollection(row: Partial<CollectionRow> & { name: string }): CollectionRow {
		const access = row.access ?? 1;
		const owner = row.owned_by_id ?? this.botId;
		return keep(this.collections, {
			members: access === 1 ? [owner] : [],
			...row,
			access,
			owned_by_id: owner,
			id: row.id ?? this.nextId('n'),
		});
	}

	addPage(row: Partial<PageRow> & { collection_id: string; name: string }): PageRow {
		return keep(this.pages, {
			description_html: '<p></p>',
			// A page of a private collection is private without being asked: recorded in 'report: a page of the week is
			// found'. Not recorded: that of a public one is public (seen on a live Plane 2026-12-27).
			access: this.collections.get(row.collection_id)?.access ?? 1,
			is_locked: false,
			archived_at: null,
			external_source: null,
			external_id: null,
			owned_by: this.botId,
			...row,
			id: row.id ?? this.nextId('p'),
		});
	}

	/**
	 * A request of Intake: a work item in the triage state of the project, which is made with the first one, and its
	 * record, pending.
	 */
	addRequest(row: Partial<ItemRow> & { project: string }): ItemRow {
		const { project } = row;
		// The name and group of the state: recorded in 'a request is filed into Intake'. Not recorded: that Plane makes it
		// with the first request (Community source, api/views/intake.py:188-200).
		const triage =
			[...this.states.values()].find((s) => s.project === project && s.group === 'triage') ??
			this.addState({
				id: this.nextId('s'),
				project,
				name: 'Triage',
				group: 'triage',
				sequence: 65_000,
			});
		const item = this.addItem({ ...row, state: triage.id });
		this.intakes.set(item.id, {
			issue: item.id,
			project,
			status: -2,
			duplicate_to: null,
			snoozed_till: null,
		});
		return item;
	}

	/**
	 * Decides a request, or snoozes it (0) for 30 days. Accepting (1) moves its work item to the default state of the
	 * project (recorded in 'a request is accepted'); a declined, a snoozed and a duplicate one stay in the triage state
	 * (recorded in 'a request is declined', 'a request is snoozed' and 'a request is a duplicate'). `duplicateTo`: an
	 * ordinary work item. Another request throws, as a live Plane answers 400 to it (read in a diagnosis of Commercial
	 * v4.2.1, 2026-12-27; in no recording).
	 */
	decide(itemId: string, status: number, duplicateTo?: string): void {
		const request = this.intakes.get(itemId);
		const item = this.items.get(itemId);
		if (request === undefined || item === undefined)
			throw new Error(`fake Plane has no request ${itemId}`);
		if (duplicateTo !== undefined && this.intakes.has(duplicateTo))
			throw new Error(`fake Plane takes no request as the original: ${duplicateTo}`);
		if (status === 1) {
			// Not recorded: a project without a default state (Community source, api/serializers/intake.py:680-694).
			const to = [...this.states.values()].find((s) => s.project === item.project && s.default);
			if (to === undefined) throw new Error(`fake Plane has no default state in ${item.project}`);
			item.state = to.id;
			item.updated_at = this.itemTime();
		}
		request.status = status;
		request.duplicate_to = duplicateTo ?? null;
		request.snoozed_till = status === 0 ? new Date(Date.now() + SNOOZE_MS).toISOString() : null;
	}

	/** `project` defaults to the one of the work item. */
	addComment(row: Partial<CommentRow> & { issue: string }): CommentRow {
		const project = row.project ?? this.items.get(row.issue)?.project;
		if (project === undefined) throw new Error(`fake Plane has no work item ${row.issue}`);
		return keep(this.comments, {
			actor: 'user-1',
			comment_html: '<p>seeded</p>',
			external_source: null,
			external_id: null,
			created_at: new Date(EPOCH + ++this.#commentSeconds * 1000).toISOString(),
			created_via: TOKEN,
			...row,
			id: row.id ?? this.nextId('c'),
			project,
		});
	}

	addLink(row: Partial<LinkRow> & { issue: string; url: string }): LinkRow {
		const project = row.project ?? this.items.get(row.issue)?.project;
		if (project === undefined) throw new Error(`fake Plane has no work item ${row.issue}`);
		return keep(this.links, { title: '', ...row, id: row.id ?? this.nextId('k'), project });
	}

	addModule(row: Partial<ModuleRow> & { project: string; name: string }): ModuleRow {
		return keep(this.modules, {
			items: [],
			...row,
			// Not recorded: a module nobody gave a status is planned (Community source, db/models/module.py:83).
			status: row.status ?? 'planned',
			id: row.id ?? this.nextId('m'),
		});
	}

	/** Archives a work item, as the route does; whether its state allows that is for the route to say. */
	archive(itemId: string): void {
		const item = this.items.get(itemId);
		if (item === undefined) throw new Error(`fake Plane has no work item ${itemId}`);
		item.archived_at = this.itemTime();
		// A change of the work item, and so is its return: recorded in 'a work item is found by external id' and 'a closed
		// work item is archived and brought back'.
		item.updated_at = this.itemTime();
	}

	/**
	 * The comments of a work item as listed through `project`, its own unless another is named, oldest first: one posted
	 * through a former project is listed there only. All of them for a work item that is not there.
	 */
	commentsOf(itemId: string, project = this.items.get(itemId)?.project): CommentRow[] {
		return under(this.comments, itemId, project).sort((a, b) =>
			a.created_at.localeCompare(b.created_at),
		);
	}

	/** The links of a work item, by project as `commentsOf`. */
	linksOf(itemId: string, project = this.items.get(itemId)?.project): LinkRow[] {
		return under(this.links, itemId, project);
	}

	readonly fetch: Fetch = async (input, init) => {
		const url = new URL(input);
		const method = init.method ?? 'GET';
		const { base, path } = apiPath(url.pathname);
		const segments = path.split('/');
		const routes = ROUTES.filter((r) => r.base === base);
		const route = routes.find((r) => r.method === method && takes(r, segments));
		if (route === undefined) throw unknown('route', `${method} ${template(routes, segments)}`);

		for (const name of url.searchParams.keys())
			if (!route.query?.includes(name)) throw unknown('query', name);
		const parsed: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : {};
		if (!isRecord(parsed)) throw unknown('body', kindOf(parsed));
		for (const name of Object.keys(parsed))
			if (!route.fields?.includes(name)) throw unknown('field', name);
		for (const [name, fields] of Object.entries(route.inside ?? {})) {
			const inner = parsed[name];
			const other = isRecord(inner)
				? Object.keys(inner).find((field) => !fields.includes(field))
				: undefined;
			if (other !== undefined) throw unknown('field', `${name}.${other}`);
		}

		const params = {} as Params;
		route.path.split('/').forEach((part, i) => {
			// A matched route has a segment for every part.
			if (part.startsWith(':'))
				params[part.slice(1) as keyof Params] = decodeURIComponent(segments[i] as string);
		});
		try {
			const { project } = params;
			if (route.path.includes(':project')) {
				// An unknown project id is 403: recorded in 'an unknown project is refused'.
				// Not recorded: 403 for a project the bot is not in (Community source, utils/permissions/project.py:107-114).
				if (this.forbidden.has(project) || !this.projects.has(project)) throw new Refused(403);
			}
			const reply = await route.handle({
				server: this,
				params,
				query: url.searchParams,
				body: parsed,
			});
			// A new JSON text every time: a later change of a row does not show in this answer.
			return reply.body === undefined
				? new Response(null, { status: reply.status })
				: Response.json(reply.body, { status: reply.status });
		} catch (error) {
			if (!(error instanceof Refused)) throw error;
			return Response.json(error.body, { status: error.status });
		}
	};

	/** `httpOver` the server's own `fetch`. */
	http(): PlaneHttp {
		return httpOver(this.fetch);
	}
}

/** `planeHttp` over an answerer in memory: no rate limit, a fixed token. */
export function httpOver(fetch: Fetch): PlaneHttp {
	return planeHttp({
		planeUrl: 'http://plane.fake',
		workspace: 'fake',
		auth: {
			headers: () => Promise.resolve({ Authorization: 'Bearer fake' }),
			// The token never expires.
			invalidate: () => undefined,
		},
		limiter: { acquire: () => Promise.resolve() },
		fetch,
	});
}

/** The path of a URL from the workspace API root; one outside a workspace starts at the origin and is kept whole. */
export function apiPath(pathname: string): { base?: 'origin'; path: string } {
	const root = /^\/api\/v1\/workspaces\/[^/]+(?=\/)/.exec(pathname)?.[0];
	return root === undefined
		? { base: 'origin', path: pathname }
		: { path: pathname.slice(root.length) };
}

function keep<T extends { id: string }>(rows: Map<string, T>, row: T): T {
	rows.set(row.id, row);
	return row;
}

/** The rows of a work item in a project; in any when none is named. */
function under<T extends { issue: string; project: string }>(
	rows: ReadonlyMap<string, T>,
	issue: string,
	project: string | undefined,
): T[] {
	return [...rows.values()].filter(
		(row) => row.issue === issue && (project === undefined || row.project === project),
	);
}

/** Whether the route's template is the whole path, not the start of it or more than it. */
function takes(route: Route, segments: readonly string[]): boolean {
	const { length } = segments;
	return route.path.split('/').length === length && matched(route, segments) === length;
}

/** How many leading segments of a path the route's template takes. */
function matched(route: Route, segments: readonly string[]): number {
	const parts = route.path.split('/');
	const miss = parts.findIndex((part, i) =>
		part.startsWith(':') ? !segments[i] : part !== segments[i],
	);
	return miss === -1 ? parts.length : miss;
}

/** The path with the ids of the closest known route named: `/projects/:project/nothing/`. */
function template(routes: readonly Route[], segments: readonly string[]): string {
	const length = Math.max(...routes.map((route) => matched(route, segments)));
	const closest = routes.find((route) => matched(route, segments) === length)?.path.split('/');
	// Up to `length` the route's parts are the path's own, or the name of the id.
	return segments.map((segment, i) => (i < length ? closest?.[i] : segment)).join('/');
}

/** The JSON type of a value. */
export function kindOf(value: unknown): string {
	if (value === null) return 'null';
	return Array.isArray(value) ? 'array' : typeof value;
}

function unknown(kind: 'route' | 'query' | 'field' | 'body', what: string): Error {
	return saying(`fake Plane has no ${kind} ${what}`);
}

/** An error for a `fetch` to throw. planeHttp keeps only the name of it, so the name says it all. */
export function saying(message: string): Error {
	const error = new Error(message);
	error.name = message;
	return error;
}
