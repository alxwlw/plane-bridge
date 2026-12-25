// Delivery into a channel and into a person's DMs.
import { describe, expect, test } from 'bun:test';

import {
	deliveryNonce,
	DISCORD_ERR,
	DiscordApiError,
	type OutMessage,
} from '../src/discord/rest.ts';
import type { FakeDiscord } from './fake-discord.ts';
import {
	ANNOUNCE,
	bindThread,
	boundThreads,
	D_BOB,
	FORUM,
	FORUM_2,
	sent,
	sentRaw,
	TEXT,
	VOICE,
} from './notify-world.ts';
import {
	CHANNEL_TEXT,
	OLD_HOOK,
	OTHER_THREAD,
	PERSON_TEXT,
	posterWorld,
	refusal,
	THREAD,
} from './poster-world.ts';

/** channelId → errors the next `sendMessage` calls to it are refused with, in order. */
function scripted(discord: FakeDiscord): Map<string, DiscordApiError[]> {
	const script = new Map<string, DiscordApiError[]>();
	const send = discord.sendMessage.bind(discord);
	discord.sendMessage = async (channelId, message) => {
		const next = script.get(channelId)?.shift();
		if (next) {
			discord.calls.push({ method: 'sendMessage', args: [channelId, message] });
			throw next;
		}
		return send(channelId, message);
	};
	return script;
}
const sentTo = (discord: FakeDiscord) => discord.callsOf('sendMessage').map((a) => a[0]);

describe('channel types', () => {
	test('an announcement channel gets a plain message, a media channel gets a post', async () => {
		const w = posterWorld([ANNOUNCE, FORUM_2]);
		await w.deliver(await w.toChannel(ANNOUNCE), await w.toChannel(FORUM_2));
		expect(sent(w.discord)).toEqual([[ANNOUNCE, { content: CHANNEL_TEXT }]]);
		expect(w.discord.callsOf('createForumPost').map(([channel]) => channel)).toEqual([FORUM_2]);
	});

	test('a channel of an unsupported type: notify.bad_channel, nothing is sent', async () => {
		const w = posterWorld([VOICE]);
		await (await w.toChannel(VOICE)).run();
		expect(w.logs).toContainEqual({
			event: 'notify.bad_channel',
			level: 'error',
			tenant: 'initech',
			channel: VOICE,
			type: 2,
		});
		expect(sent(w.discord)).toEqual([]);
		expect(w.discord.callsOf('createForumPost')).toEqual([]);
	});
});

describe('DMs and Discord errors', () => {
	for (const failing of ['openDm', 'sendMessage'] as const)
		test(`a closed DM (50007 on ${failing}) is dm.closed, the other deliveries are done, nothing is thrown`, async () => {
			const w = posterWorld([TEXT]);
			await (await w.toChannel(TEXT)).run();
			w.discord.failures.set(
				failing,
				new DiscordApiError(403, 'POST', '/x', DISCORD_ERR.CANNOT_DM),
			);
			await (await w.toPerson()).run();
			w.discord.failures.delete(failing);
			await (await w.toPerson()).run();
			expect(w.logs).toContainEqual({
				event: 'dm.closed',
				level: 'warn',
				tenant: 'initech',
				user: D_BOB,
			});
			expect(sentTo(w.discord)).toEqual(
				failing === 'openDm' ? [TEXT, `dm-${D_BOB}`] : [TEXT, `dm-${D_BOB}`, `dm-${D_BOB}`],
			);
		});

	test('another DM error (403 without code 50007) is thrown: the queue decides whether to retry', async () => {
		const w = posterWorld([]);
		const dm = await w.toPerson();
		w.discord.failures.set('openDm', new DiscordApiError(403, 'POST', '/x', 40333));
		await expect(dm.run()).rejects.toMatchObject({ status: 403, code: 40333 });
	});
});

