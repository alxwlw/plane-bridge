// Messages of a thread bound to a work item become Plane comments (design §3 stage 3, Discord → Plane).
// Edits and deletions are not synced (design §9). Logs carry ids and reasons, never message text.
import { PlaneApiError } from '@alxwlw/plane-app/http';
import { commentIds } from '@alxwlw/plane-kit/comment-id';
import { esc, truncate } from '@alxwlw/plane-kit/html';
import type { Log } from '@alxwlw/plane-kit/log';

import type { GatewayMessage } from './discord/gateway.ts';
import { attachmentsHtml, messageLinkHtml } from './discord/ix-common.ts';
import { messages } from './i18n.ts';
import { CACHE_TTL_MS, type TenantRuntime } from './runtime.ts';
import type { Store } from './store.ts';
import { discordToPlaneHtml, planeMentionHtml } from './text.ts';
import type { ThreadLinks } from './thread-links.ts';
import type { VisibleItem } from './visibility.ts';

const SOURCE = 'discord';
/** Message types worth a comment: DEFAULT and REPLY. */
const COMMENTED_TYPES: ReadonlySet<number> = new Set([0, 19]);
const TEXT_MAX = 4000;
const NAME_MAX = 80;

export function createThreadSync(deps: {
	runtimes: ReadonlyMap<string, TenantRuntime>;
	links: ThreadLinks;
	store: Pick<Store, 'moveItem'>;
	log: Log;
	now: () => number;
}): (message: GatewayMessage) => Promise<void> {
	const { runtimes, links, store, log, now } = deps;
	/**
	 * Searches that found nothing, by tenant, item and the project recorded then, and until when each is taken at its
	 * word. A search reads the item in every project, and an item no project shows (a request that waits for a decision,
	 * an archived one) would cost that with every message of its thread. The projects it walks are cached as long.
	 */
	const fruitless = new Map<string, number>();

	/** `locate`, asked at most once in `CACHE_TTL_MS` while it finds nothing. */
	async function search(
		rt: TenantRuntime,
		workItemId: string,
		key: string,
	): Promise<string | null> {
		const at = now();
		for (const [old, until] of fruitless) if (until <= at) fruitless.delete(old);
		if (fruitless.has(key)) return null;
		const found = await rt.locate(workItemId);
		if (found === null) fruitless.set(key, at + CACHE_TTL_MS);
		return found;
	}

	/**
	 * The item to comment on, in the project that holds it now; null: hidden from this server. It is read first because
	 * Plane answers 201 to a comment posted through a former project and does not list it on the item: after a transfer
	 * whose event was lost the text would be lost too. A former project answers the read 403, or 404 for a few minutes
	 * after it had read the item. Where the item is now is asked by id alone: the Intake record of a transferred one is
	 * 404 through both projects (measured by hand on Commercial v4.2.1, 2026-12-29).
	 */
	async function target(
		rt: TenantRuntime,
		workItemId: string,
		recorded: string,
	): Promise<VisibleItem | null> {
		const project = rt.project(recorded);
		if (project === null) return null;
		const tenant = rt.tenant.id;
		const key = `${tenant}:${workItemId}:${recorded}`;
		try {
			const item = await rt.readById(project, workItemId);
			fruitless.delete(key);
			return item;
		} catch (error) {
			if (!(error instanceof PlaneApiError) || (error.status !== 403 && error.status !== 404))
				throw error;
		}
		// Transferred, or archived, deleted, closed to the bot: only a project that shows the item tells them apart.
		const found = await search(rt, workItemId, key);
		if (found === null || found === recorded) return rt.item(project, workItemId);
		const threads = store.moveItem(tenant, workItemId, found);
		if (threads > 0) log({ event: 'thread.moved', tenant, item: workItemId, threads });
		const next = rt.project(found);
		return next === null ? null : rt.readById(next, workItemId);
	}

	return async (message) => {
		// Read when the job runs: `/plane-link` may have moved the thread while the message was queued.
		const link = links.incoming(message);
		if (link === null || !COMMENTED_TYPES.has(message.type)) return;
		const ids = { tenant: link.tenant, thread: message.channelId, message: message.id };
		const rt = runtimes.get(link.tenant);
		if (rt === undefined) {
			log({ event: 'sync.skipped', level: 'warn', ...ids, reason: 'no_tenant' });
			return;
		}
		if (message.content.trim() === '' && message.attachments.length === 0) {
			// What a Gateway without MESSAGE_CONTENT delivers.
			log({ event: 'sync.empty', level: 'warn', ...ids });
			return;
		}

		const projectId = await links.projectOf(rt, link);
		if (projectId === null) {
			log({ event: 'sync.unresolved', level: 'warn', ...ids, item: link.workItemId });
			return;
		}
		const item = await target(rt, link.workItemId, projectId);
		if (item === null) {
			// Discord text must not reach Plane (and so the AI side) from a hidden project or item.
			log({ event: 'sync.skipped', ...ids, reason: 'hidden' });
			return;
		}

		const { externalId, known } = commentIds(link.workItemId, message.id);
		const dup = await rt.plane.findCommentByExternalId(item, SOURCE, known);
		if (dup !== null) {
			log({ event: 'sync.duplicate', ...ids });
			return;
		}
		const names = new Map(message.mentions.map((m) => [m.id, truncate(m.name, NAME_MAX)]));
		const person = (discordId: string, fallback: string): string => {
			const planeId = rt.users.toPlane(discordId);
			return planeId !== null ? planeMentionHtml(planeId) : esc(fallback);
		};
		const m = messages(rt.tenant.locale);
		const text = truncate(message.content.trim(), TEXT_MAX);
		const html =
			`<p><strong>${person(message.author.id, truncate(message.author.name, NAME_MAX))}</strong> (Discord):</p>` +
			(text === ''
				? ''
				: discordToPlaneHtml(m, text, (id) => person(id, names.get(id) ?? m.user))) +
			attachmentsHtml(m, message.attachments) +
			`<p>${messageLinkHtml(message.guildId ?? rt.tenant.guildId, message.channelId, message.id, m.message)}</p>`;
		const result = await rt.plane.createComment(item, {
			comment_html: html,
			external_id: externalId,
			external_source: SOURCE,
		});
		log({ event: 'sync.done', ...ids, created: result.created });
	};
}
