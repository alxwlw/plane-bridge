// What of the answers of a live Plane may lie in a public repository: a list of what stays, not a search for secrets.
import { isDeepStrictEqual } from 'node:util';

import type { Row } from '@alxwlw/plane-app/http';
import { isRecord } from '@alxwlw/plane-kit/record';

import { NEW_STATES } from './contract.ts';
import { NO_DESCRIPTION, stripped } from './routes/items.ts';
import { type Given, IDENTIFIER, SOURCE, type World } from './scenario.ts';
import { PlaneServer } from './server.ts';
import type { Exchange, Tape } from './tape.ts';

/** What may stay as text: the constants of the scenarios, names and groups of the default states, priorities. */
export type Allowed = ReadonlySet<string>;

/** What any other text becomes. */
const TEXT = 'text';
const ALWAYS: readonly string[] = [
	TEXT,
	SOURCE,
	...Object.values(IDENTIFIER),
	...NEW_STATES.flatMap(({ name, group }) => [name, group]),
	// The state a new project may have beside the five of NEW_STATES.
	'Triage',
	'triage',
	'urgent',
	'high',
	'medium',
	'low',
	'none',
	NO_DESCRIPTION,
];

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const ANY_UUID = new RegExp(UUID, 'gi');
const ONE_UUID = new RegExp(`^${UUID}$`, 'i');
const MOMENT = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:?\d\d)?$/;
/** `ZZFAKE-7`: a work item of the two projects of a run. */
const OWN_KEY = new RegExp(`^(?:${Object.values(IDENTIFIER).join('|')})-\\d+$`);
/** A name Plane gives a field, not a text somebody wrote. Any other name goes by the rules of a text. */
const FIELD = /^[a-z][a-z0-9_]*$/;
/** The words of the paths themselves: `projects`, `work-items`, … */
const PATH_WORDS: ReadonlySet<string> = new Set(
	PlaneServer.routes.flatMap((route) => route.split('/').slice(1, -1)),
);
/** Words of Plane a client reads, by the field that holds them: the mark of a token and a record of a history. */
const WORDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	['kind', new Set(['api_token', 'oauth_app'])],
	['verb', new Set(['created', 'updated'])],
	['field', new Set(['state'])],
]);
/**
 * Lists whose every row is the run's own, by the path, which names a work item or a collection of the run: a record of a
 * history and a membership have ids nobody saw being made, and a row of the pages has none.
 */
const OWN_LIST =
	/^\/(?:projects\/[^/]+\/work-items\/[^/]+\/activities|collections\/[^/]+\/(?:members|pages))\/$/;
/** The read of one collection: its `access` says whether it is private. */
const COLLECTION = /^\/collections\/[^/]+\/$/;
/** Fields whose number, or text of digits, is a part of what is recorded. */
const NUMBERS: ReadonlySet<string> = new Set(['sequence_id', 'sequence']);
/** Fields of a page that count its rows. */
const COUNTERS: ReadonlySet<string> = new Set(['count', 'total_count', 'total_results']);

/** The names of a tape, of what it says of Plane, and of one exchange of it. */
const TAPE_FIELDS: readonly string[] = ['recorded', 'world', 'exchanges'];
const RECORDED_FIELDS: readonly string[] = ['edition', 'version', 'at'];
const EXCHANGE_FIELDS: readonly string[] = ['method', 'path', 'query', 'body', 'status', 'answer'];
const METHODS: readonly string[] = ['GET', 'POST', 'PATCH', 'DELETE'];
const DAY = /^\d{4}-\d\d-\d\d$/;
const EDITION = /^[A-Z]+(?:_[A-Z]+)*$/;
const VERSION = /^v?\d+(?:\.\d+)*$/;

const placeholderId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const placeholderMoment = (n: number) =>
	new Date(Date.parse('2026-01-01T00:00:00Z') + n * 1000).toISOString().replace('.000Z', 'Z');
const PLACEHOLDER = /^(?:00000000-0000-4000-8000-\d{12}|2026-01-01T\d\d:\d\d:\d\dZ)$/;

/** `sent`: requests of the scenario over the fake, so that no text of a live Plane gets onto the list. */
export function allowed(given: Given | undefined, sent: readonly Exchange[]): Allowed {
	const found = new Set(ALWAYS);
	const add = (text: string) => {
		if (ONE_UUID.test(text) || instantOf(text) !== null) return;
		found.add(text);
		// Plane derives it from the HTML a scenario sends.
		found.add(stripped(text) ?? '');
	};
	for (const text of textsOf(given)) add(text);
	for (const step of sent) for (const text of askedIn(step)) add(text);
	return found;
}

