import { commentIds } from '@alxwlw/plane-kit/comment-id';
import { esc, plainText, truncate } from '@alxwlw/plane-kit/html';
import type { Log } from '@alxwlw/plane-kit/log';
import { ttl } from '@alxwlw/plane-kit/ttl';

import type { Put } from './cards.ts';
import { type Messages, messages } from './i18n.ts';
import { type Connector, MiroApiError, type MiroItem, MiroNotConnected } from './miro/rest.ts';
import { embedBlock } from './plane/embed.ts';
import type { SeenWorkItem, TenantRuntime, VisibleProject } from './runtime.ts';
import type { Store } from './store.ts';

/** Item types that carry text a work item can be made of. */
export const CONVERTIBLE: readonly string[] = ['sticky_note', 'card', 'shape', 'text'];
/** Only these two have tags in Miro. */
const TAGGED: readonly string[] = ['sticky_note', 'card'];
export const MAX_ITEMS = 50;
const NAME_MAX = 255;
const SOURCE = 'miro';

/**
 * `board_no_access`: Miro answered 403 while the card was being put — probe: a Free board beyond the team's three is
 * view-only, `insufficientPermissions`. `already_linked`: the sticker is a source of another work item, or its external id
 * belongs to an item Plane hides from reads (archived, draft, triage). `not_found`: no such sticker; the bind target
 * does not exist or is in another project; or the work item vanished before the re-read after the card.
 * `miro_failed` also covers a card deleted on the board while the item was converted (the retry places a new one).
 * `unknown_project`: the tenant hides the project of the sticker's recorded work item, or the one the request names
 * where that one is used — the request-level answer to a hidden project, given per item.
 */
export type ItemError =
	| 'not_found'
	| 'unsupported_type'
	| 'empty_text'
	| 'already_linked'
	| 'unknown_project'
	| 'board_no_access'
	| 'plane_failed'
	| 'miro_failed';
export type ItemResult =
	| { itemId: string; ok: true; key: string; cardId: string }
	| { itemId: string; ok: false; error: ItemError };
export type ConvertRequest = {
	boardId: string;
	boardName: string;
	projectId: string;
	author: string;
	itemIds: readonly string[];
};
export type BindRequest = {
	boardId: string;
	boardName: string;
	itemId: string;
	workItemId: string;
	projectId: string;
	author: string;
};

/** One item's failure. `detail` is the cause's message (client errors carry method, route and status, never a body). */
class ItemFailure extends Error {
	override name = 'ItemFailure';
	readonly detail: string | undefined;

	constructor(
		readonly code: ItemError,
		cause?: unknown,
	) {
		super(code);
		this.detail = cause instanceof Error ? cause.message : undefined;
	}
}

const plane = async <T>(run: () => Promise<T>): Promise<T> => {
	try {
		return await run();
	} catch (error) {
		throw new ItemFailure('plane_failed', error);
	}
};

/** MiroNotConnected is not an item's fault: it passes through and ends the request. */
const miro = async <T>(run: () => Promise<T>): Promise<T> => {
	try {
		return await run();
	} catch (error) {
		if (error instanceof MiroNotConnected) throw error;
		throw new ItemFailure('miro_failed', error);
	}
};

type Mode =
	| { kind: 'convert'; projectId: string }
	| { kind: 'bind'; projectId: string; workItemId: string };
type Ctx = {
	rt: TenantRuntime;
	store: Store;
	log: Log;
	boardId: string;
	boardName: string;
	author: string;
	/** The board's connectors, listed once per request (a failed listing is retried by the next item). */
	connectors: () => Promise<Connector[]>;
};

/** Runs `run` after every earlier call with the same key has settled, so a double click cannot make two cards. */
const tails = new Map<string, Promise<void>>();
function exclusive<T>(key: string, run: () => Promise<T>): Promise<T> {
	const previous = tails.get(key) ?? Promise.resolve();
	const result = previous.then(run);
	const tail = result.then(
		() => undefined,
		() => undefined,
	);
	tails.set(key, tail);
	void tail.then(() => {
		if (tails.get(key) === tail) tails.delete(key);
	});
	return result;
}

/** Items with a conversion running or queued; empty when idle. */
export const lockedItems = (): number => tails.size;

function ctxOf(
	rt: TenantRuntime,
	store: Store,
	log: Log,
	req: { boardId: string; boardName: string; author: string },
): Ctx {
	return {
		rt,
		store,
		log,
		boardId: req.boardId,
		boardName: req.boardName,
		author: req.author,
		connectors: ttl(() => rt.miro.listConnectors(req.boardId), Number.POSITIVE_INFINITY),
	};
}

