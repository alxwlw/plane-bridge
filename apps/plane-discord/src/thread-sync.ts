// Messages of a thread bound to a work item become Plane comments (design §3 stage 3, Discord → Plane).
// Edits and deletions are not synced (design §9). Logs carry ids and reasons, never message text.
import { commentIds } from '@alxwlw/plane-kit/comment-id';
import { esc, truncate } from '@alxwlw/plane-kit/html';
import type { Log } from '@alxwlw/plane-kit/log';

import type { GatewayMessage } from './discord/gateway.ts';
import { attachmentsHtml, messageLinkHtml } from './discord/ix-common.ts';
import { messages } from './i18n.ts';
import type { TenantRuntime } from './runtime.ts';
import { discordToPlaneHtml, planeMentionHtml } from './text.ts';
import type { ThreadLinks } from './thread-links.ts';
import { isHidden, isItemHiddenById } from './visibility.ts';

const SOURCE = 'discord';
/** Message types worth a comment: DEFAULT and REPLY. */
const COMMENTED_TYPES: ReadonlySet<number> = new Set([0, 19]);
const TEXT_MAX = 4000;
const NAME_MAX = 80;

export function createThreadSync(deps: {
	runtimes: ReadonlyMap<string, TenantRuntime>;
	links: ThreadLinks;
	log: Log;
}): (message: GatewayMessage) => Promise<void> {
	const { runtimes, links, log } = deps;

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
		if (
			isHidden(rt.tenant, projectId) ||
			(await isItemHiddenById(rt, projectId, link.workItemId))
		) {
			// Discord text must not reach Plane (and so the AI side) from a hidden project or item.
			log({ event: 'sync.skipped', ...ids, reason: 'hidden' });
			return;
		}

		const { externalId, known } = commentIds(link.workItemId, message.id);
		const dup = await rt.plane.findCommentByExternalId(projectId, link.workItemId, SOURCE, known);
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
		const result = await rt.plane.createComment(projectId, link.workItemId, {
			comment_html: html,
			external_id: externalId,
			external_source: SOURCE,
		});
		log({ event: 'sync.done', ...ids, created: result.created });
	};
}