/** The tape of one scenario with everything that is not allowed replaced. `own`: ids the run made. */
export function clean(tape: Tape, own: ReadonlySet<string>, allow: Allowed): Tape {
	const { me, missing } = tape.world;
	const mine = new Set([...own, me]);
	const exchanges = onePage(
		tape.exchanges
			// A client that asks once per listed row asked about a row of another scenario, and that row is gone.
			.filter((step) =>
				askedIn(step)
					.flatMap((text) => text.match(ANY_UUID) ?? [])
					.every((id) => mine.has(id) || id === missing),
			)
			.map((step) =>
				OWN_LIST.test(step.path) ? step : { ...step, answer: ownRows(step.answer, mine) },
			),
	);

	const instants = exchanges
		.flatMap((step) => [...askedIn(step), ...textsOf(step.answer)])
		.map(instantOf);
	const order = [...new Set(instants)].filter((instant) => instant !== null).toSorted();
	const ids = new Map<string, string>();

	const text = (value: string, field: string): string => {
		if (stays(value, field, allow)) return value;
		if (ONE_UUID.test(value)) {
			const id = ids.get(value) ?? placeholderId(ids.size + 1);
			ids.set(value, id);
			return id;
		}
		const instant = instantOf(value);
		return instant === null ? TEXT : placeholderMoment(order.indexOf(instant));
	};
	const cleaned = (value: unknown, field = ''): unknown => {
		if (typeof value === 'string') return text(value, field);
		if (typeof value === 'number') return NUMBERS.has(field) ? value : 0;
		if (Array.isArray(value)) return value.map((element) => cleaned(element, field));
		if (!isRecord(value)) return value;
		const row = Object.fromEntries(
			Object.entries(value).map(([name, inner]) => [
				FIELD.test(name) ? name : text(name, ''),
				isIntakeStatus(value, name) ? inner : cleaned(inner, name),
			]),
		);
		return { ...row, ...counted(value) };
	};
	const path = (value: string) =>
		value
			.split('/')
			.map((part) => (PATH_WORDS.has(part) ? part : text(part, '')))
			.join('/');

	const { edition, version, at } = tape.recorded;
	return {
		recorded: {
			edition: EDITION.test(edition) ? edition : TEXT,
			version: VERSION.test(version) ? version : TEXT,
			at,
		},
		world: cleaned(tape.world) as World,
		exchanges: exchanges.map((step) => ({
			method: step.method,
			path: path(step.path),
			query: cleaned(step.query) as Exchange['query'],
			...('body' in step ? { body: cleaned(step.body) } : {}),
			status: step.status,
			answer: withAccess(step, cleaned(step.answer)),
		})),
	};
}

/** Texts, numbers and field names of a tape that `clean` would not have left; empty for a clean one. */
export function foreign(tape: Tape, allow: Allowed): string[] {
	const found: string[] = [];
	const text = (value: string, field: string) => {
		if (!stays(value, field, allow) && !PLACEHOLDER.test(value)) found.push(value);
	};
	const look = (value: unknown, field = ''): void => {
		if (typeof value === 'string') text(value, field);
		else if (typeof value === 'number' && value !== 0 && !NUMBERS.has(field))
			found.push(`${field} ${value}`);
		else if (Array.isArray(value)) for (const element of value) look(element, field);
		else if (isRecord(value)) {
			const counters = counted(value);
			for (const [name, inner] of Object.entries(value)) {
				if (!FIELD.test(name)) text(name, '');
				if (inner !== counters[name] && !isIntakeStatus(value, name)) look(inner, name);
			}
		}
	};
	const names = (value: object, known: readonly string[]) =>
		found.push(...Object.keys(value).filter((name) => !known.includes(name)));
	const { edition, version, at } = tape.recorded;
	names(tape, TAPE_FIELDS);
	names(tape.recorded, RECORDED_FIELDS);
	if (!EDITION.test(edition)) text(edition, '');
	if (!VERSION.test(version)) text(version, '');
	if (!DAY.test(at)) found.push(at);
	look(tape.world);
	for (const exchange of tape.exchanges) {
		const { method, path, query, body, status, answer } = exchange;
		names(exchange, EXCHANGE_FIELDS);
		if (!METHODS.includes(method)) found.push(method);
		// An HTTP status, and so no number somebody could be called on.
		if (!/^[1-5]\d\d$/.test(String(status))) found.push(`status ${status}`);
		for (const part of path.split('/')) if (!PATH_WORDS.has(part)) text(part, '');
		// The one number that stays by its path.
		look([query, body, COLLECTION.test(path) ? withoutAccess(answer) : answer]);
	}
	return found;
}