export async function convertItems(
	rt: TenantRuntime,
	store: Store,
	req: ConvertRequest,
	log: Log,
): Promise<ItemResult[]> {
	const ctx = ctxOf(rt, store, log, req);
	const out: ItemResult[] = [];
	for (const itemId of req.itemIds)
		out.push(await processItem(ctx, itemId, { kind: 'convert', projectId: req.projectId }));
	return out;
}

export function bindItem(
	rt: TenantRuntime,
	store: Store,
	req: BindRequest,
	log: Log,
): Promise<ItemResult> {
	return processItem(ctxOf(rt, store, log, req), req.itemId, {
		kind: 'bind',
		projectId: req.projectId,
		workItemId: req.workItemId,
	});
}

async function processItem(ctx: Ctx, itemId: string, mode: Mode): Promise<ItemResult> {
	const { rt, boardId } = ctx;
	const where = { tenant: rt.tenant.id, board: boardId, item: itemId };
	try {
		const done = await exclusive(`${where.tenant}\n${boardId}\n${itemId}`, () =>
			attempt(ctx, itemId, mode),
		);
		ctx.log({ event: 'convert.item', ...where, ok: true, key: done.key });
		return { itemId, ok: true, ...done };
	} catch (error) {
		if (!(error instanceof ItemFailure)) throw error;
		ctx.log({
			event: 'convert.item',
			...where,
			ok: false,
			error: error.code,
			...(error.detail === undefined ? {} : { detail: error.detail }),
		});
		return { itemId, ok: false, error: error.code };
	}
}

/**
 * The steps of one item in order. A repeat reuses the work item and the comment; the card is written on every run
 * (updated, or put anew when gone), and the link and the Embed block are added once per card URL.
 */
async function attempt(
	ctx: Ctx,
	itemId: string,
	mode: Mode,
): Promise<{ key: string; cardId: string }> {
	const { rt, boardId } = ctx;
	const tenant = rt.tenant;

	// 1. The item.
	const item = await miro(() => rt.miro.getItem(boardId, itemId));
	if (item === null) throw new ItemFailure('not_found');
	if (!CONVERTIBLE.includes(item.type)) throw new ItemFailure('unsupported_type');
	const text = plainText(item.html);
	if (mode.kind === 'convert' && text === '') throw new ItemFailure('empty_text');
	const lines = text === '' ? [] : text.split('\n');

	// 2. The work item: the recorded source, a bound one, or a new one.
	const { workItem, key } = await resolveWorkItem(ctx, itemId, item, lines, mode);
	const workItemId = workItem.id;

	// 3. The sticker's card and the link to it in the work item.
	const { cardId, url, item: fresh } = await putCard(ctx, workItem, item);

	// 4. The Embed block, once per URL.
	if (tenant.embed) {
		const html = fresh.descriptionHtml ?? '';
		if (!html.includes(url))
			await plane(() => rt.plane.updateDescription(workItem, html + embedBlock(url)));
	}

	// 5. Binding only: the sticker's text becomes a comment, once per sticker and work item.
	if (mode.kind === 'bind' && lines.length > 0) {
		const { externalId, known } = commentIds(workItemId, `${boardId}:${itemId}`);
		const found = await plane(() => rt.plane.findCommentByExternalId(workItem, SOURCE, known));
		if (found === null)
			await plane(() =>
				rt.plane.createComment(workItem, {
					comment_html: `<p>${messages(tenant.locale).fromBoardByHtml(ctx.author)}</p>${paragraphs(lines)}`,
					external_source: SOURCE,
					external_id: externalId,
				}),
			);
	}

	// 6. Without keepSource the arrows move to the card and the sticker goes, last.
	if (!tenant.keepSource) {
		for (const c of await miro(ctx.connectors)) {
			if (c.startItemId === itemId)
				await miro(() => rt.miro.reattachConnector(boardId, c.id, 'start', cardId));
			if (c.endItemId === itemId)
				await miro(() => rt.miro.reattachConnector(boardId, c.id, 'end', cardId));
		}
		await miro(() => rt.miro.deleteItem(boardId, itemId));
	}
	return { key, cardId };
}

