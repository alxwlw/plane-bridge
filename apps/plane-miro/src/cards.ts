// The card of a work item on a Miro board: what it shows, how it is put there and kept up to date, and when it is
// forgotten.
import { createHash } from 'node:crypto';

import { truncate } from '@alxwlw/plane-kit/html';
import type { Log } from '@alxwlw/plane-kit/log';
import { isRetryable } from '@alxwlw/plane-kit/queue';
import type { Database } from 'bun:sqlite';

import {
	type AppCardInput,
	MiroApiError,
	type MiroItem,
	MiroNotConnected,
	type Place,
} from './miro/rest.ts';
import type { StateSummary } from './plane/client.ts';
import type { SeenWorkItem, TenantRuntime, VisibleItem } from './runtime.ts';

/** Fill of the status field by Plane's state group (the card constraints of the project plan). */
const STATE_COLORS: Readonly<Record<string, string>> = {
	backlog: '#e6e6e6',
	unstarted: '#dbe4ff',
	started: '#fff3bf',
	completed: '#d3f9d8',
	cancelled: '#ffe3e3',
};
const TEXT_COLOR = '#1a1a1a';
const NONE = '—';
/** Plane's cap on a link title. */
const LINK_TITLE_MAX = 255;
const CARD_WIDTH = 320;
const DEFAULT_WIDTH = 200;
const GAP = 40;

/** What a card shows of an item; an event's snapshot and a read item both have it. */
export type CardItem = VisibleItem & {
	readonly sequenceId: number;
	readonly name: string;
	readonly stateId: string;
	readonly assignees: readonly string[];
};
export type Face = { key: string; name: string; state: StateSummary | null; assignees: string[] };
export type Spot = { boardId: string; boardName: string } &
	/** The card of this sticker: in its place, or beside it when the tenant keeps the source. */
	(
		| { sticker: MiroItem }
		/** Any card of the work item on the board; a new one goes beside this element, null: to the centre. */
		| { near: MiroItem | null }
	);
export type Put = { cardId: string; url: string; item: SeenWorkItem };

/** What a card says about an item; the viewer shows the same. */
export async function faceOf(rt: TenantRuntime, item: CardItem): Promise<Face> {
	const [key, state, assignees] = await Promise.all([
		rt.keyOf(item, item.sequenceId),
		rt.state(item, item.stateId),
		rt.memberNames(item.assignees),
	]);
	return { key, name: item.name, state, assignees };
}

async function cardFor(rt: TenantRuntime, item: CardItem): Promise<AppCardInput> {
	const { key, name, state, assignees } = await faceOf(rt, item);
	const fill = state === null ? undefined : STATE_COLORS[state.group];
	return {
		title: `${key} ${name}`,
		status: 'connected',
		fields: [
			state === null
				? { value: NONE }
				: fill === undefined
					? { value: state.name }
					: { value: state.name, fillColor: fill, textColor: TEXT_COLOR },
			{ value: assignees.length === 0 ? NONE : assignees.join(', ') },
		],
	};
}

/** sha256 hex of the card as sent: a change of any field changes it. */
function fieldsHash(card: AppCardInput): string {
	return createHash('sha256').update(JSON.stringify(card)).digest('hex');
}

/** A link that opens the board scrolled to the item. */
function boardLink(boardId: string, itemId: string): string {
	return `https://miro.com/app/board/${boardId}/?moveToWidget=${itemId}`;
}

/** 'Miro: <board>' or 'Miro: <board> / <frame title>' when frameId names a frame with a title. */
async function linkTitle(
	rt: TenantRuntime,
	boardId: string,
	boardName: string,
	frameId: string | null,
): Promise<string> {
	const frame = frameId === null ? null : await rt.miro.getFrameTitle(boardId, frameId);
	const title =
		frame === null || frame === '' ? `Miro: ${boardName}` : `Miro: ${boardName} / ${frame}`;
	return truncate(title, LINK_TITLE_MAX);
}

/** To the right of the element: x + (width ?? 200) / 2 + 40 + CARD_WIDTH / 2, same y and parent. */
function besidePlace(item: MiroItem): Place {
	return {
		x: item.x + (item.width ?? DEFAULT_WIDTH) / 2 + GAP + CARD_WIDTH / 2,
		y: item.y,
		parentId: item.parentId,
	};
}

/** Where a new card goes. */
function placeOf(spot: Spot, keepSource: boolean): Place {
	if ('near' in spot)
		return spot.near === null ? { x: 0, y: 0, parentId: null } : besidePlace(spot.near);
	const { x, y, parentId } = spot.sticker;
	return keepSource ? besidePlace(spot.sticker) : { x, y, parentId };
}

/**
 * Runs `run` for every target, so that a failure on one board does not cost the others their turn. A retryable error
 * is remembered and the first one is thrown after the rest were tried; `refused` logs a target Miro turned down for
 * good; without a Miro token the run ends with one log line; anything else propagates at once.
 */
