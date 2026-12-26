// What the route files share: the shape of a route, a refusal, a list page.
import type { ItemRow } from '../rows.ts';
import type { PlaneServer } from '../server.ts';

/** The `:name` segments of every route. A handler reads only the ones its own path has. */
export type Params = Record<
	'project' | 'item' | 'comment' | 'module' | 'release' | 'run' | 'key',
	string
>;

export type Context = {
	server: PlaneServer;
	/** The `:name` segments of the path, decoded. A `:project` is known and open to the bot. */
	params: Params;
	query: URLSearchParams;
	/** Only the fields the route declares. */
	body: Record<string, unknown>;
};
export type Reply = { status: number; body?: unknown };
export type Route = {
	method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
	path: string;
	/** 'origin': the path starts at the Plane URL, not at the workspace API root. */
	base?: 'origin';
	query?: readonly string[];
	fields?: readonly string[];
	handle: (context: Context) => Reply | Promise<Reply>;
};

// «Community source» in the `Not recorded:` comments: github.com/makeplane/plane, branch preview at 6f14055, under
// apps/api/plane/. No recording or probe holds such a rule, and the deployed edition may differ.

/** A non-2xx answer of Plane. */
export class Refused extends Error {
	constructor(
		readonly status: number,
		readonly body: Record<string, unknown> = { error: 'refused' },
	) {
		super(`refused ${status}`);
	}
}

export const ok = (body: unknown): Reply => ({ status: 200, body });
export const created = (body: unknown): Reply => ({ status: 201, body });

export const PAGE_QUERY = ['per_page', 'cursor'] as const;

/**
 * Plane's page of a list; the cursor is `<per_page>:<page>:<is_prev>` (`Cursor` of Community source,
 * utils/paginator.py:24-32).
 */
export function page(query: URLSearchParams, rows: readonly unknown[]): Reply {
	const size = Number(query.get('per_page') ?? 1000);
	const index = Number(query.get('cursor')?.split(':')[1] ?? 0);
	const results = rows.slice(index * size, (index + 1) * size);
	return ok({
		results,
		next_cursor: `${size}:${index + 1}:0`,
		next_page_results: (index + 1) * size < rows.length,
		total_count: rows.length,
		count: results.length,
	});
}

/** A string field of a body; null when it is absent or of another type. */
export const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** The work item of the path; 404 when its project has no such item. */
export function itemOf({ server, params }: Context): ItemRow {
	const item = server.items.get(params.item);
	if (item === undefined || item.project !== params.project) throw new Refused(404);
	return item;
}

/** Plane looks for a duplicate before it writes and does not look again. */
export const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
