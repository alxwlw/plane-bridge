// A stand-in for a live Plane, for the tests of the recorder. The routes of the clients are answered by PlaneServer;
// here is what only a live Plane has: ids that are UUIDs, the routes that set the stage, a project, a work item and a
// person that are none of the run's business, and fields nobody asked for with their names in them. All of it is made up.
import type { Fetch } from '@alxwlw/plane-app';
import type { Row } from '@alxwlw/plane-app/http';
import { isRecord } from '@alxwlw/plane-kit/record';

import { type ItemRow, PlaneServer } from '../src/index.ts';
import { stripped } from '../src/routes/items.ts';
import { apiPath } from '../src/server.ts';

export const ADDRESS = 'https://plane.acme.example.com';
export const SLUG = 'acme-team';
export const KEY = 'plane-key-of-sam';
/** Texts of the stand-in that are in no tape and in no line of the recorder. */
export const PRIVATE = [
	ADDRESS,
	'example.com/cover',
	SLUG,
	KEY,
	'Jane',
	'Sam',
	'Roadmap',
	'ROAD',
	'@',
];

const DECISION_FIELDS = ['status', 'duplicate_to', 'snoozed_till'];
const JANE = 'Jane Roe';
const uuid = () => crypto.randomUUID();
const NEW_STATES = ['Backlog', 'Todo', 'In Progress', 'Done', 'Cancelled'];
const GROUPS = ['backlog', 'unstarted', 'started', 'completed', 'cancelled'];
const ITEM_FIELDS = [
	'name',
	'state',
	'assignees',
	'labels',
	'parent',
	'start_date',
	'description_html',
	'external_id',
	'external_source',
];

class UuidServer extends PlaneServer {
	override nextId(): string {
		return uuid();
	}
}

type Reply = { status: number; body?: unknown };
type Handler = (ids: string[], body: Row) => Reply | null;
export type Asked = { method: string; path: string; body: Row };

export class LivePlane {
	readonly server: PlaneServer = new UuidServer();
	readonly me = uuid();
	readonly jane = uuid();
	/** The project of others, with work items under the numbers the run will use too. */
	readonly road = uuid();
	/** Every request, in order. */
	readonly asked: Asked[] = [];
	/**
	 * Answers instead of Plane, which then does nothing. No answer comes in two ways: 'unsent' — Plane never heard of
	 * it, 'lost' — Plane has done it.
	 */
	instead: (asked: Asked, nth: number) => Response | 'unsent' | 'lost' | undefined = () =>
		undefined;
	/** A new project has a sixth state. */
	sixth = false;
	readonly #workspace = uuid();
	readonly #relatesTo = uuid();

	constructor() {
		const { server } = this;
		server.botId = this.me;
		server.addMember({ id: this.jane, display_name: JANE, avatar_url: `${ADDRESS}/jane.png` });
		server.addMember({ id: this.me, display_name: 'Sam Doe', avatar_url: `${ADDRESS}/sam.png` });
		this.addProject(this.road, 'ROAD', `Roadmap of ${JANE}`);
		for (let n = 1; n <= 90; n++)
			server.addItem({
				project: this.road,
				name: n === 7 ? `${JANE} and the quetzalcoatlus` : `${JANE}: call ${n}`,
				external_id: `repeated-item-${n}`,
				external_source: JANE,
			});
		server.addLabel({ project: this.road, name: `${JANE}: urgent` });
		server.addModule({ project: this.road, name: `${JANE}: first quarter` });
		server.addCollection({ name: `${JANE}: notes`, owned_by_id: this.jane });
	}

	addProject(id: string, identifier: string, name: string): void {
		this.server.addProject({ id, identifier, name });
		for (const [i, group] of GROUPS.entries())
			this.server.addState({
				id: uuid(),
				project: id,
				name: NEW_STATES[i]!,
				group,
				default: group === 'backlog',
			});
		// Of an ordinary group: the triage state is not listed, so it would not be a sixth one.
		if (this.sixth)
			this.server.addState({ id: uuid(), project: id, name: 'In Progress', group: 'started' });
	}

	/** Identifiers of the projects that are there. */
	identifiers(): string[] {
		return [...this.server.projects.values()].map((row) => row.identifier);
	}