describe('deliveries through the queue', () => {
	test('no access (403, 50013) to one channel: the others get theirs, no retry', async () => {
		const w = posterWorld([TEXT, ANNOUNCE]);
		scripted(w.discord).set(TEXT, [
			new DiscordApiError(403, 'POST', '/channels/:id/messages', DISCORD_ERR.MISSING_PERMISSIONS),
		]);
		await w.deliver(await w.toChannel(TEXT), await w.toChannel(ANNOUNCE), await w.toPerson());
		expect(sentTo(w.discord)).toEqual([TEXT, ANNOUNCE, `dm-${D_BOB}`]);
		expect(w.queueLogs).toHaveLength(1);
		expect(w.queueLogs[0]).toMatchObject({ event: 'job.dropped', attempt: 1 });
	});

	test('5xx on the second channel: only it is retried, what was sent is not repeated', async () => {
		const w = posterWorld([TEXT, ANNOUNCE]);
		scripted(w.discord).set(ANNOUNCE, [new DiscordApiError(503, 'POST', '/channels/:id/messages')]);
		await w.deliver(await w.toChannel(TEXT), await w.toChannel(ANNOUNCE));
		expect(sentTo(w.discord)).toEqual([TEXT, ANNOUNCE, ANNOUNCE]);
		expect(w.queueLogs).toEqual([expect.objectContaining({ event: 'job.retry', attempt: 1 })]);
	});

	test('a POST that timed out (status 0) is retried with the same nonce; another delivery has another', async () => {
		const w = posterWorld([TEXT, ANNOUNCE]);
		scripted(w.discord).set(TEXT, [new DiscordApiError(0, 'POST', '/channels/:id/messages')]);
		await w.deliver(await w.toChannel(TEXT), await w.toChannel(ANNOUNCE), await w.toPerson());
		expect(w.queueLogs).toEqual([expect.objectContaining({ event: 'job.retry', attempt: 1 })]);
		const calls = sentRaw(w.discord);
		expect(calls.map(([channel]) => channel)).toEqual([TEXT, TEXT, ANNOUNCE, `dm-${D_BOB}`]);
		const [first, retry, other, dm] = calls.map(([, message]) => message.nonce);
		expect(first).toBe(deliveryNonce(`issue.created:x→channel:${TEXT}`));
		expect(retry).toBe(first);
		expect(other).toBe(deliveryNonce(`issue.created:x→channel:${ANNOUNCE}`));
		expect(dm).toBe(deliveryNonce(`issue.created:x→dm:${D_BOB}`));
		expect(new Set([first, other, dm]).size).toBe(3);
		for (const n of [first, other, dm]) expect(n?.length).toBeLessThanOrEqual(25);
		expect(sent(w.discord).at(-1)).toEqual([`dm-${D_BOB}`, { content: PERSON_TEXT }]);
	});

	test('a message into an existing forum post carries a nonce, createForumPost does not (the endpoint takes none)', async () => {
		const w = posterWorld();
		await (await w.toChannel()).run();
		await (await w.toChannel(FORUM, 'issue.updated:x')).run();
		const [post] = w.discord.callsOf('createForumPost') as Array<[string, string, OutMessage]>;
		expect(post?.[2]).not.toHaveProperty('nonce');
		expect(sentRaw(w.discord).map(([, message]) => message.nonce)).toEqual([
			deliveryNonce(`issue.updated:x→channel:${FORUM}`),
		]);
	});

	test('a transport failure (status 0) of openDm once: the retry delivers the DM', async () => {
		const w = posterWorld([]);
		w.discord.failOnce.set('openDm', new DiscordApiError(0, 'POST', '/users/@me/channels'));
		await w.deliver(await w.toPerson());
		expect(w.discord.callsOf('openDm')).toEqual([[D_BOB], [D_BOB]]);
		expect(sent(w.discord)).toEqual([[`dm-${D_BOB}`, { content: PERSON_TEXT }]]);
		expect(w.queueLogs).toEqual([expect.objectContaining({ event: 'job.retry', attempt: 1 })]);
	});
});

describe('a deleted forum post', () => {
	test('the post is gone (404): a new post, the link is rewritten', async () => {
		const w = posterWorld();
		bindThread(w.links, FORUM, 'gone-thread');
		w.discord.failures.set('sendMessage', new DiscordApiError(404, 'POST', '/x', 10003));
		await (await w.toChannel()).run();
		expect(sentTo(w.discord)).toEqual(['gone-thread']);
		expect(w.discord.callsOf('createForumPost')).toEqual([
			[FORUM, 'LAB-41 Название', { content: CHANNEL_TEXT }],
		]);
		expect(boundThreads(w.links)).toEqual([[FORUM, 'd1']]);
		expect(w.logs).toContainEqual({
			event: 'notify.thread_gone',
			level: 'warn',
			tenant: 'initech',
			channel: FORUM,
			thread: 'gone-thread',
		});
	});

	test('404 in a text channel and 5xx in a thread are thrown, no post is made', async () => {
		const w = posterWorld([TEXT, FORUM]);
		bindThread(w.links, FORUM, 'live-thread');
		const text = await w.toChannel(TEXT);
		const forum = await w.toChannel(FORUM);
		w.discord.failures.set('sendMessage', new DiscordApiError(404, 'POST', '/x', 10003));
		await expect(text.run()).rejects.toMatchObject({ status: 404 });
		w.discord.failures.set('sendMessage', new DiscordApiError(503, 'POST', '/x'));
		await expect(forum.run()).rejects.toMatchObject({ status: 503 });
		expect(w.discord.callsOf('createForumPost')).toEqual([]);
		expect(boundThreads(w.links)).toEqual([[FORUM, 'live-thread']]);
	});
});

describe('errors not from Discord are not taken for 404 and 50007', () => {
	const foreign = (extra: object) => Object.assign(new Error('boom'), extra) as DiscordApiError;

	test('an error with status 404 that is not a DiscordApiError in a thread is thrown, no post', async () => {
		const w = posterWorld();
		bindThread(w.links, FORUM, 'live-thread');
		const forum = await w.toChannel();
		w.discord.failures.set('sendMessage', foreign({ status: 404 }));
		await expect(forum.run()).rejects.toThrow('boom');
		expect(w.discord.callsOf('createForumPost')).toEqual([]);
	});

	test('an error with code 50007 that is not a DiscordApiError in a DM is thrown', async () => {
		const w = posterWorld([]);
		const dm = await w.toPerson();
		w.discord.failures.set('openDm', foreign({ code: DISCORD_ERR.CANNOT_DM }));
		await expect(dm.run()).rejects.toThrow('boom');
		expect(w.logs.filter((e) => e.event === 'dm.closed')).toEqual([]);
	});
});

