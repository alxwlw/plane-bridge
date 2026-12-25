// Every send into a channel, a thread or a DM. `rest.ts` waits out a 429 and the queue runs a failed delivery
// again; what makes the second run safe is here: a nonce on the bot's messages, and for a forum post and a webhook
// message, which take none, a search for what the first run may have made.
import { truncate } from '@alxwlw/plane-kit/html';
import type { Log } from '@alxwlw/plane-kit/log';

import type { Tenant } from '../config.ts';
import type { ThreadLink, ThreadLinks, Webhook } from '../thread-links.ts';
import { CHANNEL, CONTENT_MAX, deliveryNonce, type DiscordApi, DiscordApiError } from './rest.ts';

/** One send. `run` may be called again after it failed, as the queue does: Discord gets the message once. */
export type Delivery = { label: string; run: () => Promise<void> };
export type ChannelTarget = {
	tenant: Pick<Tenant, 'id' | 'guildId'>;
	channelId: string;
	item: { id: string; projectId: string; key: string; name: string };
};
export type AuthoredMessage = { content: string; username?: string; avatarUrl?: string };
export type Poster = {
	/** Into the item's post of a forum, opened when there is none, or straight into a text channel. */
	toChannel: (eventKey: string, to: ChannelTarget, message: { content: string }) => Delivery;
	/** Into the item's thread of that channel, through a webhook, under the author's name. */
	toThread: (eventKey: string, link: ThreadLink, message: AuthoredMessage) => Delivery;
	/** Into a person's DMs; a closed DM ends the delivery. */
	toPerson: (
		eventKey: string,
		to: { tenant: string; userId: string },
		message: { content: string },
	) => Delivery;
};

const WEBHOOK_NAME = 'Plane';
// Discord refuses a webhook username that holds these (case-insensitive) and caps it at 80 characters.
const USERNAME_BANNED = /discord|clyde/gi;
const USERNAME_MAX = 80;
// How far back a retry looks for its own post that Discord took before the response was lost.
const DUP_LOOKBACK = 10;
const DUP_CLOCK_SKEW_MS = 5000;
const DISCORD_EPOCH_MS = 1420070400000n;

/** Creation time of a Discord snowflake id, ms since the Unix epoch; NaN for anything that is not one. */
function snowflakeMs(id: string): number {
	return /^\d+$/.test(id) ? Number((BigInt(id) >> 22n) + DISCORD_EPOCH_MS) : Number.NaN;
}

/** The author's Plane name made acceptable as a webhook username; empty after cleaning → `Plane`. */
export function webhookUsername(displayName: string | undefined): string {
	// Repeat: the halves left by one pass can join into a new banned word («disdiscordcord»).
	let name = displayName ?? '';
	for (let prev = ''; prev !== name;) {
		prev = name;
		name = name.replace(USERNAME_BANNED, '');
	}
	const clean = name.replace(/\s+/g, ' ').trim();
	return clean === '' ? WEBHOOK_NAME : truncate(clean, USERNAME_MAX);
}

