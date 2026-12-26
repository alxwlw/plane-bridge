import { SlidingWindow } from '@alxwlw/plane-kit/rate';

import type { Fetch, PlaneAuth } from './auth.ts';

export type Row = Record<string, unknown>;

export const isRow = (value: unknown): value is Row =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

declare const encoded: unique symbol;

/** A path whose interpolated values are encoded. Only `path` makes one. */
export type PlanePath = string & { readonly [encoded]: true };

/**
 * path`/projects/${projectId}/labels/`: every interpolated value goes through encodeURIComponent. A value `.` or `..`
 * throws: URL normalisation collapses such a segment, even written as %2E, and the request would go elsewhere.
 */
export function path(parts: TemplateStringsArray, ...values: readonly string[]): PlanePath {
	return String.raw(
		{ raw: parts },
		...values.map((value) => {
			// The message does not carry the value: it may reach a log.
			if (value === '.' || value === '..')
				throw new Error('Plane path: a dot segment cannot be a value');
			return encodeURIComponent(value);
		}),
	) as PlanePath;
}

/**
 * A non-2xx answer the call did not allow, or status 0 for no response (refused, reset, timeout).
 * Carries no response body: bodies can echo payload data into logs.
 */
export class PlaneApiError extends Error {
	override name = 'PlaneApiError';

	constructor(
		readonly status: number,
		readonly method: string,
		/** Without the query. */
		readonly path: string,
		/** Why there was no answer (status 0): the error's code or name, never its message. */
		readonly reason?: string,
	) {
		const why = status === 0 && reason !== undefined ? ` (${reason})` : '';
		super(`Plane ${method} ${path} → ${status}${why}`);
	}
}

/** Log fields of a failed Plane call: neither holds a path or an id. Empty for any other error. */
export function planeFailure(error: unknown): { status?: number; reason?: string } {
	if (!(error instanceof PlaneApiError)) return {};
	const { status, reason } = error;
	return reason === undefined ? { status } : { status, reason };
}

/** A network failure has a string `code`; a timeout's is a number, so its name says what happened. */
function reasonOf(error: unknown): string | undefined {
	if (isRow(error) && typeof error.code === 'string' && error.code !== '') return error.code;
	// A DOMException is an Error too.
	return error instanceof Error ? error.name : undefined;
}

/** `created: false`: Plane answered 409, and `id` is the object that already has this external_id. */
export type Upsert = { id: string; created: boolean };

export type PlaneHttp = {
	request: (
		method: string,
		path: PlanePath,
		opts?: {
			query?: Record<string, string>;
			body?: unknown;
			/** Non-2xx statuses returned instead of thrown. */
			allowed?: readonly number[];
			/** 'origin': the path starts at planeUrl, not at the workspace API root. */
			base?: 'workspace' | 'origin';
		},
	) => Promise<{ status: number; body: unknown }>;
	/** All pages of a list endpoint; a bare array is the whole list. */
	listAll: (path: PlanePath, query?: Record<string, string>) => Promise<Row[]>;
	/** POST that treats 409 as "already there". */
	upsert: (path: PlanePath, body: unknown) => Promise<Upsert>;
};

