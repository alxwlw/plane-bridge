import { Deliveries } from '@alxwlw/plane-app/webhook';
import { Database } from 'bun:sqlite';

import { IntakeRequests } from './intake-requests.ts';
import { createThreadTables, ThreadLinks, type ThreadLinksOptions } from './thread-links.ts';

/** SQLite state: the delivery journal of plane-app, Discord messages turned into work items and the requests filed into Intake; thread links share the connection. */
export class Store {
	readonly #db: Database;
	readonly deliveries: Deliveries;
	readonly intakeRequests: IntakeRequests;

	/** ':memory:' in tests. Creates the schema if missing. */
	constructor(path: string) {
		this.#db = new Database(path, { create: true });
		this.#db.run('PRAGMA journal_mode = WAL');
		this.deliveries = new Deliveries(this.#db);
		this.intakeRequests = new IntakeRequests(this.#db);
		createThreadTables(this.#db);
		this.#db.run(
			`CREATE TABLE IF NOT EXISTS discord_items (
				tenant TEXT NOT NULL,
				message_id TEXT NOT NULL,
				project_id TEXT NOT NULL,
				work_item_id TEXT NOT NULL,
				PRIMARY KEY (tenant, message_id)
			)`,
		);
	}

	/** The thread bindings, on the connection of the store. */
	threadLinks(opts: ThreadLinksOptions): ThreadLinks {
		return new ThreadLinks(this.#db, opts);
	}

	getDiscordItem(
		tenant: string,
		messageId: string,
	): { projectId: string; workItemId: string } | null {
		const row = this.#db
			.query<{ project_id: string; work_item_id: string }, [string, string]>(
				'SELECT project_id, work_item_id FROM discord_items WHERE tenant = ? AND message_id = ?',
			)
			.get(tenant, messageId);
		return row ? { projectId: row.project_id, workItemId: row.work_item_id } : null;
	}

	putDiscordItem(tenant: string, messageId: string, projectId: string, workItemId: string): void {
		this.#db
			.query(
				`INSERT INTO discord_items (tenant, message_id, project_id, work_item_id) VALUES (?, ?, ?, ?)
				ON CONFLICT (tenant, message_id) DO UPDATE SET
					project_id = excluded.project_id, work_item_id = excluded.work_item_id`,
			)
			.run(tenant, messageId, projectId, workItemId);
	}

	/**
	 * The item now lives in another project: its threads, the messages turned into it and its request that waits for a
	 * decision all record that one, or none does. Returns how many threads it has.
	 */
	moveItem(tenant: string, workItemId: string, projectId: string): number {
		const move = (table: 'threads' | 'discord_items' | 'intake_requests'): number =>
			this.#db
				.query(`UPDATE ${table} SET project_id = ? WHERE tenant = ? AND work_item_id = ?`)
				.run(projectId, tenant, workItemId).changes;
		return this.#db.transaction(() => {
			move('discord_items');
			move('intake_requests');
			return move('threads');
		})();
	}

	close(): void {
		this.#db.close();
	}
}