export async function eachBoard<T>(
	rt: TenantRuntime,
	targets: readonly T[],
	run: (target: T) => Promise<void>,
	refused: (target: T, status: number) => void,
	log: Log,
): Promise<void> {
	let failed: { error: unknown } | undefined;
	for (const target of targets) {
		try {
			await run(target);
		} catch (error) {
			if (error instanceof MiroNotConnected) {
				log({ event: 'miro.not_connected', level: 'error', tenant: rt.tenant.id });
				return;
			}
			if (isRetryable(error)) failed ??= { error };
			else if (error instanceof MiroApiError) refused(target, error.status);
			else throw error;
		}
	}
	if (failed !== undefined) throw failed.error;
}

type Row = { board_id: string; card_id: string; fields_hash: string | null };

/** The cards the service has put on the boards, by work item. */
export class Cards {
	readonly #db: Database;

	/** Creates its table on the connection of the store, where `sources` exists already. */
	constructor(db: Database) {
		this.#db = db;
		db.run(
			`CREATE TABLE IF NOT EXISTS cards (
				board_id TEXT NOT NULL,
				card_id TEXT NOT NULL,
				tenant TEXT NOT NULL,
				work_item_id TEXT NOT NULL,
				project_id TEXT NOT NULL,
				fields_hash TEXT,
				item_id TEXT,
				PRIMARY KEY (board_id, card_id)
			)`,
		);
		db.run('CREATE INDEX IF NOT EXISTS cards_by_item ON cards (tenant, work_item_id)');
		// `item_id` is the sticker the card was put for; NULL: put for a link to the board.
		const columns = db.query<{ name: string }, []>('PRAGMA table_info(cards)').all();
		if (!columns.some((c) => c.name === 'item_id'))
			db.run('ALTER TABLE cards ADD COLUMN item_id TEXT');
		// The former image records it as `sources.card_id`: taken over on every open, so also after a rollback to it.
		db.run(
			`UPDATE cards SET item_id = (
				SELECT s.item_id FROM sources s
				WHERE s.tenant = cards.tenant AND s.board_id = cards.board_id
					AND s.card_id = cards.card_id AND s.work_item_id = cards.work_item_id
			) WHERE item_id IS NULL`,
		);
	}

