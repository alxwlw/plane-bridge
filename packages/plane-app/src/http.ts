import type { Fetch, PlaneAuth } from './auth.ts';

export type Row = Record<string, unknown>;

export const isRow = (value: unknown): value is Row =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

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
	) {
		super(`Plane ${method} ${path} → ${status}`);
	}
}

export type PlaneHttp = {
	request: (
		method: string,
		path: string,
		opts?: { query?: Record<string, string>; body?: unknown; allowed?: readonly number[] },
	) => Promise<{ status: number; body: unknown }>;
	/** All pages of a list endpoint; a bare array is the whole list. */
	listAll: (path: string, query?: Record<string, string>) => Promise<Row[]>;
};

export function planeHttp(opts: {
	planeUrl: string;
	workspace: string;
	auth: PlaneAuth;
	/** Every attempt waits here first (the package does not depend on plane-kit, so the caller passes it). */
	limiter: { acquire: () => Promise<void> };
	fetch?: Fetch;
	timeoutMs?: number;
	pageSize?: number;
	maxPages?: number;
}): PlaneHttp {
	const root = `${opts.planeUrl.replace(/\/+$/, '')}/api/v1/workspaces/${encodeURIComponent(opts.workspace)}`;
	const doFetch: Fetch = opts.fetch ?? ((input, init) => fetch(input, init));
	const timeoutMs = opts.timeoutMs ?? 10_000;
	const pageSize = opts.pageSize ?? 100;
	const maxPages = opts.maxPages ?? 50;

	const request: PlaneHttp['request'] = async (method, path, o = {}) => {
		const allowed = o.allowed ?? [];
		const qs = o.query === undefined ? '' : new URLSearchParams(o.query).toString();
		const url = `${root}${path}${qs === '' ? '' : `?${qs}`}`;
		for (let attempt = 0; ; attempt++) {
			// Waiting for a slot happens before the per-call timeout starts: a queued request never times out unsent.
			await opts.limiter.acquire();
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
			} catch {
				// A refused connection, a reset or a timeout: status 0.
				throw new PlaneApiError(0, method, path);
			}
			// An expired bot token (10 h): drop it and retry once with a fresh one.
			if (res.status === 401 && attempt === 0) {
				opts.auth.invalidate();
				continue;
			}
			if (!res.ok && !allowed.includes(res.status))
				throw new PlaneApiError(res.status, method, path);
			let parsed: unknown = null;
			if (text !== '') {
				try {
					parsed = JSON.parse(text);
				} catch {
					// An allowed non-2xx (404 from a proxy page) may be HTML; a 2xx must be JSON.
					if (res.ok) throw new Error(`Plane ${method} ${path}: response is not JSON`);
				}
			}
			return { status: res.status, body: parsed };
		}
	};

	const listAll: PlaneHttp['listAll'] = async (path, query = {}) => {
		const out: Row[] = [];
		const seen = new Set<string>();
		let cursor: string | null = null;
		for (let page = 0; page < maxPages; page++) {
			const q: Record<string, string> = { ...query, per_page: String(pageSize) };
			if (cursor !== null) q.cursor = cursor;
			const res = await request('GET', path, { query: q });
			if (Array.isArray(res.body)) return [...out, ...res.body.filter(isRow)];
			if (!isRow(res.body) || !Array.isArray(res.body.results))
				throw new Error(`Plane GET ${path}: unexpected list shape`);
			out.push(...res.body.results.filter(isRow));
			if (res.body.next_page_results !== true) return out;
			const next = res.body.next_cursor;
			if (typeof next !== 'string' || next === '' || seen.has(next))
				throw new Error(`Plane GET ${path}: pagination does not advance`);
			seen.add(next);
			cursor = next;
		}
		throw new Error(`Plane GET ${path}: more than ${maxPages} pages`);
	};

	return { request, listAll };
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
