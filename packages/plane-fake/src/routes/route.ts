// What the route files share: the shape of a route, a refusal, a list page.
import type { ItemRow, MemberRow } from '../rows.ts';
import type { PlaneServer } from '../server.ts';

/** The `:name` segments of every route. A handler reads only the ones its own path has. */
export type Params = Record<
	'project' | 'item' | 'comment' | 'module' | 'release' | 'run' | 'key' | 'collection',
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
	/** The fields an object in the body may have, by the name of the field that holds it. */
	inside?: Readonly<Record<string, readonly string[]>>;
	handle: (context: Context) => Reply | Promise<Reply>;
};

// Where a rule comes from. «Recorded in '<scenario>'»: the recording of that scenario holds it. «Read»: a request to the
// live Commercial v4.1.0, 2026-12-26, that no recording holds. «Community source» in the `Not recorded:` comments:
// github.com/makeplane/plane, branch preview at 6f14055, under apps/api/plane/; no recording or probe holds such a rule,
// and the deployed edition may differ.

/** A non-2xx answer of Plane. */
export class Refused extends Error {
	readonly body: Record<string, unknown>;

	/**
	 * `more`: the fields beside the message. `message`: the fields that say what is wrong, when they are not the usual
	 * one. The message of a 403 is `detail` (recorded in 'an unknown project is refused'), that of a 400, a 404 and a 409
	 * is `error` (recorded in 'a repeated link exists', 'a work item is read by key', 'a label is made once').
	 */
	constructor(
		readonly status: number,
		more: Record<string, unknown> = {},
		message: Record<string, unknown> = { [status === 403 ? 'detail' : 'error']: 'refused' },
	) {
		super(`refused ${status}`);
		this.body = { ...message, ...more };
	}
}

export const ok = (body: unknown): Reply => ({ status: 200, body });
export const created = (body: unknown): Reply => ({ status: 201, body });

export const PAGE_QUERY = ['per_page', 'cursor'] as const;

/**
 * Plane's page of a list. Not recorded: a request for a further page, for a recording joins the pages; the cursor is
 * `<per_page>:<page>:<is_prev>` (`Cursor` of Community source, utils/paginator.py:24-32).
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

/**
 * A member as Plane shows one: the picture is in `avatar_url`, `avatar` is empty (recorded in 'members are listed').
 * Not recorded: `avatar_url` is null without a picture (Community source, db/models/user.py:143-151).
 * `is_bot` is in the list of members only (recorded in 'members are listed' and 'a work item is read by id').
 */
export const person = ({ is_bot: _bot, ...row }: MemberRow) => ({ ...row, avatar: '' });

/** A string field of a body; null when it is absent or of another type. */
export const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/**
 * The work item of the path, for a new comment, which is 201 through a former project of it too and stays there.
 * Not recorded: that it is (measured by hand on Commercial v4.2.1, 2026-12-29).
 * One the project never had is 403 as in `itemOf`.
 */
export function itemThrough({ server, params }: Context): ItemRow {
	const item = server.items.get(params.item);
	if (
		item === undefined ||
		(item.project !== params.project && !server.wasIn(item.id, params.project))
	)
		throw new Refused(403);
	return item;
}

/**
 * The work item of the path, for the lists of its comments and links. A project it was transferred out of is 403, unless
 * it had read the item by id before: then the lists answer 200 with what was not taken along.
 * Not recorded: both (measured by hand on Commercial v4.2.1, 2026-12-29). A live Plane kept answering 200 for about
 * five minutes counted from that read and then 403; the fake has no such limit.
 */
export function listedThrough(context: Context): ItemRow {
	const item = itemThrough(context);
	const { project } = context.params;
	if (item.project !== project && !context.server.readBefore(item.id, project))
		throw new Refused(403);
	return item;
}

/**
 * The work item of the path. Through a project it was transferred out of it is 403, or 404 when that project had read
 * it by id before (see `listedThrough`).
 * Not recorded: that for its read (measured by hand on Commercial v4.2.1, 2026-12-29); the same on every other route
 * that comes here is taken from the read, and nobody measured it (its edit was seen only as 404).
 * One the project does not have is 403, whether another project has it, it is deleted or none
 * does (recorded in 'an unknown, an archived and a deleted work item are not shown by id'), and so are its comments
 * (recorded in 'an unknown work item has no list of comments') and an edit of it (recorded in 'the description of a work
 * item is replaced'). Read: the same for an archived one of another project.
 * Not recorded: the same on the other routes under a work item, taken from those three.
 * Not recorded: an archived work item of the project is let through, so its comments, links and relations answer as
 * those of an open one (Community source, api/views/issue.py:1182,1464,1558,2588: they look it up in `Issue.objects`,
 * which keeps an archived one).
 */
export function itemOf(context: Context): ItemRow {
	const item = listedThrough(context);
	if (item.project !== context.params.project) throw new Refused(404);
	return item;
}

/** Plane looks for a duplicate before it writes and does not look again. */
export const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
