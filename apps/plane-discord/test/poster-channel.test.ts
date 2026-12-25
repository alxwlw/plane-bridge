// Delivery into a channel and into a person's DMs.
import { describe, expect, test } from 'bun:test';

import { createPoster } from '../src/discord/poster.ts';
import {
	CHANNEL,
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
	clock,
	D_BOB,
	FORUM,
	FORUM_2,
	GUILD,
	ITEM,
	PROJECT,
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

	test('an error naming the reason of a closed DM that is not a DiscordApiError is thrown', async () => {
		const w = posterWorld([]);
		const dm = await w.toPerson();
		w.discord.failures.set('openDm', foreign({ reason: 'dm_closed' }));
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
		test(`the retry finds the post Discord has made (${status})`, async () => {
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
	test('a thread linked while the old one is dropped gets the message', async () => {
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

/** Discord snowflake of a thread created at `ms`. */
// The fake numbers its own ids from 1: 999 keeps a seeded thread apart from them.
const snowflake = (ms: number) => ((BigInt(ms) - 1420070400000n) * 4194304n + 999n).toString();
const lost = () => new DiscordApiError(0, 'POST', '/channels/:id/threads');
/** A forum whose thread ids carry their creation time. */
function forum() {
	const w = posterWorld();
	w.discord.realIds = true;
	return w;
}
/** A thread already in the forum `FORUM` of the server, unless `parentId` says otherwise. */
function seed(
	w: ReturnType<typeof posterWorld>,
	over: { name: string; parentId?: string; ownerId?: string; age?: number },
): string {
	const id = snowflake(clock.t - (over.age ?? 0));
	w.discord.channels.set(id, {
		id,
		type: CHANNEL.PUBLIC_THREAD,
		parentId: over.parentId ?? FORUM,
		guildId: GUILD,
		name: over.name,
	});
	w.discord.threadOwners.set(id, over.ownerId ?? w.discord.applicationId);
	return id;
}
/** The post of the item `key`, the first attempt of which was refused with 502 before Discord made anything. */
function opening(w: ReturnType<typeof posterWorld>, key: string) {
	w.discord.failOnce.set('createForumPost', new DiscordApiError(502, 'POST', '/x'));
	return createPoster({
		discord: w.discord,
		applicationId: w.discord.applicationId,
		links: w.links,
		log: (e) => w.logs.push(e),
		now: () => clock.t,
	}).toChannel(
		'issue.created:x',
		{
			tenant: { id: 'initech', guildId: GUILD },
			channelId: FORUM,
			item: { id: ITEM, projectId: PROJECT, key, name: 'Название' },
		},
		{ content: CHANNEL_TEXT },
	);
}

describe('looking for the post of an earlier attempt', () => {
	test('a failure before the post was made: the retry makes it once', async () => {
		const w = forum();
		w.discord.failOnce.set('createForumPost', new DiscordApiError(502, 'POST', '/x'));
		await w.deliver(await w.toChannel());
		expect(w.discord.callsOf('createForumPost')).toHaveLength(2);
		expect(w.discord.callsOf('activeThreads')).toEqual([[GUILD]]);
		const posts = [...w.discord.channels.values()].filter((c) => c.parentId === FORUM);
		expect(posts).toHaveLength(1);
		expect(boundThreads(w.links)).toEqual([[FORUM, posts[0]!.id]]);
	});

	for (const [what, key, other] of [
		['the post of LAB-41 when ours is LAB-4', 'LAB-4', { name: 'LAB-41 Название' }],
		['a post of another forum', 'LAB-41', { name: 'LAB-41 Название', parentId: FORUM_2 }],
		['a post of another owner', 'LAB-41', { name: 'LAB-41 Название', ownerId: 'other-app' }],
		['a post made 5 s + 1 ms before', 'LAB-41', { name: 'LAB-41 Название', age: 5001 }],
	] as const)
		test(`another post is not taken for ours: ${what}`, async () => {
			const w = forum();
			const theirs = seed(w, other);
			await w.deliver(opening(w, key));
			expect(w.discord.callsOf('createForumPost')).toHaveLength(2);
			const bound = boundThreads(w.links);
			expect(bound).toHaveLength(1);
			expect(bound[0]![1]).not.toBe(theirs);
			expect(w.logs.filter((e) => e.event === 'notify.post_dup_skipped')).toEqual([]);
		});

	for (const [what, ours] of [
		['made exactly 5 s before the attempt', { name: 'LAB-41 Название', age: 5000 }],
		['named by the key alone', { name: 'LAB-41' }],
	] as const)
		test(`a post ${what} is ours`, async () => {
			const w = forum();
			const found = seed(w, ours);
			await w.deliver(opening(w, 'LAB-41'));
			expect(w.discord.callsOf('createForumPost')).toHaveLength(1);
			expect(boundThreads(w.links)).toEqual([[FORUM, found]]);
			expect(w.logs.filter((e) => e.event === 'notify.post_dup_skipped')).toEqual([
				{
					event: 'notify.post_dup_skipped',
					level: 'warn',
					tenant: 'initech',
					channel: FORUM,
					thread: found,
				},
			]);
		});

	test('a thread linked by a person while the answer was lost keeps its place', async () => {
		const w = forum();
		w.discord.lostResponse.set('createForumPost', lost());
		const d = await w.toChannel();
		await expect(d.run()).rejects.toBeInstanceOf(DiscordApiError);
		const made = [...w.discord.channels.values()].find((c) => c.parentId === FORUM)!.id;
		bindThread(w.links, FORUM, OTHER_THREAD);
		await d.run();
		expect(boundThreads(w.links)).toEqual([[FORUM, OTHER_THREAD]]);
		expect(w.discord.callsOf('sendMessage')).toEqual([]);
		expect(w.discord.callsOf('createForumPost')).toHaveLength(1);
		expect(w.logs.map((e) => [e.event, e.thread])).toEqual([
			['thread.not_bound', made],
			['notify.post_dup_skipped', made],
		]);
	});

	test('the doubt dates from the first attempt that may have made the post', async () => {
		const w = forum();
		w.discord.lostResponse.set('createForumPost', lost());
		const d = await w.toChannel();
		await expect(d.run()).rejects.toBeInstanceOf(DiscordApiError);
		clock.t += 60_000;
		// the list does not show the post yet, and the second attempt is doubtful too
		const active = w.discord.activeThreads.bind(w.discord);
		w.discord.activeThreads = async () => {
			w.discord.activeThreads = active;
			return [];
		};
		w.discord.failOnce.set('createForumPost', new DiscordApiError(502, 'POST', '/x'));
		await expect(d.run()).rejects.toBeInstanceOf(DiscordApiError);
		await d.run();
		expect(w.discord.callsOf('createForumPost')).toHaveLength(2);
		expect([...w.discord.channels.values()].filter((c) => c.parentId === FORUM)).toHaveLength(1);
		expect(boundThreads(w.links)).toHaveLength(1);
	});

	test('active threads are read only after a lost answer', async () => {
		const w = forum();
		w.discord.failOnce.set('createForumPost', refusal(403, 50013));
		const d = await w.toChannel();
		await expect(d.run()).rejects.toMatchObject({ status: 403 });
		await d.run();
		await (await w.toChannel(FORUM, 'issue.updated:x')).run();
		expect(w.discord.callsOf('activeThreads')).toEqual([]);
	});

	test('an error that is not from Discord is no lost answer, whatever reason it names', async () => {
		const w = forum();
		const foreign = Object.assign(new Error('boom'), { reason: 'no_answer' });
		w.discord.failOnce.set('createForumPost', foreign as unknown as DiscordApiError);
		const d = await w.toChannel();
		await expect(d.run()).rejects.toBe(foreign);
		await d.run();
		expect(w.discord.callsOf('activeThreads')).toEqual([]);
	});
});

describe('the type of a channel', () => {
	test('it is asked once for two deliveries', async () => {
		const w = posterWorld([TEXT]);
		await w.deliver(await w.toChannel(TEXT), await w.toChannel(TEXT, 'issue.updated:x'));
		expect(w.discord.callsOf('getChannel')).toEqual([[TEXT]]);
		expect(sentTo(w.discord)).toEqual([TEXT, TEXT]);
	});

	test('a failed answer is not kept: the retry asks again and delivers', async () => {
		const w = posterWorld([TEXT]);
		w.discord.failOnce.set('getChannel', refusal(503));
		await w.deliver(await w.toChannel(TEXT));
		expect(w.discord.callsOf('getChannel')).toEqual([[TEXT], [TEXT]]);
		expect(sentTo(w.discord)).toEqual([TEXT]);
	});
});

describe('the clock', () => {
	test('a poster built without one dates its attempts by the system clock', async () => {
		const w = forum();
		// the post gets its id from the same system clock the poster must read on its own
		w.discord.now = Date.now;
		w.discord.lostResponse.set('createForumPost', lost());
		const poster = createPoster({
			discord: w.discord,
			applicationId: w.discord.applicationId,
			links: w.links,
			log: (e) => w.logs.push(e),
		});
		await w.deliver(
			poster.toChannel(
				'issue.created:x',
				{
					tenant: { id: 'initech', guildId: GUILD },
					channelId: FORUM,
					item: { id: ITEM, projectId: PROJECT, key: 'LAB-41', name: 'Название' },
				},
				{ content: CHANNEL_TEXT },
			),
		);
		expect(w.discord.callsOf('createForumPost')).toHaveLength(1);
		expect(boundThreads(w.links)).toHaveLength(1);
	});
});