	/** The ids `POST /projects/` answered, whatever became of the projects. */
	readonly made: string[] = [];

	readonly fetch: Fetch = async (input, init) => {
		const url = new URL(input);
		const method = init.method ?? 'GET';
		const { path } = apiPath(url.pathname);
		const body = typeof init.body === 'string' ? (JSON.parse(init.body) as Row) : {};
		const asked = { method, path, body };
		this.asked.push(asked);
		const instead = this.instead(asked, this.asked.length);
		if (instead instanceof Response) return instead;
		if (instead === 'unsent') throw silence();

		const key = new Headers(init.headers).get('X-API-Key');
		if (path === '/api/instances/') {
			// It needs no key, so the recorder has no reason to send one.
			if (key !== null) throw new Error('a key where none is asked for');
		} else if (key !== KEY)
			return Response.json({ detail: `${JANE} knows no ${key}` }, { status: 401 });
		if (url.origin !== ADDRESS || (path !== url.pathname && !url.pathname.includes(`/${SLUG}/`)))
			return Response.json({ detail: `not ${ADDRESS}/${SLUG}` }, { status: 404 });

		const reply = this.#own(method, path, body);
		const response =
			reply === null
				? await this.server.fetch(input, init)
				: reply.body === undefined
					? new Response(null, { status: reply.status })
					: Response.json(reply.body, { status: reply.status });
		if (instead === 'lost') throw silence();
		const text = await response.text();
		return text === ''
			? new Response(null, { status: response.status })
			: Response.json(this.#dressed(JSON.parse(text)), { status: response.status });
	};

	/** The answer of a route that sets the stage; null when the route is one of PlaneServer. */
	#own(method: string, path: string, body: Row): Reply | null {
		const request = `${method} ${path}`;
		for (const [route, handler] of this.#routes) {
			const ids = route.exec(request)?.slice(1);
			if (ids === undefined) continue;
			const [project] = ids;
			const inside = path.startsWith('/projects/') && project !== undefined;
			if (inside && !this.server.projects.has(project)) return { status: 403 };
			return handler(ids, body);
		}
		return null;
	}

