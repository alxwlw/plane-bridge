// What the recorder does on a live Plane beside the scenarios: two projects and the wiki collections of its own, what a
// scenario is given in them, and their removal. The rate, the repeats and the fence around the writes are here too.
import type { Fetch } from '@alxwlw/plane-app';
import {
	num,
	optStr,
	path,
	PlaneApiError,
	type PlaneHttp,
	type PlanePath,
	str,
} from '@alxwlw/plane-app/http';
import { SlidingWindow } from '@alxwlw/plane-kit/rate';
import { isRecord } from '@alxwlw/plane-kit/record';

import {
	ACCESS,
	COLLECTION_PREFIX,
	collectionName,
	DECIDED,
	type Given,
	IDENTIFIER,
	idOf,
	MISSING,
	SOURCE,
	type World,
} from './scenario.ts';
import { apiPath, PlaneServer, saying, SNOOZE_MS } from './server.ts';

/** Of the 60 a minute Plane gives a key, which others use too. */
const PER_MINUTE = 40;
const ATTEMPTS = 5;
/** After a 429 that does not say how long to wait. */
const PAUSE_MS = 10_000;
/** The longest one wait: the window Plane counts requests in. */
const WAIT_MS = 60_000;
/** Making and removing a project takes Plane seconds. */
const TIMEOUT_MS = 60_000;
const LABEL_COLOR = '#d9534f';
const IDENTIFIERS: readonly unknown[] = Object.values(IDENTIFIER);
const GROUPS = ['backlog', 'unstarted', 'started', 'completed', 'cancelled'] as const;

export type Clock = { now: () => number; sleep: (ms: number) => Promise<void> };

/**
 * `inner` at the rate of the recorder, asked again after a 429: Plane refuses such a request before it does anything.
 * One without an answer is never sent again, for Plane may have done it. The timeout is that of one attempt, and the
 * one of the caller, which the waits would use up, is not looked at. `stop` is asked before each wait after a 429: the
 * signal it gives ends that wait, and the request fails as stopped.
 */
export function patient(inner: Fetch, clock?: Clock, stop?: () => AbortSignal | undefined): Fetch {
	const sleep = clock?.sleep ?? ((ms: number) => Bun.sleep(ms));
	const limiter = new SlidingWindow({ max: PER_MINUTE, windowMs: 60_000, ...clock });
	return async (input, init) => {
		for (let attempt = 1; ; attempt++) {
			await limiter.acquire();
			const signal = AbortSignal.timeout(TIMEOUT_MS);
			// A redirect would take the key to another address.
			const response = await inner(input, { ...init, redirect: 'manual', signal });
			const text = await response.text();
			const { status } = response;
			if (status !== 429 || attempt === ATTEMPTS)
				return new Response(text === '' ? null : text, { status });
			const after = response.headers.get('Retry-After') ?? '';
			const wait = /^\d+$/.test(after) ? Math.min(Number(after) * 1000, WAIT_MS) : PAUSE_MS;
			await unless(stop?.(), sleep(wait));
		}
	};
}

/** `wait`, which an abort of `ends` cuts short with an error. */
function unless(ends: AbortSignal | undefined, wait: Promise<void>): Promise<void> {
	if (ends === undefined) return wait;
	return new Promise((done, fail) => {
		const end = () => fail(saying('stopped'));
		if (ends.aborted) end();
		ends.addEventListener('abort', end);
		void wait.then(done, fail).finally(() => ends.removeEventListener('abort', end));
	});
}

/**
 * Refuses, before it is sent, a write that neither makes a project or a collection of the run nor stays inside one of
 * `mine`. The collections and the pages it lets be made are added to `mine`, and the pages to `pages` too.
 */
