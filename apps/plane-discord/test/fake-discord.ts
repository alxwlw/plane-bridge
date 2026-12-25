import { truncate } from '@alxwlw/plane-kit/html';

import {
	CHANNEL,
	type ChannelInfo,
	CONTENT_MAX,
	type DiscordApi,
	DiscordApiError,
	DISCORD_ERR,
	type OutMessage,
} from '../src/discord/rest.ts';

export type DiscordCall = { method: keyof DiscordApi; args: unknown[] };

/**
 * Discord in memory. Seed `channels`; make a method fail with `failures.set('openDm', new DiscordApiError(...))`.
 * Every call lands in `calls`, in order.
 */
export class FakeDiscord implements DiscordApi {
	channels = new Map<string, ChannelInfo>();
	failures = new Map<keyof DiscordApi, DiscordApiError>();
	/** Like `failures`, but the entry is consumed by the first call: the retry succeeds. */
	failOnce = new Map<keyof DiscordApi, DiscordApiError>();
	/**
	 * Like `failOnce`, but for a call whose effect happened: Discord took the post and the response was lost.
	 * `createForumPost` makes the post, `createWebhook` the webhook and `executeWebhook` the message, then throws.
	 */
	lostResponse = new Map<keyof DiscordApi, DiscordApiError>();
	/** What webhooks posted, per thread, oldest first. */
	posted = new Map<string, { id: string; webhookId: string | null; content: string }[]>();
	calls: DiscordCall[] = [];
	/** Who opened each thread, as `activeThreads` reports it; a thread without an entry has no owner. */
	threadOwners = new Map<string, string>();
	#seq = 0;
	/** The fake's own application id: the webhooks `createWebhook` makes carry it. */
	applicationId = '999000000000000001';
	/** Webhooks that exist per channel (created here, or seeded by a test). */
	webhooks = new Map<
		string,
		{ id: string; token: string | null; applicationId: string | null }[]
	>();
	/** Clock for snowflake ids. */
	now: () => number = Date.now;
	/** Threads and messages get snowflakes of `now()`, as webhook posts do, instead of `d1`, `d2`, …. */
	realIds = false;

