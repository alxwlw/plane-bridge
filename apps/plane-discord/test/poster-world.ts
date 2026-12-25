// The deliveries of one world: what a test of channel, thread and DM delivery drives and reads. The deliveries are
// built by the notifier for now; the tests assert only what a delivery does in Discord, in the links and in the log.
import type { LogEntry } from '@alxwlw/plane-kit/log';
import { SerialQueue } from '@alxwlw/plane-kit/queue';

import { CHANNEL, DiscordApiError } from '../src/discord/rest.ts';
import type { Delivery } from '../src/notify.ts';
import type { ThreadLinks } from '../src/thread-links.ts';
import type { FakeDiscord } from './fake-discord.ts';
import {
	bindThread,
	BOB,
	comment,
	created,
	D_BOB,
	FORUM,
	GUILD,
	ITEM,
	LINK,
	route,
	setup,
} from './notify-world.ts';

export const THREAD = '222222222222222221';
export const OTHER_THREAD = '222222222222222222';
export const OLD_HOOK = { id: 'wh-old', token: 'tok-old' };
/** What `toChannel` and `toPerson` carry. */
export const CHANNEL_TEXT = `**LAB-41** Название\nЗадача создана · Carol\n${LINK}`;
export const PERSON_TEXT = `**LAB-41** Название\nТебя назначили · Carol\n${LINK}`;
export const refusal = (status: number, code: number | null = null) =>
	new DiscordApiError(status, 'POST', '/channels/:id', code);

export function posterWorld(channelIds: readonly string[] = [FORUM]): {
	discord: FakeDiscord;
	links: ThreadLinks;
	logs: LogEntry[];
	queueLogs: { event: string; label: string; attempt: number; error: string }[];
	/** A live thread of a channel, known to Discord; `bind` also binds it to `ITEM`. */
	thread: (id: string, channelId?: string, opts?: { bind?: boolean }) => void;
	toChannel: (channelId?: string, eventKey?: string) => Promise<Delivery>;
	toThread: (content?: string, channelId?: string) => Promise<Delivery>;
	toPerson: () => Promise<Delivery>;
	/** Runs the deliveries through a real queue: three retries, no waiting. */
	deliver: (...deliveries: Delivery[]) => Promise<void>;
} {
	const { discord, links, logs, notify } = setup(channelIds.map((id) => route(id)));
	const queueLogs: { event: string; label: string; attempt: number; error: string }[] = [];
	const queue = new SerialQueue({ log: (e) => queueLogs.push(e), sleep: async () => {} });
	const pick = (deliveries: Delivery[], label: string): Delivery => {
		const found = deliveries.find((d) => d.label === label);
		if (found === undefined) throw new Error(`no delivery ${label}`);
		return found;
	};
	return {
		discord,
		links,
		logs,
		queueLogs,
		thread: (id, channelId = FORUM, opts = {}) => {
			discord.channels.set(id, {
				id,
				type: CHANNEL.PUBLIC_THREAD,
				parentId: channelId,
				guildId: GUILD,
				name: 't',
			});
			if (opts.bind) bindThread(links, channelId, id);
		},
		toChannel: async (channelId = FORUM, eventKey = 'issue.created:x') =>
			pick(await notify({ ...created(), eventKey }), `${eventKey}→channel:${channelId}`),
		toThread: async (content = 'one time', channelId = FORUM) => {
			const event = comment(`<p>${content}</p>`);
			const deliveries = await notify(event);
			const link = links.ofItem('initech', ITEM).find((l) => l.channelId === channelId);
			return pick(deliveries, `${event.eventKey}→thread:${link?.threadId}`);
		},
		toPerson: async () =>
			pick(await notify(created({ assignees: [BOB] })), `issue.created:x→dm:${D_BOB}`),
		deliver: async (...deliveries) => {
			for (const d of deliveries) queue.push(d.label, d.run);
			await queue.idle();
		},
	};
}
