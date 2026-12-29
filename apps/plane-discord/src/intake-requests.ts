// The requests the bot filed into Intake, kept until their decision is told.
import type { Database } from 'bun:sqlite';

const KEEP_MS = 90 * 24 * 60 * 60_000;

/** A request the bot filed, until its decision is told. `channelId`, `messageId`: where the command was called and on what. */
export type FiledRequest = {
	tenant: string;
	workItemId: string;
	projectId: string;
	channelId: string;
	messageId: string;
};

type Row = {
	tenant: string;
	work_item_id: string;
	project_id: string;
	channel_id: string;
	message_id: string;
};

/** The table `intake_requests`, on the connection of the store. */
export class IntakeRequests {
	readonly #db: Database;

	constructor(db: Database) {
		this.#db = db;
		db.run(
			`CREATE TABLE IF NOT EXISTS intake_requests (
				tenant TEXT NOT NULL,
				work_item_id TEXT NOT NULL,
				project_id TEXT NOT NULL,
				channel_id TEXT NOT NULL,
				message_id TEXT NOT NULL,
				filed_at INTEGER NOT NULL,
				asked_at INTEGER,
				PRIMARY KEY (tenant, work_item_id)
			)`,
		);
	}

	/** A request already on record stays as it is. */
	file(request: FiledRequest, now: number): void {
		this.#db
			.query(
				`INSERT INTO intake_requests (tenant, work_item_id, project_id, channel_id, message_id, filed_at)
				VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (tenant, work_item_id) DO NOTHING`,
			)
			.run(
				request.tenant,
				request.workItemId,
				request.projectId,
				request.channelId,
				request.messageId,
				now,
			);
	}

	/** Those asked about longest ago first; one never asked about goes before them. */
	due(tenant: string, limit: number): FiledRequest[] {
		return this.#db
			.query<Row, [string, number]>(
				`SELECT tenant, work_item_id, project_id, channel_id, message_id FROM intake_requests
				WHERE tenant = ? ORDER BY asked_at, filed_at, work_item_id LIMIT ?`,
			)
			.all(tenant, limit)
			.map((row) => ({
				tenant: row.tenant,
				workItemId: row.work_item_id,
				projectId: row.project_id,
				channelId: row.channel_id,
				messageId: row.message_id,
			}));
	}

	/** Whether the request still waits for its decision to be told, in the project it names. */
	waits(request: FiledRequest): boolean {
		return (
			this.#db
				.query(
					'SELECT 1 FROM intake_requests WHERE tenant = ? AND work_item_id = ? AND project_id = ?',
				)
				.get(request.tenant, request.workItemId, request.projectId) !== null
		);
	}

	asked(request: FiledRequest, now: number): void {
		this.#db
			.query('UPDATE intake_requests SET asked_at = ? WHERE tenant = ? AND work_item_id = ?')
			.run(now, request.tenant, request.workItemId);
	}

	close(request: FiledRequest): void {
		this.#db
			.query('DELETE FROM intake_requests WHERE tenant = ? AND work_item_id = ?')
			.run(request.tenant, request.workItemId);
	}

	/** Drops the ones filed more than 90 days ago. */
	prune(now: number): void {
		this.#db.query('DELETE FROM intake_requests WHERE filed_at < ?').run(now - KEEP_MS);
	}
}