describe('the thread of a forum post', () => {
	/** A forum channel with the work item already bound to the thread `t1`. */
	function linked() {
		const w = posterWorld();
		bindThread(w.links, FORUM, 't1');
		return w;
	}

	test('a thread linked by hand while the bot opens a post stays linked', async () => {
		const w = posterWorld();
		const create = w.discord.createForumPost.bind(w.discord);
		w.discord.createForumPost = async (...args) => {
			const made = await create(...args);
			bindThread(w.links, FORUM, 'by-hand');
			return made;
		};
		await (await w.toChannel()).run();
		expect(boundThreads(w.links)).toEqual([[FORUM, 'by-hand']]);
		expect(w.logs.map((e) => [e.event, e.thread])).toEqual([['thread.not_bound', 'd1']]);
	});

	test('a deleted thread is unbound even when Discord refuses the new post', async () => {
		const w = linked();
		w.discord.failures.set('sendMessage', refusal(404, 10003));
		w.discord.failures.set('createForumPost', refusal(403, 50013));
		await expect((await w.toChannel()).run()).rejects.toMatchObject({ status: 403, code: 50013 });
		expect(boundThreads(w.links)).toEqual([]);
	});

	test('status 400 with code 10003 means a deleted thread here too', async () => {
		const w = linked();
		w.discord.failOnce.set('sendMessage', refusal(400, 10003));
		await (await w.toChannel()).run();
		expect(w.discord.callsOf('createForumPost')).toHaveLength(1);
		expect(boundThreads(w.links)).toEqual([[FORUM, 'd1']]);
	});

	for (const code of [null, 10008])
		test(`a 404 that does not name the channel keeps the thread and opens no second post (code ${code})`, async () => {
			const w = linked();
			w.discord.failOnce.set('sendMessage', refusal(404, code));
			await expect((await w.toChannel()).run()).rejects.toBeInstanceOf(DiscordApiError);
			expect(w.discord.callsOf('createForumPost')).toEqual([]);
			expect(boundThreads(w.links)).toEqual([[FORUM, 't1']]);
		});

	test('each forum gets a post of its own and keeps its own thread', async () => {
		const w = posterWorld([FORUM, FORUM_2]);
		await w.deliver(await w.toChannel(FORUM), await w.toChannel(FORUM_2));
		expect(w.discord.callsOf('createForumPost')).toHaveLength(2);
		expect(boundThreads(w.links)).toEqual([
			[FORUM, 'd1'],
			[FORUM_2, 'd2'],
		]);
	});

	test('a delivery built before the post existed still writes into it', async () => {
		const w = posterWorld();
		const opening = await w.toChannel();
		const closing = await w.toChannel(FORUM, 'issue.updated:x');
		await opening.run();
		await closing.run();
		expect(w.discord.callsOf('createForumPost')).toHaveLength(1);
		expect(sent(w.discord).map(([channel]) => channel)).toEqual(['d1']);
	});
});

describe('a forum post whose answer was lost', () => {
	for (const status of [0, 500])
		test.failing(`the retry finds the post Discord has made (${status})`, async () => {
			const w = posterWorld();
			w.discord.realIds = true;
			w.discord.lostResponse.set(
				'createForumPost',
				new DiscordApiError(status, 'POST', '/channels/:id/threads'),
			);
			await w.deliver(await w.toChannel());
			expect(w.discord.callsOf('createForumPost')).toHaveLength(1);
			const posts = [...w.discord.channels.values()].filter((c) => c.parentId === FORUM);
			expect(boundThreads(w.links)).toEqual(posts.map((p) => [FORUM, p.id]));
			expect(w.queueLogs.map((l) => [l.event, l.attempt])).toEqual([['job.retry', 1]]);
		});
});

describe('a deleted thread', () => {
	test.failing('a thread linked while the old one is dropped gets the message', async () => {
		const w = posterWorld();
		bindThread(w.links, FORUM, THREAD);
		w.links.rememberWebhook(FORUM, OLD_HOOK);
		w.thread(OTHER_THREAD);
		const send = w.discord.sendMessage.bind(w.discord);
		w.discord.sendMessage = async (channelId, message) => {
			if (channelId !== THREAD) return send(channelId, message);
			w.discord.calls.push({ method: 'sendMessage', args: [channelId, message] });
			bindThread(w.links, FORUM, OTHER_THREAD);
			throw refusal(404, 10003);
		};
		await (await w.toChannel()).run();
		expect(sentTo(w.discord)).toEqual([THREAD, OTHER_THREAD]);
		expect(w.discord.callsOf('createForumPost')).toEqual([]);
		expect(w.logs.filter((e) => e.event === 'thread.not_bound')).toEqual([]);
	});
});
