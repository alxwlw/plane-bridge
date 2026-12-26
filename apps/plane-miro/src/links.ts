import type { Log } from '@alxwlw/plane-kit/log';

import { eachBoard } from './cards.ts';
import { findMiroLinks, type MiroLink } from './miro/link.ts';
import type { PlaneEvent } from './plane/webhook.ts';
import type { SeenWorkItem, TenantRuntime } from './runtime.ts';
import type { Store } from './store.ts';

type Commented = Extract<PlaneEvent, { kind: 'comment.created' }>;
type Linked = Extract<PlaneEvent, { kind: 'link.created' }>;

/** Shared checks of both events; the work item of the event, or null when nothing is to be done. */
async function eligible(
	rt: TenantRuntime,
	event: Commented | Linked,
	links: readonly MiroLink[],
): Promise<SeenWorkItem | null> {
	// The bot's own links come back as events with the bot as actor.
	if (event.actorId === (await rt.plane.botUserId())) return null;
	const project = rt.project(event.projectId);
	if (project === null) return null;
	if (links.length === 0) return null;
	return rt.read(project, event.workItemId);
}

async function placeAll(
	rt: TenantRuntime,
	store: Store,
	event: Commented | Linked,
	links: readonly MiroLink[],
	log: Log,
): Promise<void> {
	const workItem = await eligible(rt, event, links);
	if (workItem === null) return;
	// The boards already placed are idempotent on the retry of a retryable failure.
	await eachBoard(
		rt,
		links,
		(link) => placeCardForLink(rt, store, workItem, link, log),
		(link, status) =>
			log({
				event: 'link.card_failed',
				level: 'error',
				tenant: rt.tenant.id,
				boardId: link.boardId,
				status,
			}),
		log,
	);
}

export function handleCommentLinks(
	rt: TenantRuntime,
	store: Store,
	event: Commented,
	log: Log,
): Promise<void> {
	return placeAll(
		rt,
		store,
		event,
		event.commentHtml === null ? [] : findMiroLinks(event.commentHtml),
		log,
	);
}

/** A link added to the work item's «Links» field (probe: the app webhook carries it). */
export function handleLinkCreated(
	rt: TenantRuntime,
	store: Store,
	event: Linked,
	log: Log,
): Promise<void> {
	return placeAll(rt, store, event, findMiroLinks(event.url), log);
}

/**
 * One board link → one card of the work item on that board. A card already there is not duplicated, but it is
 * brought up to date and its link is ensured: a retry after a failed createLink must not end on «card exists» with
 * no link. A board of another Miro team (or one whose reply names no team) gets nothing, only a log line.
 */
async function placeCardForLink(
	rt: TenantRuntime,
	store: Store,
	workItem: SeenWorkItem,
	link: MiroLink,
	log: Log,
): Promise<void> {
	const { boardId } = link;
	const board = await rt.miro.getBoard(boardId);
	if (board === null) {
		log({ event: 'link.board_no_access', level: 'warn', tenant: rt.tenant.id, boardId });
		return;
	}
	// Probe: another team's public board answers 200 too; a card there would carry the item out of the tenant.
	if (board.teamId !== rt.tenant.miroTeamId) {
		log({ event: 'link.board_other_team', level: 'warn', tenant: rt.tenant.id, boardId });
		return;
	}
	const near = link.itemId === null ? null : await rt.miro.getItem(boardId, link.itemId);
	const spot = { boardId, boardName: board.name, near };
	const done = await store.cards.put(rt, workItem, spot, log);
	// null: the work item vanished while its card was being placed
	if (done !== null)
		log({ event: 'link.card_placed', tenant: rt.tenant.id, boardId, cardId: done.cardId });
}