	/**
	 * The work item's card is on the board, alive, and shows the item as Plane has it after the card was there; the
	 * item links to it. null: the item vanished meanwhile. Errors of Miro and Plane come out as they are.
	 */
	async put(rt: TenantRuntime, item: SeenWorkItem, spot: Spot, log: Log): Promise<Put | null> {
		const { boardId, boardName } = spot;
		const card = await cardFor(rt, item);
		const cardId =
			(await this.#recorded(rt, item.id, spot, card, log)) ??
			(await this.#place(rt, item, spot, card));
		const url = boardLink(boardId, cardId);
		const beside = 'sticker' in spot ? spot.sticker : spot.near;
		const frameId = beside === null ? null : beside.type === 'frame' ? beside.id : beside.parentId;
		const title = await linkTitle(rt, boardId, boardName, frameId);
		await rt.plane.createLink(item, { url, title });
		// A sync of a change that landed while the card was being made found no row to update.
		const fresh = await rt.read(item, item.id);
		if (fresh === null) return null;
		// Plane has just shown the item in this project. The rows may hold a former one: an event about its transfer that
		// was lost, or that came before the row of a card then being placed.
		this.moved(rt.tenant.id, fresh.id, fresh.projectId);
		const shown = await cardFor(rt, fresh);
		const hash = fieldsHash(shown);
		// compared with the row, not with what was written above: a sync may have written the card since
		const row = this.#db
			.query<{ fields_hash: string | null }, [string, string]>(
				'SELECT fields_hash FROM cards WHERE board_id = ? AND card_id = ?',
			)
			.get(boardId, cardId);
		// No row: the card was forgotten meanwhile (retired, or found gone by a sync), and a write would bring a
		// retired one back. Otherwise the write tells whether it was deleted on the board in the meantime.
		if (
			row === null ||
			(row.fields_hash !== hash && !(await this.#write(rt, boardId, cardId, shown, hash, log)))
		)
			// the next put places a new card
			throw new MiroApiError(404, 'PATCH', `/v2/boards/{board}/app_cards/${cardId}`);
		return { cardId, url, item: fresh };
	}

	/** A change of the item: its cards on every board; a card unchanged since the last write is skipped. */
	async refresh(rt: TenantRuntime, item: CardItem, log: Log): Promise<void> {
		const rows = this.#rows(rt.tenant.id, item.id);
		if (rows.length === 0) return;
		const card = await cardFor(rt, item);
		const hash = fieldsHash(card);
		await eachBoard(
			rt,
			rows,
			async ({ board_id: boardId, card_id: cardId, fields_hash: written }) => {
				if (written !== hash) await this.#write(rt, boardId, cardId, card, hash, log);
			},
			(row, status) => updateFailed(rt, row, status, log),
			log,
		);
	}

	/** The item is gone from Plane: its cards turn `disabled` and are forgotten. */
	async retire(rt: TenantRuntime, workItemId: string, log: Log): Promise<void> {
		await eachBoard(
			rt,
			this.#rows(rt.tenant.id, workItemId),
			async ({ board_id: boardId, card_id: cardId }) => {
				await rt.miro.updateAppCard(boardId, cardId, { status: 'disabled' });
				this.#forget(boardId, cardId);
			},
			(row, status) => {
				updateFailed(rt, row, status, log);
				// the item is gone, a retry cannot help
				this.#forget(row.board_id, row.card_id);
			},
			log,
		);
	}

	/**
	 * The item lives in this project now: every card of it records that one. Returns how many cards there are.
	 * Asks Miro nothing.
	 */
	moved(tenant: string, workItemId: string, projectId: string): number {
		return this.#db
			.query('UPDATE cards SET project_id = ? WHERE tenant = ? AND work_item_id = ?')
			.run(projectId, tenant, workItemId).changes;
	}

	/** Whose card it is; null: not a card of the tenant. */
	owner(
		tenant: string,
		boardId: string,
		cardId: string,
	): { workItemId: string; projectId: string } | null {
		const row = this.#db
			.query<{ work_item_id: string; project_id: string }, [string, string, string]>(
				'SELECT work_item_id, project_id FROM cards WHERE tenant = ? AND board_id = ? AND card_id = ?',
			)
			.get(tenant, boardId, cardId);
		return row ? { workItemId: row.work_item_id, projectId: row.project_id } : null;
	}

	/**
	 * The first card on record for the spot that Miro still has, brought up to `card` whatever its hash says: the write
	 * is what tells that the card is alive. The dead ones before it are forgotten. null: none is left.
	 */
	async #recorded(
		rt: TenantRuntime,
		workItemId: string,
		spot: Spot,
		card: AppCardInput,
		log: Log,
	): Promise<string | null> {
		const sticker = 'sticker' in spot ? spot.sticker.id : null;
		const rows = this.#db
			.query<{ card_id: string }, [string, string, string, string | null, string | null]>(
				`SELECT card_id FROM cards
				WHERE tenant = ? AND work_item_id = ? AND board_id = ? AND (? IS NULL OR item_id = ?)
				ORDER BY card_id`,
			)
			.all(rt.tenant.id, workItemId, spot.boardId, sticker, sticker);
		const hash = fieldsHash(card);
		for (const { card_id: cardId } of rows)
			if (await this.#write(rt, spot.boardId, cardId, card, hash, log)) return cardId;
		return null;
	}

	/** A new card and its row; the hash of the row is the card's. */
	async #place(
		rt: TenantRuntime,
		item: SeenWorkItem,
		spot: Spot,
		card: AppCardInput,
	): Promise<string> {
		const place = placeOf(spot, rt.tenant.keepSource);
		const cardId = await rt.miro.createAppCard(spot.boardId, card, place);
		// The sticker goes in with the row, before anything that can fail: a retry takes this card.
		this.#db
			.query(
				`INSERT OR REPLACE INTO cards (board_id, card_id, tenant, work_item_id, project_id, fields_hash, item_id)
				VALUES (?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				spot.boardId,
				cardId,
				rt.tenant.id,
				item.id,
				item.projectId,
				fieldsHash(card),
				'sticker' in spot ? spot.sticker.id : null,
			);
		return cardId;
	}

	/** Writes the card and its hash; false: it is no longer on the board, and its row is gone with it. */
	async #write(
		rt: TenantRuntime,
		boardId: string,
		cardId: string,
		card: AppCardInput,
		hash: string,
		log: Log,
	): Promise<boolean> {
		if ((await rt.miro.updateAppCard(boardId, cardId, card)) === 'gone') {
			this.#forget(boardId, cardId);
			log({ event: 'card.gone', tenant: rt.tenant.id, boardId, cardId });
			return false;
		}
		this.#db
			.query('UPDATE cards SET fields_hash = ? WHERE board_id = ? AND card_id = ?')
			.run(hash, boardId, cardId);
		return true;
	}

	/** Every card of a work item, ordered by board then card. */
	#rows(tenant: string, workItemId: string): Row[] {
		return this.#db
			.query<Row, [string, string]>(
				`SELECT board_id, card_id, fields_hash FROM cards
				WHERE tenant = ? AND work_item_id = ? ORDER BY board_id, card_id`,
			)
			.all(tenant, workItemId);
	}

	#forget(boardId: string, cardId: string): void {
		this.#db.query('DELETE FROM cards WHERE board_id = ? AND card_id = ?').run(boardId, cardId);
	}
}

function updateFailed(rt: TenantRuntime, row: Row, status: number, log: Log): void {
	log({
		event: 'card.update_failed',
		level: 'error',
		tenant: rt.tenant.id,
		boardId: row.board_id,
		cardId: row.card_id,
		status,
	});
}