export function fenced(inner: Fetch, mine: Set<string>, pages = new Set<string>()): Fetch {
	/** Sends a creation and remembers the id Plane answered, in each of `into`. */
	const made = async (sent: Promise<Response>, into: ReadonlyArray<Set<string>>) => {
		const response = await sent;
		if (response.status !== 201) return response;
		const id = optStr(await response.clone().json(), 'id');
		if (id !== null) for (const ids of into) ids.add(id);
		return response;
	};
	/** A page listed in a collection of the run is the run's, also one whose creation got no answer. */
	const listed = async (sent: Promise<Response>) => {
		const response = await sent;
		if (response.status !== 200) return response;
		const body: unknown = await response.clone().json();
		const rows: unknown = isRecord(body) ? body.results : body;
		for (const row of Array.isArray(rows) ? rows : [])
			if (mine.has(optStr(row, 'collection_id') ?? '')) mine.add(str(row, 'id'));
		return response;
	};
	return (input, init) => {
		const method = init.method ?? 'GET';
		// The path as it is sent: a dot segment is already gone from it.
		const { path: to } = apiPath(new URL(input).pathname);
		if (method === 'GET') return to === '/pages/' ? listed(inner(input, init)) : inner(input, init);
		if (method === 'POST' && to === '/projects/') return inner(input, init);
		const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
		const sent = isRecord(body) ? body : {};
		if (method === 'POST' && to === '/collections/') {
			if (String(sent.name).startsWith(COLLECTION_PREFIX)) return made(inner(input, init), [mine]);
		} else if (method === 'POST' && to === '/pages/') {
			if (mine.has(String(sent.collection_id))) return made(inner(input, init), [mine, pages]);
		} else {
			const [, root = '', id = ''] = to.split('/');
			if (['projects', 'collections', 'pages'].includes(root) && mine.has(id))
				return inner(input, init);
		}
		return Promise.reject(
			saying('a write outside the projects and collections and pages of this run'),
		);
	};
}

/** `http` until `stop`; a call after it is refused, one under way gets its answer. */
export function until(http: PlaneHttp, stop?: AbortSignal): PlaneHttp {
	const open =
		<A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
		(...args: A): Promise<R> =>
			stop?.aborted === true ? Promise.reject(new Told('stopped')) : call(...args);
	return { request: open(http.request), listAll: open(http.listAll), upsert: open(http.upsert) };
}

/** An error whose message may be printed: it is made of constants, statuses, ids and paths of this machine. */
export class Told extends Error {
	constructor(
		message: string,
		/**
		 * What this run made, or may have made, and did not remove: ids of projects, or the identifier when no id is
		 * known, and `collection <id>`, `page <id>` or `pages of collection <id>`.
		 */
		readonly left: readonly string[] = [],
	) {
		super(message);
	}
}

/** The files of this repository a scenario fails in: its own, the client and the transport. */
const FRAME = /\/((?:plane-scenarios|report-scenarios|shared|client|plane|http)\.ts:\d+):\d+/g;

/** What may be printed of any error: the status and the route, or the lines it comes from. Never its own message. */
export function failure(error: unknown): string {
	if (error instanceof Told) return error.message;
	if (error instanceof PlaneApiError) {
		const route = PlaneServer.routeOf(error.method, error.path);
		if (error.status !== 0) return `Plane answered ${error.status} to ${route}`;
		// The code or the name of the error; an address has a dot or a colon in it.
		const reason = /^[\w ]+$/.exec(error.reason ?? '')?.[0] ?? 'unknown';
		return `no answer to ${route}: ${reason}`;
	}
	const stack = error instanceof Error ? (error.stack ?? '') : '';
	const lines = new Set([...stack.matchAll(FRAME)].map(([, line]) => line));
	return lines.size === 0 ? 'broke off' : `not as expected at ${[...lines].join(', ')}`;
}

type Project = { id: string; identifier: string; state: World['state'] };

export type Stage = {
	/** Ids of the projects and of all their states. */
	own: ReadonlySet<string>;
	/** What a scenario is given, made in the projects. */
	arrange: (given: Given | undefined) => Promise<World>;
	/**
	 * Removes the pages, the collections and the projects of the run and nothing else, and goes on after `stop`; what is
	 * still there: the id of a project, `collection <id>`, `page <id>` or, when the pages cannot be listed,
	 * `pages of collection <id>`.
	 */
	drop: () => Promise<string[]>;
};