export function planeHttp(opts: {
	planeUrl: string;
	workspace: string;
	auth: PlaneAuth;
	/**
	 * Every attempt waits here first; default: a window of this instance, 50 requests per minute. Plane's default
	 * API_KEY_RATE_LIMIT is 60/minute per key; 50 leaves room for whatever else uses the token. It is also ~1 % of the
	 * ~5000/min the bot token showed (plane-discord).
	 */
	limiter?: { acquire: () => Promise<void> };
	fetch?: Fetch;
	timeoutMs?: number;
	pageSize?: number;
	maxPages?: number;
}): PlaneHttp {
	const origin = opts.planeUrl.replace(/\/+$/, '');
	const root = `${origin}/api/v1/workspaces/${encodeURIComponent(opts.workspace)}`;
	const limiter = opts.limiter ?? new SlidingWindow({ max: 50, windowMs: 60_000 });
	const doFetch: Fetch = opts.fetch ?? ((input, init) => fetch(input, init));
	const timeoutMs = opts.timeoutMs ?? 10_000;
	const pageSize = opts.pageSize ?? 100;
	const maxPages = opts.maxPages ?? 50;

	const request: PlaneHttp['request'] = async (method, route, o = {}) => {
		const allowed = o.allowed ?? [];
		const qs = o.query === undefined ? '' : new URLSearchParams(o.query).toString();
		const url = `${o.base === 'origin' ? origin : root}${route}${qs === '' ? '' : `?${qs}`}`;
		for (let attempt = 0; ; attempt++) {
			// Waiting for a slot happens before the per-call timeout starts: a queued request never times out unsent.
			await limiter.acquire();
			const headers = {
				...(await opts.auth.headers()),
				'Content-Type': 'application/json',
				Accept: 'application/json',
			};
			let res: Response;
			let text: string;
			try {
				res = await doFetch(url, {
					method,
					headers,
					body: o.body === undefined ? undefined : JSON.stringify(o.body),
					signal: AbortSignal.timeout(timeoutMs),
				});
				text = await res.text();
			} catch (error) {
				// A refused connection, a reset or a timeout: status 0.
				throw new PlaneApiError(0, method, route, reasonOf(error));
			}
			// An expired bot token (10 h): drop it and retry once with a fresh one.
			if (res.status === 401 && attempt === 0) {
				opts.auth.invalidate();
				continue;
			}
			if (!res.ok && !allowed.includes(res.status))
				throw new PlaneApiError(res.status, method, route);
			let parsed: unknown = null;
			if (text !== '') {
				try {
					parsed = JSON.parse(text);
				} catch {
					// An allowed non-2xx (404 from a proxy page) may be HTML; a 2xx must be JSON.
					if (res.ok) throw new Error(`Plane ${method} ${route}: response is not JSON`);
				}
			}
			return { status: res.status, body: parsed };
		}
	};

	const listAll: PlaneHttp['listAll'] = async (route, query = {}) => {
		const out: Row[] = [];
		const seen = new Set<string>();
		let cursor: string | null = null;
		for (let page = 0; page < maxPages; page++) {
			const q: Record<string, string> = { ...query, per_page: String(pageSize) };
			if (cursor !== null) q.cursor = cursor;
			const res = await request('GET', route, { query: q });
			if (Array.isArray(res.body)) return [...out, ...res.body.filter(isRow)];
			if (!isRow(res.body) || !Array.isArray(res.body.results))
				throw new Error(`Plane GET ${route}: unexpected list shape`);
			out.push(...res.body.results.filter(isRow));
			if (res.body.next_page_results !== true) return out;
			const next = res.body.next_cursor;
			if (typeof next !== 'string' || next === '' || seen.has(next))
				throw new Error(`Plane GET ${route}: pagination does not advance`);
			seen.add(next);
			cursor = next;
		}
		throw new Error(`Plane GET ${route}: more than ${maxPages} pages`);
	};

	const upsert: PlaneHttp['upsert'] = async (route, body) => {
		const res = await request('POST', route, { body, allowed: [409] });
		return { id: str(res.body, 'id'), created: res.status !== 409 };
	};

	return { request, listAll, upsert };
}

export function str(row: unknown, key: string): string {
	const found = isRow(row) ? row[key] : undefined;
	if (typeof found !== 'string' || found === '')
		throw new Error(`Plane response: no string field "${key}"`);
	return found;
}

export function optStr(row: unknown, key: string): string | null {
	const found = isRow(row) ? row[key] : undefined;
	return typeof found === 'string' && found !== '' ? found : null;
}

/**
 * The ids a list field refers to, in order. Plane sends the same field (`assignees`, `labels`) as bare ids in a list and
 * as objects with an `id` in the answer for one work item (live answers, Commercial v4.1.0). An element without an id is
 * dropped; a missing field or one that is not a list is an empty list.
 */
export function refIds(row: unknown, key: string): string[] {
	const found = isRow(row) ? row[key] : undefined;
	if (!Array.isArray(found)) return [];
	return found
		.map((ref: unknown) => (typeof ref === 'string' && ref !== '' ? ref : optStr(ref, 'id')))
		.filter((id): id is string => id !== null);
}

/** A finite number, or a numeric string: a Plane instance (Commercial v3.3.0) sends a state's `sequence` as "15000". */
export function num(row: unknown, key: string): number {
	let found = isRow(row) ? row[key] : undefined;
	// Number('') is 0: a blank string is not a number.
	if (typeof found === 'string' && found.trim() !== '') found = Number(found);
	if (typeof found !== 'number' || !Number.isFinite(found))
		throw new Error(`Plane response: no number field "${key}"`);
	return found;
}