/** `cleaned`, with the `access` of a read of a collection as Plane sent it. */
const withAccess = ({ path, answer }: Exchange, cleaned: unknown): unknown =>
	COLLECTION.test(path) && isRecord(answer) && typeof answer.access === 'number'
		? // An object was cleaned into an object.
			{ ...(cleaned as Row), access: answer.access }
		: cleaned;

function withoutAccess(answer: unknown): unknown {
	if (!isRecord(answer) || typeof answer.access !== 'number') return answer;
	return Object.fromEntries(Object.entries(answer).filter(([name]) => name !== 'access'));
}

/** The number of `status` beside `issue_detail`: what became of a request of Intake, which a client reads. */
const isIntakeStatus = (row: Row, name: string): boolean =>
	name === 'status' && Object.hasOwn(row, 'issue_detail') && typeof row[name] === 'number';

function stays(text: string, field: string, allow: Allowed): boolean {
	return (
		text === '' ||
		allow.has(text) ||
		OWN_KEY.test(text) ||
		WORDS.get(field)?.has(text) === true ||
		(NUMBERS.has(field) && /^\d+(?:\.\d+)?$/.test(text))
	);
}

/** What the counters of a page are once its rows are only the own ones, all on one page. */
function counted(page: Row): Row {
	const results = rowsIn(page);
	if (results === null) return {};
	const ours = (name: string) => {
		if (COUNTERS.has(name)) return results.length;
		if (name === 'total_pages') return 1;
		return name === 'next_page_results' || name === 'prev_page_results' ? false : undefined;
	};
	// Only where Plane sent the same kind: a null stays a null, a text goes by the rules of a text.
	return Object.fromEntries(
		Object.entries(page).flatMap(([name, sent]) => {
			const value = ours(name);
			return typeof value === typeof sent ? [[name, value]] : [];
		}),
	);
}

/** Of every list: the rows with an id of `mine`, the ids of `mine`, and what is neither a row nor an id. */
function ownRows(value: unknown, mine: ReadonlySet<unknown>): unknown {
	if (Array.isArray(value))
		return value
			.filter((element: unknown) => {
				if (isRecord(element)) return mine.has(element.id);
				return typeof element !== 'string' || !ONE_UUID.test(element) || mine.has(element);
			})
			.map((element) => ownRows(element, mine));
	if (!isRecord(value)) return value;
	return Object.fromEntries(
		Object.entries(value).map(([name, field]) => [name, ownRows(field, mine)]),
	);
}

/** The pages of one list as one page: what is left of a long list of a live Plane is short, and the fake pages it once. */
function onePage(steps: readonly Exchange[]): Exchange[] {
	const out: Exchange[] = [];
	for (const step of steps) {
		const before = out.at(-1);
		const { cursor, ...query } = step.query;
		const [head, tail] = [rowsIn(before?.answer), rowsIn(step.answer)];
		if (
			cursor !== undefined &&
			before?.path === step.path &&
			isDeepStrictEqual(before.query, query) &&
			head !== null &&
			tail !== null
		)
			out[out.length - 1] = {
				...before,
				answer: { ...(before.answer as Row), results: [...head, ...tail] },
			};
		else out.push(step);
	}
	return out;
}

/** The rows of a page; null for anything else. */
const rowsIn = (page: unknown): unknown[] | null =>
	isRecord(page) && Array.isArray(page.results) ? page.results : null;

/** The texts of a request: the parts of its path, the values of its query and body. */
const askedIn = ({ path, query, body }: Exchange): string[] => [
	...path.split('/').map(decodeURIComponent),
	...textsOf(query),
	...textsOf(body),
];

/** Every text inside a value; the names of its fields are not among them. */
function textsOf(value: unknown): string[] {
	if (typeof value === 'string') return [value];
	return typeof value === 'object' && value !== null ? Object.values(value).flatMap(textsOf) : [];
}

/** A moment as a text that sorts by time, to the last digit Plane sends; null for any other text. */
function instantOf(text: string): string | null {
	const [, day, time, fraction = '', zone = 'Z'] = MOMENT.exec(text) ?? [];
	const ms = Date.parse(`${day}T${time}${zone}`);
	return Number.isNaN(ms) ? null : `${String(ms).padStart(15, '0')}.${fraction.padEnd(9, '0')}`;
}
