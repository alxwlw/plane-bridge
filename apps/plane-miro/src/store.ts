// Adapted from apps/plane-discord/src/store.ts.
import { Deliveries } from '@alxwlw/plane-app/webhook';
import { Database } from 'bun:sqlite';

import { Cards } from './cards.ts';

export type SourceRow = {
	workItemId: string;
	projectId: string;
	key: string;
};

/** SQLite state: Miro item/card links and tokens; the delivery journal of plane-app lives on the same connection. */
export class Store {
	readonly #db: Database;
	readonly deliveries: Deliveries;
	readonly cards: Cards;

	/** ':memory:' in tests. Creates the schema if missing. */
	constructor(path: string) {
		this.#db = new Database(path, { create: true });
		this.#db.run('PRAGMA journal_mode = WAL');
		this.deliveries = new Deliveries(this.#db);
		// `card_id` stays for a rollback: the former image reads it. This one keeps the sticker in `cards.item_id`.
		this.#db.run(
			`CREATE TABLE IF NOT EXISTS sources (
				tenant TEXT NOT NULL,
				board_id TEXT NOT NULL,
				item_id TEXT NOT NULL,
				work_item_id TEXT NOT NULL,
				project_id TEXT NOT NULL,
				key TEXT NOT NULL,
				card_id TEXT,
				PRIMARY KEY (tenant, board_id, item_id)
			)`,
		);
		this.cards = new Cards(this.#db);
		this.#db.run(
			`CREATE TABLE IF NOT EXISTS miro_tokens (
				team_id TEXT PRIMARY KEY,
				user_id TEXT NOT NULL,
				token TEXT NOT NULL,
				saved_at INTEGER NOT NULL
			)`,
		);
	}

	getSource(tenant: string, boardId: string, itemId: string): SourceRow | null {
		const row = this.#db
			.query<{ work_item_id: string; project_id: string; key: string }, [string, string, string]>(
				`SELECT work_item_id, project_id, key FROM sources
				WHERE tenant = ? AND board_id = ? AND item_id = ?`,
			)
			.get(tenant, boardId, itemId);
		return row ? { workItemId: row.work_item_id, projectId: row.project_id, key: row.key } : null;
	}

	/** Upsert: a repeated conversion replaces the work item. */
	putSource(tenant: string, boardId: string, itemId: string, row: SourceRow): void {
		// `card_id` is only the former image's; cleared so that `Cards` does not take a stale one over.
		this.#db
			.query(
				`INSERT INTO sources (tenant, board_id, item_id, work_item_id, project_id, key, card_id)
				VALUES (?, ?, ?, ?, ?, ?, NULL)
				ON CONFLICT (tenant, board_id, item_id) DO UPDATE SET
					work_item_id = excluded.work_item_id, project_id = excluded.project_id,
					key = excluded.key, card_id = NULL`,
			)
			.run(tenant, boardId, itemId, row.workItemId, row.projectId, row.key);
	}

	/**
	 * The item now lives in another project: every sticker turned into it or bound to it records that one, with
	 * the key it has there; '' while the key is not known, and a conversion computes it. Returns how many stickers
	 * there are.
	 */
	moveSources(tenant: string, workItemId: string, projectId: string, key: string): number {
		return this.#db
			.query('UPDATE sources SET project_id = ?, key = ? WHERE tenant = ? AND work_item_id = ?')
			.run(projectId, key, tenant, workItemId).changes;
	}

	getMiroToken(teamId: string): string | null {
		const row = this.#db
			.query<{ token: string }, [string]>('SELECT token FROM miro_tokens WHERE team_id = ?')
			.get(teamId);
		return row?.token ?? null;
	}

	/** Replaces the team's token. */
	putMiroToken(teamId: string, userId: string, token: string, now: number = Date.now()): void {
		this.#db
			.query(
				`INSERT INTO miro_tokens (team_id, user_id, token, saved_at) VALUES (?, ?, ?, ?)
				ON CONFLICT (team_id) DO UPDATE SET
					user_id = excluded.user_id, token = excluded.token, saved_at = excluded.saved_at`,
			)
			.run(teamId, userId, token, now);
	}

	close(): void {
		this.#db.close();
	}
}