/** `Cards.put` for the sticker; the side that failed is told by the class of the error. */
async function putCard(ctx: Ctx, workItem: SeenWorkItem, sticker: MiroItem): Promise<Put> {
	const { rt, store, boardId, boardName } = ctx;
	let done: Put | null;
	try {
		done = await store.cards.put(rt, workItem, { boardId, boardName, sticker }, ctx.log);
	} catch (error) {
		if (error instanceof MiroNotConnected) throw error;
		if (!(error instanceof MiroApiError)) throw new ItemFailure('plane_failed', error);
		throw new ItemFailure(error.status === 403 ? 'board_no_access' : 'miro_failed', error);
	}
	if (done === null) throw new ItemFailure('not_found');
	return done;
}

type Resolved = { workItem: SeenWorkItem; key: string };

/**
 * The work item of a sticker. A recorded source wins, in its own project whatever the request names. When its
 * item reads as missing, a create in that project tells deleted (created: the source is overwritten) from hidden
 * (409 on the recorded id: already_linked, the source kept). Otherwise the item
 * is bound (bind) or created (convert): the source is recorded the moment Plane confirms the create, before any
 * read that can fail, so a retry cannot create a second item in another project. A source whose key is empty
 * gets its key computed. A hidden project, recorded or named by the request, is refused before Plane is asked
 * about it.
 */
async function resolveWorkItem(
	ctx: Ctx,
	itemId: string,
	item: MiroItem,
	lines: readonly string[],
	mode: Mode,
): Promise<Resolved> {
	const { rt, store, boardId } = ctx;
	const tenantId = rt.tenant.id;
	const open = (projectId: string): VisibleProject => {
		const project = rt.project(projectId);
		if (project === null) throw new ItemFailure('unknown_project');
		return project;
	};
	const recordKey = async (workItem: SeenWorkItem): Promise<string> => {
		const key = await plane(() => rt.keyOf(workItem, workItem.sequenceId));
		store.putSource(tenantId, boardId, itemId, {
			workItemId: workItem.id,
			projectId: workItem.projectId,
			key,
		});
		return key;
	};

	const recorded = store.getSource(tenantId, boardId, itemId);
	// A project hidden after the sticker was converted: its item is not read, and no card or link is made for it.
	const source = recorded === null ? null : { ...recorded, project: open(recorded.projectId) };
	if (source !== null && mode.kind === 'bind' && mode.workItemId !== source.workItemId)
		throw new ItemFailure('already_linked');
	if (source !== null) {
		const live = await plane(() => rt.read(source.project, source.workItemId));
		if (live !== null) {
			if (source.key !== '') return { workItem: live, key: source.key };
			return { workItem: live, key: await recordKey(live) };
		}
	}

	if (mode.kind === 'bind') {
		const named = open(mode.projectId);
		const target = await plane(() => rt.read(named, mode.workItemId));
		if (target === null) throw new ItemFailure('not_found');
		return { workItem: target, key: await recordKey(target) };
	}
	// A recorded source whose item reads as missing stays in its project: Plane's external-id conflict is per
	// project, and an archived item must answer 409 there instead of getting a twin elsewhere.
	const project = source?.project ?? open(mode.projectId);
	const tags = TAGGED.includes(item.type)
		? await miro(() => rt.miro.getItemTags(boardId, itemId))
		: [];
	const created = await plane(() =>
		rt.plane.createWorkItem(project, {
			name: truncate(lines[0] as string, NAME_MAX),
			description_html: descriptionOf(messages(rt.tenant.locale), lines, tags, ctx.author),
			external_source: SOURCE,
			external_id: `${boardId}:${itemId}`,
		}),
	);
	if (created.created)
		store.putSource(tenantId, boardId, itemId, {
			workItemId: created.id,
			projectId: project.projectId,
			key: '',
		});
	// The 409 names the recorded item: it is hidden, not gone. Decided by the 409's id, not by a second read,
	// which can see the item again after an un-archive in between; the source stays as it is.
	if (!created.created && created.id === recorded?.workItemId)
		throw new ItemFailure('already_linked');
	const workItem = await plane(() => rt.read(project, created.id));
	// null after a 409: the external id belongs to an item Plane hides from reads (archived, draft, triage); when
	// that is the recorded item, the source stays as it is
	if (workItem === null) throw new ItemFailure('already_linked');
	return { workItem, key: await recordKey(workItem) };
}

const paragraphs = (lines: readonly string[]): string =>
	lines.map((line) => `<p>${esc(line)}</p>`).join('');

function descriptionOf(
	m: Messages,
	lines: readonly string[],
	tags: readonly string[],
	author: string,
): string {
	return (
		paragraphs(lines) +
		(tags.length === 0 ? '' : `<p>${m.miroTagsHtml(tags.join(', '))}</p>`) +
		`<p>${m.fromBoardHtml(author)}</p>`
	);
}