/**
 * The stage of this run: two private projects, and the collections and pages of wiki a scenario asks for. Throws `Told`, with what is left, when they cannot be set up; what was made until
 * then is removed. `made` hears of a project as soon as Plane names it. `pages`: the pages the run made, which `drop`
 * removes.
 */
export async function liveStage(
	http: PlaneHttp,
	{
		stop,
		made,
		pages = new Set<string>(),
	}: { stop?: AbortSignal; made?: (id: string) => void; pages?: ReadonlySet<string> } = {},
): Promise<Stage> {
	const asked = until(http, stop);
	const user = await asked.request('GET', path`/api/v1/users/me/`, { base: 'origin' });
	const me = str(user.body, 'id');
	const before = await asked.listAll(path`/projects/`);
	const taken = before.filter((row) => IDENTIFIERS.includes(row.identifier));
	if (taken.length > 0) {
		const named = taken.map((row) => `${optStr(row, 'identifier')} ${optStr(row, 'id')}`);
		throw new Told(`nothing is made, there is a project already: ${named.join(', ')}`);
	}

	const wikis = async (from: PlaneHttp) =>
		(await from.listAll(path`/collections/`)).filter((row) =>
			optStr(row, 'name')?.startsWith(COLLECTION_PREFIX),
		);
	const beside = await wikis(asked);
	if (beside.length > 0) {
		const named = beside.map((row) => optStr(row, 'id'));
		throw new Told(`nothing is made, there is a collection already: ${named.join(', ')}`);
	}

	/** Ids that `POST /collections/` of this run answered. */
	const collections: string[] = [];
	/** Ids that `POST /projects/` of this run answered. Nothing else is ever removed. */
	const ids: string[] = [];
	const doubtful: string[] = [];
	const own = new Set<string>();

	const project = async (identifier: string): Promise<Project> => {
		let id: string;
		try {
			const { status, body } = await asked.request('POST', path`/projects/`, {
				body: { name: identifier, identifier, network: 0, module_view: true },
			});
			id = str(body, 'id');
			const theirs =
				optStr(body, 'identifier') !== identifier || before.some((row) => row.id === id);
			if (status !== 201 || theirs)
				throw new Told(`Plane answered ${status} to POST /projects/, and not with a new project`);
		} catch (error) {
			doubtful.push(...(await madeAnyway(identifier, error)));
			throw error;
		}
		ids.push(id);
		made?.(id);
		own.add(id);
		const state: Record<string, string> = {};
		for (const row of await asked.listAll(path`/projects/${id}/states/`)) {
			own.add(str(row, 'id'));
			state[str(row, 'group')] ??= str(row, 'id');
		}
		const none = GROUPS.find((group) => state[group] === undefined);
		if (none !== undefined) throw new Told(`a new project has no state of the group ${none}`);
		return { id, identifier, state };
	};

	/** Plane may have made a project and not said so. It is named, not removed: that it is ours is a guess. */
	const madeAnyway = async (identifier: string, error: unknown): Promise<string[]> => {
		const rows = await http.listAll(path`/projects/`).catch(() => null);
		const status = error instanceof PlaneApiError ? error.status : 0;
		// A refusal made nothing: a project of this identifier is then somebody else's. It cannot follow a POST of this
		// run that Plane did: one is sent again after a 401 or a 429 only, and those refuse before anything is done.
		if (status >= 400 && status < 500 && rows !== null) return [];
		const found = rows?.filter((row) => row.identifier === identifier) ?? [];
		if (found.length > 0) return found.map((row) => optStr(row, 'id') ?? identifier);
		// From 500 on it may come from a gateway that stopped waiting while Plane went on.
		const answered = status !== 0 && status < 500;
		return rows === null || !(answered || error instanceof Told) ? [identifier] : [];
	};

	/** A page is archived before it is deleted; a collection one of whose removals is lost is named by the list. */
	const dropWiki = async (): Promise<string[]> => {
		const left: string[] = [];
		// A page whose creation got no answer is known by its collection only.
		const all = collections.length === 0 ? [] : await http.listAll(path`/pages/`).catch(() => null);
		const found = (all ?? [])
			.filter((row) => collections.includes(optStr(row, 'collection_id') ?? ''))
			.map((row) => str(row, 'id'));
		for (const id of new Set([...pages, ...found])) {
			await http.request('POST', path`/pages/${id}/archive/`).catch(() => null);
			await http.request('DELETE', path`/pages/${id}/`).catch(() => left.push(`page ${id}`));
		}
		for (const id of collections)
			await http.request('DELETE', path`/collections/${id}/`).catch(() => null);
		// There was none of this name at the start, so one that is there is the run's or may be.
		const rows = await wikis(http).catch(() => null);
		const there = rows === null ? collections : rows.map((row) => str(row, 'id'));
		const unlisted = all === null ? collections.map((id) => `pages of collection ${id}`) : [];
		return [...left, ...unlisted, ...there.map((id) => `collection ${id}`)];
	};

	const drop = async (): Promise<string[]> => {
		const wiki = await dropWiki();
		const refused: string[] = [];
		for (const id of ids) {
			const removed = () =>
				http.request('DELETE', path`/projects/${id}/`).then(
					() => true,
					() => false,
				);
			if (await removed()) continue;
			// An archived project may have to be brought back first.
			await http.request('DELETE', path`/projects/${id}/archive/`).catch(() => null);
			if (!(await removed())) refused.push(id);
		}
		// A removal without an answer may have been done, and one with an answer is checked: the list says.
		const rows = await http.listAll(path`/projects/`).catch(() => null);
		const there = rows === null ? refused : ids.filter((id) => rows.some((row) => row.id === id));
		return [...wiki, ...there];
	};

	let main: Project;
	let other: Project;
	try {
		main = await project(IDENTIFIER.main);
		// A new project has no Intake, and `requests` go into that of `main`.
		await asked.request('PATCH', path`/projects/${main.id}/`, { body: { intake_view: true } });
		other = await project(IDENTIFIER.other);
	} catch (error) {
		throw new Told(failure(error), [...(await drop()), ...doubtful]);
	}

	const arrange = async (given: Given | undefined): Promise<World> => {
		const world: World = {
			main: main.id,
			other: other.id,
			me,
			missing: MISSING,
			identifier: main.identifier,
			id: {},
			key: {},
			state: main.state,
		};
		const post = async (route: PlanePath, body?: Record<string, unknown>) =>
			(await asked.request('POST', route, { body })).body;
		const named = (refs?: string[]) => refs?.map((ref) => idOf(world, ref));

		for (const name of given?.labels ?? []) {
			const label = await post(path`/projects/${main.id}/labels/`, { name, color: LABEL_COLOR });
			world.id[name] = str(label, 'id');
		}
		const homes: Record<string, Project> = {};
		for (const item of given?.items ?? []) {
			const home = item.project === 'other' ? other : main;
			homes[item.ref] = home;
			// A field that is undefined is not sent.
			const row = await post(path`/projects/${home.id}/work-items/`, {
				name: item.name,
				state: home.state[item.state ?? 'backlog'],
				assignees: item.assigned ? [me] : undefined,
				labels: named(item.labels),
				parent: item.parent === undefined ? undefined : idOf(world, item.parent),
				start_date: item.start_date,
				description_html: item.description_html,
				external_id: item.external_id,
				external_source: item.external_id === undefined ? undefined : SOURCE,
			});
			const id = str(row, 'id');
			world.id[item.ref] = id;
			world.key[item.ref] = `${home.identifier}-${num(row, 'sequence_id')}`;
			if (item.moved !== undefined)
				await asked.request('PATCH', path`/projects/${home.id}/work-items/${id}/`, {
					body: { state: home.state[item.moved] },
				});
			if (item.archived) await post(path`/projects/${home.id}/work-items/${id}/archive/`);
		}
		for (const { ref, on, comment_html: html } of given?.comments ?? []) {
			const item = idOf(world, on);
			// `on` is an item, or idOf has thrown.
			const { id } = homes[on] as Project;
			const route = path`/projects/${id}/work-items/${item}/comments/`;
			world.id[ref] = str(await post(route, { comment_html: html }), 'id');
		}
		for (const { ref, access } of given?.collections ?? []) {
			const body = { name: collectionName(ref), access: ACCESS[access] };
			const id = str(await post(path`/collections/`, body), 'id');
			collections.push(id);
			world.id[ref] = id;
		}
		for (const { ref, collection, name, archived } of given?.pages ?? []) {
			const body = { name, description_html: '<p></p>', collection_id: idOf(world, collection) };
			const id = str(await post(path`/pages/`, body), 'id');
			world.id[ref] = id;
			if (archived) await post(path`/pages/${id}/archive/`);
		}
		const requests = given?.requests ?? [];
		const intake = (ref: string) => path`/projects/${main.id}/intake-issues/${idOf(world, ref)}/`;
		const label = (ref: string, labels: unknown) =>
			asked.request('PATCH', intake(ref), { body: { issue: { labels } } });
		// A decision has a route of its own: the plain PATCH refuses these fields.
		const decide = (ref: string, body: Record<string, unknown>) => {
			const id = idOf(world, ref);
			const route = path`/projects/${main.id}/intake-issues/${id}/status/`;
			return asked.request('PATCH', route, { body });
		};
		for (const { ref, name, labels } of requests) {
			const row = await post(path`/projects/${main.id}/intake-issues/`, { issue: { name } });
			world.id[ref] = str(row, 'issue');
			const detail = isRecord(row) ? row.issue_detail : undefined;
			world.key[ref] = `${main.identifier}-${num(detail, 'sequence_id')}`;
			if (labels) await label(ref, named(labels));
		}
		for (const { ref, decided, of } of requests)
			if (decided !== undefined)
				await decide(ref, {
					status: DECIDED[decided],
					duplicate_to: of === undefined ? undefined : idOf(world, of),
					snoozed_till:
						decided === 'snoozed' ? new Date(Date.now() + SNOOZE_MS).toISOString() : undefined,
				});
		for (const { ref, name, status, items } of given?.modules ?? []) {
			const id = str(await post(path`/projects/${main.id}/modules/`, { name, status }), 'id');
			world.id[ref] = id;
			// Plane answers 400 to an empty list.
			if (items.length > 0)
				await post(path`/projects/${main.id}/modules/${id}/module-issues/`, {
					issues: named(items),
				});
		}
		for (const { from, to, type } of given?.relations ?? []) {
			const [subject, object] = [idOf(world, from), idOf(world, to)];
			if (type === 'blocks')
				await post(path`/projects/${main.id}/work-items/${subject}/dependencies/`, {
					relation_type: 'blocking',
					work_item_ids: [object],
				});
			else
				await post(path`/projects/${main.id}/work-items/${subject}/work-item-relations/`, {
					relation_definition_id: await relatesTo(),
					relation_definition_type: 'relates to',
					work_item_ids: [object],
				});
		}
		for (const { ref, project: home, deleted } of given?.items ?? [])
			if (deleted) {
				const { id } = home === 'other' ? other : main;
				await asked.request('DELETE', path`/projects/${id}/work-items/${idOf(world, ref)}/`);
			}
		return world;
	};
	const relatesTo = async (): Promise<string> => {
		const rows = await asked.listAll(path`/work-item-relation-definitions/`);
		return str(
			rows.find((row) => row.outward === 'relates to'),
			'id',
		);
	};

	return { own, arrange, drop };
}
