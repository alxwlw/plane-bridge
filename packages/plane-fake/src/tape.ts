import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { Fetch } from '@alxwlw/plane-app';
import { type PlaneHttp } from '@alxwlw/plane-app/http';
import { isRecord } from '@alxwlw/plane-kit/record';

import type { World } from './scenario.ts';
import { apiPath, httpOver, kindOf, PlaneServer, saying } from './server.ts';

/** `path` starts at the workspace API root: a tape holds neither the address of Plane nor the slug. */
export type Exchange = {
	method: string;
	path: string;
	query: Record<string, string>;
	body?: unknown;
	status: number;
	answer: unknown;
};
export type Tape = {
	recorded: { edition: string; version: string; at: string };
	world: World;
	exchanges: Exchange[];
};
type Request = Pick<Exchange, 'method' | 'path' | 'query' | 'body'>;

/** `<dir>/<name in kebab case>.json` */
export function tapeFile(dir: string, scenario: string): string {
	const words = scenario.toLowerCase().replaceAll(/[^a-z0-9]+/g, ' ');
	return join(dir, `${words.trim().replaceAll(' ', '-')}.json`);
}

/** null: the scenario is not recorded. */
export function readTape(file: string): Tape | null {
	return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Tape) : null;
}

/** Answers from the tape in order; a request that differs in method, path, query or body throws, naming both. */
export function playback(tape: Tape): {
	http: PlaneHttp;
	/** How many recorded requests nobody sent. */
	left: () => number;
} {
	let next = 0;
	const http = httpOver((input, init) => {
		const sent = requestOf(input, init);
		const step = tape.exchanges[next];
		if (step === undefined || !same(step, sent)) {
			const recorded = step === undefined ? 'nothing' : written(step);
			const message = `tape step ${next + 1}: recorded ${recorded}, sent ${written(sent)}`;
			return Promise.reject(saying(message));
		}
		next++;
		const { answer, status } = step;
		// A 204 takes no body, not even a JSON null.
		const response =
			answer === null ? new Response(null, { status }) : Response.json(answer, { status });
		return Promise.resolve(response);
	});
	return { http, left: () => tape.exchanges.length - next };
}

/** `inner` with every exchange kept in `exchanges`. */
export function recording(inner: Fetch, exchanges: Exchange[]): Fetch {
	return async (input, init) => {
		const response = await inner(input, init);
		const text = await response.clone().text();
		exchanges.push({
			...requestOf(input, init),
			status: response.status,
			answer: parsed(text),
		});
		return response;
	};
}

function requestOf(input: string, init: RequestInit): Request {
	const url = new URL(input);
	return {
		method: init.method ?? 'GET',
		path: apiPath(url.pathname).path,
		query: Object.fromEntries(url.searchParams),
		...(typeof init.body === 'string' ? { body: JSON.parse(init.body) as unknown } : {}),
	};
}

/** By value: neither the order of the query nor of the keys of a body matters. */
function same(a: Request, b: Request): boolean {
	const parts = (r: Request) => [r.method, r.path, r.query, r.body];
	return isDeepStrictEqual(parts(a), parts(b));
}

/** `POST /projects/p/labels/?x=1 {"name":"bug"}` */
function written({ method, path, query, body }: Request): string {
	const qs = new URLSearchParams(query).toString();
	return [
		method,
		qs === '' ? path : `${path}?${qs}`,
		...(body === undefined ? [] : [JSON.stringify(body)]),
	].join(' ');
}

/** null for an empty answer and for one that is not JSON, as planeHttp reads a refusal it allows. */
function parsed(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/**
 * Where the fake answers otherwise than the tape: '<scenario> step 3 GET /…: answer.assignees[0] is string, recorded
 * object'. A field only the recording has is no difference: a client that needs it fails over the fake.
 */
export function differences(
	scenario: string,
	fake: readonly Exchange[],
	tape: readonly Exchange[],
): string[] {
	const found =
		fake.length === tape.length
			? []
			: [`${scenario} made ${fake.length} requests, recorded ${tape.length}`];
	for (const [i, step] of fake.entries()) {
		const recorded = tape[i];
		if (recorded === undefined) break;
		const route = PlaneServer.routeOf(step.method, step.path);
		const recordedRoute = PlaneServer.routeOf(recorded.method, recorded.path);
		const lines =
			route !== recordedRoute
				? [`recorded ${recordedRoute}`]
				: step.status !== recorded.status
					? [`the status is ${step.status}, recorded ${recorded.status}`]
					: firstOfField(misfits('answer', step.answer, [recorded.answer]));
		found.push(...lines.map((line) => `${scenario} step ${i + 1} ${route}: ${line}`));
	}
	return found;
}

/** One line for a field that is wrong in every row of a list: the row of the first. */
function firstOfField(lines: string[]): string[] {
	const fields = new Set<string>();
	return lines.filter((line) => {
		const field = line.replaceAll(/\[\d+\]/g, '[]');
		return !fields.has(field) && fields.add(field);
	});
}

/**
 * What in `value` no recorded value of the same place has. `recorded` holds one value, or, inside a list, that of every
 * row: a row is compared with the fields of all recorded rows, and a list in it may be as long as that of any of them.
 */
function misfits(at: string, value: unknown, recorded: readonly unknown[]): string[] {
	const kind = kindOf(value);
	const kinds = recorded.map(kindOf);
	if (!kinds.includes(kind)) return [`${at} is ${kind}, recorded ${oneOf(kinds)}`];
	if (Array.isArray(value)) {
		const lists = recorded.filter((other) => Array.isArray(other));
		const lengths = lists.map((list) => list.length);
		if (!lengths.includes(value.length))
			return [`${at} has ${value.length} elements, recorded ${oneOf(lengths)}`];
		return value.flatMap((element, i) => misfits(`${at}[${i}]`, element, lists.flat()));
	}
	if (!isRecord(value)) return [];
	const rows = recorded.filter(isRecord);
	return Object.entries(value).flatMap(([name, field]) => {
		const fields = rows.filter((row) => Object.hasOwn(row, name)).map((row) => row[name]);
		return fields.length === 0
			? [`${at}.${name} is not recorded`]
			: misfits(`${at}.${name}`, field, fields);
	});
}

/** `null or string`, each once. */
const oneOf = (values: readonly (string | number)[]): string =>
	[...new Set(values.map(String))].toSorted((a, b) => a.localeCompare(b)).join(' or ');
