// Which work item a Discord thread belongs to, and which messages and Plane changes are our own echo.
import type { Log } from '@alxwlw/plane-kit/log';
import type { Database } from 'bun:sqlite';

import type { GatewayMessage } from './discord/gateway.ts';
import { DiscordApiError } from './discord/rest.ts';
import type { SeenPlane, TenantRuntime } from './runtime.ts';

export type ThreadLink = {
	tenant: string;
	workItemId: string;
	/** The thread's parent channel: the webhook that posts into the thread lives there. */
	channelId: string;
	threadId: string;
};
export type Webhook = { id: string; token: string };
export type ThreadLinksOptions = { applicationId: string; log: Log };

type Row = { tenant: string; work_item_id: string; channel_id: string; thread_id: string };

const toLink = (row: Row): ThreadLink => ({
	tenant: row.tenant,
	workItemId: row.work_item_id,
	channelId: row.channel_id,
	threadId: row.thread_id,
});

/**
 * Decides whose a thread is, what its parent channel is and, from Discord's answer, whether it is gone, and keeps
 * the bindings. A refused comment does not tell that by itself: the poster asks Discord about the thread first.
 * It also decides what is our own echo, so the webhooks the service posts through are kept here.
 */
export class ThreadLinks {
	readonly #db: Database;
	readonly #applicationId: string;
	readonly #log: Log;

	/** Creates `threads` and `webhooks` on the connection of the store if missing; adds `project_id` to a `threads` that has none. */
	constructor(db: Database, opts: ThreadLinksOptions) {
		this.#db = db;
		this.#applicationId = opts.applicationId;
		this.#log = opts.log;
		db.run(
			`CREATE TABLE IF NOT EXISTS threads (
				tenant TEXT NOT NULL,
				work_item_id TEXT NOT NULL,
				channel_id TEXT NOT NULL,
				thread_id TEXT NOT NULL UNIQUE,
				project_id TEXT,
				PRIMARY KEY (tenant, work_item_id, channel_id)
			)`,
		);
		// Phase 1-2 databases have no project_id; such a row keeps NULL until `projectOf`, `moved` or a new binding fills it.
		const columns = db.query<{ name: string }, []>('PRAGMA table_info(threads)').all();
		if (!columns.some((c) => c.name === 'project_id'))
			db.run('ALTER TABLE threads ADD COLUMN project_id TEXT');
		db.run(
			`CREATE TABLE IF NOT EXISTS webhooks (
				channel_id TEXT PRIMARY KEY,
				webhook_id TEXT NOT NULL UNIQUE,
				token TEXT NOT NULL
			)`,
		);
	}

	/** The threads of a work item, one per channel. */
	ofItem(tenant: string, workItemId: string): ThreadLink[] {
		return this.#db
			.query<Row, [string, string]>(
				`SELECT tenant, work_item_id, channel_id, thread_id FROM threads
				WHERE tenant = ? AND work_item_id = ? ORDER BY channel_id, thread_id`,
			)
			.all(tenant, workItemId)
			.map(toLink);
	}