export function createPoster(deps: {
	discord: DiscordApi;
	/** The bot's application id: the webhooks and the forum posts it made carry it. */
	applicationId: string;
	links: ThreadLinks;
	log: Log;
	/** Clock in ms (default `Date.now`); tests inject one. */
	now?: () => number;
}): Poster {
	const { discord, links, log } = deps;
	const now = deps.now ?? Date.now;

	const channelTypes = new Map<string, Promise<number>>();
	const channelType = (channelId: string): Promise<number> => {
		let known = channelTypes.get(channelId);
		if (known === undefined) {
			const pending = discord.getChannel(channelId).then((channel) => channel.type);
			known = pending;
			channelTypes.set(channelId, pending);
			// A failed lookup is not remembered.
			pending.catch(() => {
				if (channelTypes.get(channelId) === pending) channelTypes.delete(channelId);
			});
		}
		return known;
	};

	/** A forum post of this item made since `since`: by the key, as Discord may tidy the spaces of a name. */
	async function openedPost(
		{ tenant, channelId, item }: ChannelTarget,
		since: number,
	): Promise<string | undefined> {
		const threads = await discord.activeThreads(tenant.guildId);
		return threads.find(
			(t) =>
				t.parentId === channelId &&
				t.ownerId === deps.applicationId &&
				(t.name === item.key || t.name?.startsWith(`${item.key} `) === true) &&
				snowflakeMs(t.id) >= since - DUP_CLOCK_SKEW_MS,
		)?.id;
	}

	/** The delivery into a forum: one per message, it remembers a create that may have made the post. */
	function forumPost(to: ChannelTarget, message: { content: string }, nonce: string) {
		const { tenant, channelId, item } = to;
		const linked = () => links.ofItem(tenant.id, item.id).find((l) => l.channelId === channelId);
		const bind = (threadId: string) =>
			links.bindOpened({
				tenant: tenant.id,
				workItemId: item.id,
				channelId,
				threadId,
				projectId: item.projectId,
			});
		let doubtSince: number | null = null;
		return async () => {
			if (doubtSince !== null) {
				const threadId = await openedPost(to, doubtSince);
				if (threadId !== undefined) {
					bind(threadId);
					log({
						event: 'notify.post_dup_skipped',
						level: 'warn',
						tenant: tenant.id,
						channel: channelId,
						thread: threadId,
					});
					return;
				}
			}
			// Read at run time, and again after a drop: an earlier delivery may have opened the post, a person may
			// have linked a thread.
			for (let link = linked(); link !== undefined; link = linked()) {
				try {
					await discord.sendMessage(link.threadId, { ...message, nonce });
					return;
				} catch (error) {
					if (!links.dropIfGone(link, error)) throw error;
				}
			}
			const startedAt = now();
			try {
				// No nonce: the forum-post endpoint takes none, hence the search above.
				const post = await discord.createForumPost(channelId, `${item.key} ${item.name}`, message);
				bind(post.threadId);
			} catch (error) {
				if (error instanceof DiscordApiError && error.reason === 'no_answer')
					doubtSince ??= startedAt;
				throw error;
			}
		};
	}

	async function adopt(channelId: string): Promise<Webhook> {
		// createWebhook has no idempotency key: a retry after a lost response would orphan the first webhook
		// (the channel holds 15), so one of ours that already exists is adopted instead.
		const listed = await discord.listChannelWebhooks(channelId);
		let made: Webhook | undefined;
		for (const h of listed)
			if (h.applicationId === deps.applicationId && h.token !== null) {
				made = { id: h.id, token: h.token };
				break;
			}
		made ??= await discord.createWebhook(channelId, WEBHOOK_NAME);
		// Before the first post: its messages come back through the Gateway and must be known as ours.
		links.rememberWebhook(channelId, made);
		return made;
	}

	async function threadExists(threadId: string): Promise<boolean> {
		try {
			await discord.getChannel(threadId);
			return true;
		} catch (error) {
			if (error instanceof DiscordApiError) {
				if (error.reason === 'no_channel') return false;
				if (error.reason === 'no_access') return true;
			}
			throw error;
		}
	}

	function threadMessage(target: ThreadLink, message: AuthoredMessage) {
		const body = {
			content: message.content,
			username: webhookUsername(message.username),
			...(message.avatarUrl === undefined ? {} : { avatarUrl: message.avatarUrl }),
		};
		// `since`: start of the first execute into that thread that may have posted without our seeing the answer;
		// `hooks`: the webhooks such executes used (a refused one is replaced).
		let doubt: { link: ThreadLink; since: number; hooks: Set<string> } | null = null;
		/** One webhook posts every author's comments: only a message made since the doubtful attempt is ours. */
		const posted = async (threadId: string, since: number, hooks: ReadonlySet<string>) => {
			const recent = await discord.recentMessages(threadId, DUP_LOOKBACK);
			return recent.some(
				(m) =>
					m.webhookId !== null &&
					hooks.has(m.webhookId) &&
					m.content === truncate(body.content, CONTENT_MAX) &&
					snowflakeMs(m.id) >= since - DUP_CLOCK_SKEW_MS,
			);
		};
		/** Null: the delivery is over. Otherwise the refusal of a webhook that no longer posts into this channel. */
		const through = async (link: ThreadLink, hook: Webhook): Promise<DiscordApiError | null> => {
			const startedAt = now();
			try {
				await discord.executeWebhook(hook.id, hook.token, link.threadId, body);
				return null;
			} catch (error) {
				if (!(error instanceof DiscordApiError)) throw error;
				if (error.reason === 'no_answer') {
					if (doubt?.link.threadId !== link.threadId)
						doubt = { link, since: startedAt, hooks: new Set() };
					doubt.hooks.add(hook.id);
				}
				if (error.reason === 'no_webhook') return error;
				// A deleted thread and a webhook moved by hand to another channel get one answer: ask about the thread.
				if (error.reason === 'no_channel') {
					if (await threadExists(link.threadId)) return error;
					links.dropIfGone(link, error);
					return null;
				}
				throw error;
			}
		};
		return async () => {
			if (doubt !== null) {
				const { link, since, hooks } = doubt;
				try {
					if (await posted(link.threadId, since, hooks)) {
						log({
							event: 'notify.thread_dup_skipped',
							level: 'warn',
							tenant: link.tenant,
							thread: link.threadId,
						});
						return;
					}
				} catch (error) {
					if (!links.dropIfGone(link, error)) throw error;
					doubt = null;
				}
			}
			// Read when it runs: `/plane-link` may have moved the item to another thread since the event.
			const link = links
				.ofItem(target.tenant, target.workItemId)
				.find((l) => l.channelId === target.channelId);
			if (link === undefined) {
				log({
					event: 'notify.thread_unlinked',
					tenant: target.tenant,
					item: target.workItemId,
					channel: target.channelId,
					thread: target.threadId,
				});
				return;
			}
			const lost = await through(
				link,
				links.webhookOf(link.channelId) ?? (await adopt(link.channelId)),
			);
			if (lost !== null) {
				log({
					event: 'notify.webhook_gone',
					level: 'warn',
					tenant: link.tenant,
					channel: link.channelId,
				});
				const again = await through(link, await adopt(link.channelId));
				if (again !== null) throw again;
			}
			doubt = null;
		};
	}

	return {
		toChannel: (eventKey, to, message) => {
			const label = `${eventKey}→channel:${to.channelId}`;
			// Stable across the queue's retries of this job: a timed-out POST that Discord did complete is not repeated.
			const nonce = deliveryNonce(label);
			const inForum = forumPost(to, message, nonce);
			return {
				label,
				run: async () => {
					const type = await channelType(to.channelId);
					if (type === CHANNEL.FORUM || type === CHANNEL.MEDIA) await inForum();
					else if (type === CHANNEL.TEXT || type === CHANNEL.ANNOUNCEMENT)
						await discord.sendMessage(to.channelId, { ...message, nonce });
					else
						log({
							event: 'notify.bad_channel',
							level: 'error',
							tenant: to.tenant.id,
							channel: to.channelId,
							type,
						});
				},
			};
		},
		toThread: (eventKey, link, message) => ({
			label: `${eventKey}→thread:${link.threadId}`,
			run: threadMessage(link, message),
		}),
		toPerson: (eventKey, to, message) => {
			const label = `${eventKey}→dm:${to.userId}`;
			return {
				label,
				run: async () => {
					try {
						const channelId = await discord.openDm(to.userId);
						await discord.sendMessage(channelId, { ...message, nonce: deliveryNonce(label) });
					} catch (error) {
						// The person closed DMs from server members: not an error of ours, and a retry cannot help.
						if (error instanceof DiscordApiError && error.reason === 'dm_closed') {
							log({
								event: 'dm.closed',
								level: 'warn',
								tenant: to.tenant,
								user: to.userId,
							});
							return;
						}
						throw error;
					}
				},
			};
		},
	};
}