	readonly #routes: ReadonlyArray<[RegExp, Handler]> = [
		[
			/^GET \/api\/instances\/$/,
			() => ({
				status: 200,
				body: {
					instance: {
						edition: 'PLANE_COMMERCIAL',
						current_version: 'v4.1.0',
						instance_name: SLUG,
						primary_email: 'sam@example.com',
					},
				},
			}),
		],
		[
			/^GET \/api\/v1\/users\/me\/$/,
			() => ({ status: 200, body: this.server.members.get(this.me) }),
		],
		[
			/^GET \/collections\/$/,
			() => ({
				status: 200,
				body: [...this.server.collections.values()].map(({ members: _members, ...row }) => row),
			}),
		],
		[
			/^POST \/collections\/$/,
			(_ids, body) => {
				only(body, ['name', 'access']);
				const row = { name: String(body.name), access: body.access as number };
				return { status: 201, body: this.server.addCollection(row) };
			},
		],
		[
			// As Plane does without `archive_pages=false`: the pages stay.
			/^DELETE \/collections\/([^/]+)\/$/,
			([collection = '']) => ({
				status: this.server.collections.delete(collection) ? 204 : 404,
			}),
		],
		[
			/^POST \/pages\/([^/]+)\/archive\/$/,
			([page = '']) => {
				const row = this.server.pages.get(page);
				if (row === undefined) return { status: 404 };
				// Whether Plane refuses a second archiving is not known: here it does, so a removal cannot lean on it.
				if (row.archived_at !== null) return { status: 400 };
				row.archived_at = new Date().toISOString();
				return { status: 204 };
			},
		],
		[
			// An open page is not deleted (plane-sdk, the Python SDK of Plane).
			/^DELETE \/pages\/([^/]+)\/$/,
			([page = '']) => {
				const row = this.server.pages.get(page);
				if (row === undefined) return { status: 404 };
				if (row.archived_at === null) return { status: 400 };
				this.server.pages.delete(page);
				return { status: 204 };
			},
		],
		[
			/^POST \/projects\/$/,
			(_ids, body) => {
				only(body, ['name', 'identifier', 'network', 'module_view']);
				const identifier = String(body.identifier);
				if (this.identifiers().includes(identifier))
					return { status: 409, body: { identifier: 'taken' } };
				const id = uuid();
				this.made.push(id);
				this.addProject(id, identifier, String(body.name));
				return { status: 201, body: this.server.projects.get(id) };
			},
		],
		[
			/^DELETE \/projects\/([^/]+)\/$/,
			([project = '']) => {
				this.server.projects.delete(project);
				return { status: 204 };
			},
		],
		[/^DELETE \/projects\/([^/]+)\/archive\/$/, () => ({ status: 204 })],
		[
			/^PATCH \/projects\/([^/]+)\/$/,
			([project = ''], body) => {
				only(body, ['intake_view']);
				const row = this.server.projects.get(project)!;
				row.intake_view = body.intake_view === true;
				return { status: 200, body: row };
			},
		],
		[
			// The clients label no request: only the stage does.
			/^PATCH \/projects\/([^/]+)\/intake-issues\/([^/]+)\/$/,
			([project = '', item = ''], body) => {
				// What a live Plane v4.2.1 answers (read, 2026-12-27).
				if (DECISION_FIELDS.some((name) => name in body))
					return {
						status: 400,
						body: {
							error:
								'Use the intake status endpoint to update status, duplicate_to, or snoozed_till',
						},
					};
				only(body, ['issue']);
				const row = this.server.intakes.get(item);
				if (row?.project !== project) return { status: 404 };
				only(body.issue as Row, ['labels']);
				const { labels } = body.issue as { labels: string[] };
				if (labels.some((id) => this.server.labels.get(id)?.project !== project))
					return { status: 400 };
				this.server.items.get(item)!.labels = labels;
				return { status: 200, body: row };
			},
		],
		[
			// The clients decide no request: only the stage does.
			/^PATCH \/projects\/([^/]+)\/intake-issues\/([^/]+)\/status\/$/,
			([project = '', item = ''], body) => {
				only(body, DECISION_FIELDS);
				const row = this.server.intakes.get(item);
				if (row?.project !== project) return { status: 404 };
				const of = body.duplicate_to as string | undefined;
				this.server.decide(item, body.status as number, of);
				row.snoozed_till = (body.snoozed_till as string | undefined) ?? null;
				return { status: 200, body: row };
			},
		],
		[
			// No client deletes a work item, and PlaneServer takes no such request: only the stage does.
			/^DELETE \/projects\/([^/]+)\/work-items\/([^/]+)\/$/,
			([project, item = '']) => {
				if (this.server.items.get(item)?.project !== project) return { status: 403 };
				this.server.items.delete(item);
				return { status: 204 };
			},
		],
		[
			/^POST \/projects\/([^/]+)\/modules\/$/,
			([project = ''], body) => {
				only(body, ['name', 'status']);
				const module = this.server.addModule({
					project,
					name: String(body.name),
					status: body.status as string | undefined,
				});
				return { status: 201, body: module };
			},
		],
		[
			/^POST \/projects\/([^/]+)\/modules\/([^/]+)\/module-issues\/$/,
			([, module = ''], body) => {
				only(body, ['issues']);
				const issues = body.issues as string[];
				// Plane v1 takes no empty list (makeplane/plane, apps/api/plane/api/views/module.py).
				if (issues.length === 0) return { status: 400, body: { error: 'Issues are required' } };
				this.server.modules.get(module)?.items.push(...issues);
				return { status: 200, body: [] };
			},
		],
		[
			/^GET \/work-item-relation-definitions\/$/,
			() => ({
				status: 200,
				body: [
					{ id: uuid(), name: 'Implements', outward: 'implements', inward: 'implemented by' },
					{ id: this.#relatesTo, name: 'Relates to', outward: 'relates to', inward: 'relates to' },
				],
			}),
		],
		[
			/^POST \/projects\/([^/]+)\/work-items\/([^/]+)\/dependencies\/$/,
			([, from = ''], body) => {
				only(body, ['relation_type', 'work_item_ids']);
				if (body.relation_type !== 'blocking') return { status: 400 };
				for (const to of body.work_item_ids as string[])
					this.server.relations.push({ from, to, type: 'blocks' });
				return { status: 201, body: [] };
			},
		],
		[
			/^POST \/projects\/([^/]+)\/work-items\/([^/]+)\/work-item-relations\/$/,
			([, from = ''], body) => {
				only(body, ['relation_definition_id', 'relation_definition_type', 'work_item_ids']);
				if (body.relation_definition_id !== this.#relatesTo) return { status: 400 };
				if (body.relation_definition_type !== 'relates to') return { status: 400 };
				for (const to of body.work_item_ids as string[])
					this.server.relations.push({ from, to, type: 'relates' });
				return { status: 201, body: [] };
			},
		],
		[
			// The clients send no state, and PlaneServer takes none: only the stage does.
			/^POST \/projects\/([^/]+)\/work-items\/$/,
			([project = ''], body) => (body.state === undefined ? null : this.#newItem(project, body)),
		],
	];

	/** With the fields a client does not send; what belongs to another project is refused. */
	#newItem(project: string, body: Row): Reply {
		only(body, ITEM_FIELDS);
		const { server } = this;
		const homes = [
			server.states.get(body.state as string)?.project,
			...((body.labels ?? []) as string[]).map((id) => server.labels.get(id)?.project),
			...(body.parent === undefined ? [] : [server.items.get(body.parent as string)?.project]),
		];
		if (homes.some((home) => home !== project)) return { status: 400 };
		const html = (body.description_html ?? '<p></p>') as string;
		const row = server.addItem({
			...(body as Partial<ItemRow>),
			project,
			description_html: html,
			description_stripped: stripped(html),
		});
		return { status: 201, body: row };
	}

	/** The answer as a live Plane gives it: every row with fields that name people, every page with its counters. */
	#dressed(value: unknown): unknown {
		if (Array.isArray(value)) return value.map((element) => this.#dressed(element));
		if (!isRecord(value)) return value;
		const row = Object.fromEntries(
			Object.entries(value).map(([name, field]) => [name, this.#dressed(field)]),
		);
		if (Array.isArray(row.results))
			return {
				grouped_by: null,
				prev_cursor: '100:-1:1',
				prev_page_results: false,
				total_pages: 1,
				total_results: row.total_count,
				extra_stats: null,
				...row,
			};
		if (typeof row.id !== 'string') return { detail: `${JANE} may not`, ...row };
		return {
			workspace: this.#workspace,
			workspace__slug: SLUG,
			created_by: this.jane,
			created_by_detail: { id: this.jane, first_name: 'Jane', email: 'jane@example.com' },
			min_assignee_first_name: 'Jane',
			cover_image: `${ADDRESS}/cover.png`,
			total_members: 12,
			subscribers: [this.jane],
			watchers: [{ id: this.jane, email: 'jane@example.com' }],
			votes: { [this.jane]: 3, [JANE]: 2 },
			target_date: '2026-11-05',
			...row,
		};
	}
}

const silence = () =>
	Object.assign(new Error(`${ADDRESS} closed the connection`), { code: 'ECONNRESET' });

/** A field the stand-in does not know is an error, as it is for PlaneServer. */
function only(body: Row, fields: readonly string[]): void {
	const unknown = Object.keys(body).filter((name) => !fields.includes(name));
	if (unknown.length > 0) throw new Error(`the stand-in has no field ${unknown.join(', ')}`);
}

/** The stand-in behind a real port. `before` holds the answer to the request of that number back. */
export function served(
	plane: LivePlane,
	before: (nth: number) => Promise<void> = () => Promise.resolve(),
): { url: string; stop: () => Promise<void> } {
	const server = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		fetch: async (request) => {
			const { pathname, search } = new URL(request.url);
			// Other programs of a machine ask every new port what it is: that is no request of the recorder.
			if (!pathname.startsWith('/api/')) return new Response(null, { status: 404 });
			const body = await request.text();
			await before(plane.asked.length + 1);
			return plane.fetch(`${ADDRESS}${pathname}${search}`, {
				method: request.method,
				headers: request.headers,
				...(body === '' ? {} : { body }),
			});
		},
	});
	return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}