	/** `/plane-link`: null — bound; otherwise the link that holds the thread. */
	bind(link: ThreadLink & { projectId: string }): ThreadLink | null {
		return this.#db.transaction(() => {
			const held = this.#find(link.threadId);
			if (held !== null && held.tenant === link.tenant && held.workItemId !== link.workItemId)
				return held;
			// A row under another tenant id is stale: a thread has one Discord server, and a server one tenant.
			this.#db.query('DELETE FROM threads WHERE thread_id = ?').run(link.threadId);
			this.#db
				.query(
					`INSERT INTO threads (tenant, work_item_id, channel_id, thread_id, project_id) VALUES (?, ?, ?, ?, ?)
					ON CONFLICT (tenant, work_item_id, channel_id) DO UPDATE SET
						thread_id = excluded.thread_id, project_id = excluded.project_id`,
				)
				.run(link.tenant, link.workItemId, link.channelId, link.threadId, link.projectId);
			return null;
		})();
	}

	/** Binds a thread the bot has just opened, unless a person bound something meanwhile. */
	bindOpened(link: ThreadLink & { projectId: string }): void {
		const { changes } = this.#db
			.query(
				`INSERT INTO threads (tenant, work_item_id, channel_id, thread_id, project_id) VALUES (?, ?, ?, ?, ?)
				ON CONFLICT DO NOTHING`,
			)
			.run(link.tenant, link.workItemId, link.channelId, link.threadId, link.projectId);
		if (changes === 0)
			this.#log({
				event: 'thread.not_bound',
				level: 'warn',
				tenant: link.tenant,
				item: link.workItemId,
				channel: link.channelId,
				thread: link.threadId,
			});
	}

	/** True when Discord says the thread no longer exists; its binding is dropped. */
	dropIfGone(link: ThreadLink, error: unknown): boolean {
		const gone = error instanceof DiscordApiError && error.reason === 'no_channel';
		if (!gone) return false;
		this.#db.query('DELETE FROM threads WHERE thread_id = ?').run(link.threadId);
		this.#log({
			event: 'notify.thread_gone',
			level: 'warn',
			tenant: link.tenant,
			channel: link.channelId,
			thread: link.threadId,
		});
		return true;
	}

	/** The project of the item; asks Plane once for a row written before projects were recorded. */
	async projectOf(rt: Pick<TenantRuntime, 'locate'>, link: ThreadLink): Promise<string | null> {
		const row = this.#db
			.query<{ project_id: string | null }, [string, string]>(
				'SELECT project_id FROM threads WHERE thread_id = ? AND work_item_id = ?',
			)
			.get(link.threadId, link.workItemId);
		const recorded = row?.project_id ?? null;
		if (recorded !== null) return recorded;
		const found = await rt.locate(link.workItemId);
		if (found === null) return null;
		// Only a row still without a project and still of this item: a rebinding made while Plane was asked survives.
		this.#db
			.query(
				'UPDATE threads SET project_id = ? WHERE thread_id = ? AND work_item_id = ? AND project_id IS NULL',
			)
			.run(found, link.threadId, link.workItemId);
		return found;
	}

	/** The item now lives in another project: every thread of it records that one. Returns how many threads it has. */
	moved(tenant: string, workItemId: string, projectId: string): number {
		return this.#db
			.query('UPDATE threads SET project_id = ? WHERE tenant = ? AND work_item_id = ?')
			.run(projectId, tenant, workItemId).changes;
	}

	/** The link of a message somebody wrote in a bound thread; null elsewhere and for our own messages. */
	incoming(message: GatewayMessage): ThreadLink | null {
		const link = this.#find(message.channelId);
		if (link === null) return null;
		const ours =
			message.applicationId === this.#applicationId ||
			message.author.id === this.#applicationId ||
			(message.webhookId !== null && this.#isOurWebhook(message.webhookId));
		return ours ? null : link;
	}

	/** True when our own bot made the change in Plane. */
	async isOwnActor(rt: { plane: Pick<SeenPlane, 'botUserId'> }, actorId: string): Promise<boolean> {
		return (await rt.plane.botUserId()) === actorId;
	}

	webhookOf(channelId: string): Webhook | null {
		const row = this.#db
			.query<{ webhook_id: string; token: string }, [string]>(
				'SELECT webhook_id, token FROM webhooks WHERE channel_id = ?',
			)
			.get(channelId);
		return row ? { id: row.webhook_id, token: row.token } : null;
	}

	/** To be called before the first post through the webhook: its messages come back through the Gateway. */
	rememberWebhook(channelId: string, webhook: Webhook): void {
		this.#db.transaction(() => {
			// A webhook moved by hand to this channel is still recorded for its former one.
			this.#db
				.query('DELETE FROM webhooks WHERE webhook_id = ? AND channel_id <> ?')
				.run(webhook.id, channelId);
			this.#db
				.query(
					`INSERT INTO webhooks (channel_id, webhook_id, token) VALUES (?, ?, ?)
					ON CONFLICT (channel_id) DO UPDATE SET webhook_id = excluded.webhook_id, token = excluded.token`,
				)
				.run(channelId, webhook.id, webhook.token);
		})();
	}

	#find(threadId: string): ThreadLink | null {
		const row = this.#db
			.query<Row, [string]>(
				'SELECT tenant, work_item_id, channel_id, thread_id FROM threads WHERE thread_id = ?',
			)
			.get(threadId);
		return row ? toLink(row) : null;
	}

	#isOurWebhook(webhookId: string): boolean {
		return this.#db.query('SELECT 1 FROM webhooks WHERE webhook_id = ?').get(webhookId) !== null;
	}
}