	#enter(method: keyof DiscordApi, ...args: unknown[]): void {
		this.calls.push({ method, args });
		const once = this.failOnce.get(method);
		if (once) {
			this.failOnce.delete(method);
			throw once;
		}
		const failure = this.failures.get(method);
		if (failure) throw failure;
	}

	#id(): string {
		return this.realIds ? this.#snowflake() : `d${++this.#seq}`;
	}

	#snowflake(): string {
		return ((BigInt(this.now()) - 1420070400000n) * 4194304n + BigInt(++this.#seq)).toString();
	}

	#lose(method: keyof DiscordApi): void {
		const lost = this.lostResponse.get(method);
		if (lost) {
			this.lostResponse.delete(method);
			throw lost;
		}
	}

	callsOf(method: keyof DiscordApi): unknown[][] {
		return this.calls.filter((c) => c.method === method).map((c) => c.args);
	}

	async getChannel(channelId: string): Promise<ChannelInfo> {
		this.#enter('getChannel', channelId);
		const found = this.channels.get(channelId);
		if (!found)
			throw new DiscordApiError(404, 'GET', `/channels/${channelId}`, DISCORD_ERR.UNKNOWN_CHANNEL);
		return found;
	}

	async listGuildChannels(guildId: string): Promise<ChannelInfo[]> {
		this.#enter('listGuildChannels', guildId);
		return [...this.channels.values()].filter((c) => c.guildId === guildId);
	}

	async createForumPost(
		forumId: string,
		name: string,
		message: OutMessage,
	): Promise<{ threadId: string; messageId: string }> {
		this.#enter('createForumPost', forumId, name, message);
		const threadId = this.#id();
		const guildId = this.channels.get(forumId)?.guildId ?? null;
		this.channels.set(threadId, {
			id: threadId,
			type: CHANNEL.PUBLIC_THREAD,
			parentId: forumId,
			guildId,
			name,
		});
		this.threadOwners.set(threadId, this.applicationId);
		this.#lose('createForumPost');
		return { threadId, messageId: threadId };
	}

	async sendMessage(channelId: string, message: OutMessage): Promise<{ id: string }> {
		this.#enter('sendMessage', channelId, message);
		return { id: this.#id() };
	}

	async startThreadFromMessage(
		channelId: string,
		messageId: string,
		name: string,
	): Promise<string> {
		this.#enter('startThreadFromMessage', channelId, messageId, name);
		const threadId = this.#id();
		const parent = this.channels.get(channelId);
		this.channels.set(threadId, {
			id: threadId,
			type:
				parent?.type === CHANNEL.ANNOUNCEMENT ? CHANNEL.ANNOUNCEMENT_THREAD : CHANNEL.PUBLIC_THREAD,
			parentId: channelId,
			guildId: parent?.guildId ?? null,
			name,
		});
		return threadId;
	}

	async joinThread(threadId: string): Promise<void> {
		this.#enter('joinThread', threadId);
	}

	async createWebhook(channelId: string, name: string): Promise<{ id: string; token: string }> {
		this.#enter('createWebhook', channelId, name);
		const n = `d${++this.#seq}`;
		const made = { id: `wh-${n}`, token: `tok-${n}` };
		this.webhooks.set(channelId, [
			...(this.webhooks.get(channelId) ?? []),
			{ ...made, applicationId: this.applicationId },
		]);
		this.#lose('createWebhook');
		return made;
	}

	async listChannelWebhooks(
		channelId: string,
	): Promise<{ id: string; token: string | null; applicationId: string | null }[]> {
		this.#enter('listChannelWebhooks', channelId);
		return [...(this.webhooks.get(channelId) ?? [])];
	}

	async executeWebhook(
		webhookId: string,
		token: string,
		threadId: string,
		message: OutMessage & { username?: string; avatarUrl?: string },
	): Promise<{ id: string }> {
		this.#enter('executeWebhook', webhookId, token, threadId, message);
		// A real snowflake: the code under test reads the creation time out of it.
		const id = this.#snowflake();
		this.posted.set(threadId, [
			...(this.posted.get(threadId) ?? []),
			// Held as Discord would hold it: cut the way `rest.ts` sends it.
			{ id, webhookId, content: truncate(message.content, CONTENT_MAX) },
		]);
		this.#lose('executeWebhook');
		return { id };
	}

	async recentMessages(
		channelId: string,
		limit: number,
	): Promise<{ id: string; webhookId: string | null; content: string }[]> {
		this.#enter('recentMessages', channelId, limit);
		return [...(this.posted.get(channelId) ?? [])].reverse().slice(0, limit);
	}

	async openDm(userId: string): Promise<string> {
		this.#enter('openDm', userId);
		return `dm-${userId}`;
	}

	/** The server's channels of the thread types, the last one added first. */
	async activeThreads(
		guildId: string,
	): Promise<
		{ id: string; parentId: string | null; ownerId: string | null; name: string | null }[]
	> {
		this.#enter('activeThreads', guildId);
		const threadTypes: number[] = [
			CHANNEL.ANNOUNCEMENT_THREAD,
			CHANNEL.PUBLIC_THREAD,
			CHANNEL.PRIVATE_THREAD,
		];
		return [...this.channels.values()]
			.filter((c) => c.guildId === guildId && threadTypes.includes(c.type))
			.reverse()
			.map((c) => ({
				id: c.id,
				parentId: c.parentId,
				ownerId: this.threadOwners.get(c.id) ?? null,
				name: c.name,
			}));
	}

	async editOriginal(interactionToken: string, message: OutMessage): Promise<void> {
		this.#enter('editOriginal', interactionToken, message);
	}

	async deleteOriginal(interactionToken: string): Promise<void> {
		this.#enter('deleteOriginal', interactionToken);
	}

	async followup(interactionToken: string, message: OutMessage): Promise<void> {
		this.#enter('followup', interactionToken, message);
	}

	async bulkOverwriteGuildCommands(guildId: string, commands: readonly unknown[]): Promise<void> {
		this.#enter('bulkOverwriteGuildCommands', guildId, commands);
	}
}
