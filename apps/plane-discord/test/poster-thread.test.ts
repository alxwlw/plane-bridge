// Delivery into the thread of a work item, through the webhook of the parent channel.
import { describe, expect, test } from 'bun:test';

import type { GatewayMessage } from '../src/discord/gateway.ts';
import { webhookUsername } from '../src/discord/poster.ts';
import { DiscordApiError } from '../src/discord/rest.ts';
import { bindThread, boundThreads, clock, FORUM, ID, ITEM, TEXT } from './notify-world.ts';
import { OLD_HOOK, OTHER_THREAD, posterWorld, refusal, THREAD } from './poster-world.ts';

type World = ReturnType<typeof posterWorld>;

/**
 * A forum with the item bound to `THREAD`; Discord does not list `THREAD`, so it is deleted whenever it is asked
 * about. `alive` seeds it.
 */
function bound(opts: { alive?: boolean } = {}) {
	const w = posterWorld();
	if (opts.alive) w.thread(THREAD, FORUM, { bind: true });
	else bindThread(w.links, FORUM, THREAD);
	return w;
}
/** As `bound`, with a webhook of the channel already in the store. */
function hooked(opts: { alive?: boolean } = {}) {
	const w = bound(opts);
	w.links.rememberWebhook(FORUM, OLD_HOOK);
	return w;
}
const webhookCalls = (w: World) => w.discord.callsOf('executeWebhook');
const once = async (w: World, content?: string) => w.deliver(await w.toThread(content));
/** Discord snowflake for a moment in time, as the fake mints them. */
const snowflake = (ms: number, seq: number) =>
	((BigInt(ms) - 1420070400000n) * 4194304n + BigInt(seq)).toString();
/** A message a webhook posted into `THREAD`, as the Gateway delivers it. */
const webhookMessage = (webhookId: string): GatewayMessage => ({
	id: '444444444444444441',
	channelId: THREAD,
	guildId: null,
	type: 0,
	content: 'x',
	author: { id: webhookId, name: 'Carol', bot: true },
	webhookId,
	applicationId: null,
	attachments: [],
	mentions: [],
});

describe('the webhook of a channel', () => {
	test('it is created once and then taken from the store', async () => {
		const w = bound({ alive: true });
		await once(w, 'first');
		await once(w, 'second');
		expect(w.discord.callsOf('createWebhook')).toHaveLength(1);
		const ids = webhookCalls(w).map((c) => [c[0], c[1]]);
		expect(ids).toHaveLength(2);
		expect(ids[1]).toEqual(ids[0]!);
		const made = w.links.webhookOf(FORUM)!;
		expect(ids[0]).toEqual([made.id, made.token]);
	});

	test('a webhook already in the store (made by another run): createWebhook is not called', async () => {
		const w = hooked({ alive: true });
		await once(w);
		expect(w.discord.callsOf('createWebhook')).toEqual([]);
		expect(webhookCalls(w)[0]!.slice(0, 3)).toEqual(['wh-old', 'tok-old', THREAD]);
	});

	test('the webhook is deleted (404): a new one and a repeat', async () => {
		const w = hooked({ alive: true });
		w.discord.failOnce.set(
			'executeWebhook',
			new DiscordApiError(404, 'POST', '/webhooks/wh-old/:token', 10015),
		);
		await (await w.toThread()).run();
		expect(w.discord.callsOf('createWebhook')).toEqual([[FORUM, 'Plane']]);
		const fresh = w.links.webhookOf(FORUM)!;
		expect(fresh.id).not.toBe('wh-old');
		expect(webhookCalls(w).map((c) => [c[0], c[1], c[2]])).toEqual([
			['wh-old', 'tok-old', THREAD],
			[fresh.id, fresh.token, THREAD],
		]);
		expect(w.logs.filter((l) => l.event === 'notify.webhook_gone')).toEqual([
			{ event: 'notify.webhook_gone', level: 'warn', tenant: 'initech', channel: FORUM },
		]);
	});

	test('the webhook is deleted and the new one refused too: the error goes to the queue, no third try', async () => {
		const w = hooked({ alive: true });
		w.discord.failures.set(
			'executeWebhook',
			new DiscordApiError(404, 'POST', '/webhooks/x/:token', 10015),
		);
		const delivery = await w.toThread();
		await expect(delivery.run()).rejects.toBeInstanceOf(DiscordApiError);
		expect(w.discord.callsOf('createWebhook')).toHaveLength(1);
		expect(webhookCalls(w)).toHaveLength(2);
	});

	test('another 404 and 5xx are thrown as they are, the webhook is not remade', async () => {
		for (const err of [
			new DiscordApiError(404, 'POST', '/webhooks/x/:token', 10008),
			// a 5xx is doubt, not a deleted thread
			new DiscordApiError(500, 'POST', '/webhooks/x/:token', 10003),
			new DiscordApiError(429, 'POST', '/webhooks/x/:token', 10003),
			new DiscordApiError(0, 'POST', '/webhooks/x/:token', 10003),
			new DiscordApiError(500, 'POST', '/webhooks/x/:token', null),
			// a 5xx is doubt, whatever code it carries
			new DiscordApiError(500, 'POST', '/webhooks/x/:token', 10015),
		]) {
			const w = hooked({ alive: true });
			w.discord.failures.set('executeWebhook', err);
			const delivery = await w.toThread();
			await expect(delivery.run()).rejects.toBe(err);
			expect(w.discord.callsOf('createWebhook')).toEqual([]);
			expect(w.links.webhookOf(FORUM)).toEqual({ id: 'wh-old', token: 'tok-old' });
		}
	});

	for (const origin of ['created', 'adopted'])
		test(`a webhook is remembered before the first post through it (${origin})`, async () => {
			const w = bound({ alive: true });
			if (origin === 'adopted')
				w.discord.webhooks.set(FORUM, [
					{ id: 'wh-ours', token: 'tok-o', applicationId: w.discord.applicationId },
				]);
			const from = (webhookId: string) => w.links.incoming(webhookMessage(webhookId));
			const seen: unknown[] = [];
			const execute = w.discord.executeWebhook.bind(w.discord);
			w.discord.executeWebhook = async (...args) => {
				seen.push([from(args[0]), from('foreign-hook')?.threadId]);
				return execute(...args);
			};
			await (await w.toThread()).run();
			expect(seen).toEqual([[null, THREAD]]);
			expect(w.discord.callsOf('createWebhook')).toHaveLength(origin === 'created' ? 1 : 0);
		});

	for (const method of ['listChannelWebhooks', 'createWebhook'] as const)
		test(`an unknown channel answered by ${method} is not about the thread`, async () => {
			const w = bound({ alive: true });
			w.discord.failures.set(method, refusal(404, 10003));
			const delivery = await w.toThread();
			await expect(delivery.run()).rejects.toMatchObject({ status: 404 });
			expect(boundThreads(w.links)).toEqual([[FORUM, THREAD]]);
		});
});

describe('the webhook of a channel: foreign and lost answers', () => {
	test('createWebhook accepted, the answer lost: the retry takes it from the list, no second one', async () => {
		const w = bound({ alive: true });
		w.discord.lostResponse.set(
			'createWebhook',
			new DiscordApiError(0, 'POST', '/channels/x/webhooks'),
		);
		await once(w);
		expect(w.queueLogs.map((l) => [l.event, l.attempt])).toEqual([['job.retry', 1]]);
		expect(w.discord.callsOf('createWebhook')).toHaveLength(1);
		const listed = w.discord.webhooks.get(FORUM)!;
		expect(listed).toHaveLength(1);
		expect(w.links.webhookOf(FORUM)).toEqual({ id: listed[0]!.id, token: listed[0]!.token! });
		expect(webhookCalls(w)).toHaveLength(1);
		// its echo is ours; another webhook's message in the same thread is not
		const from = (webhookId: string) => w.links.incoming(webhookMessage(webhookId));
		expect(from(listed[0]!.id)).toBeNull();
		expect(from('foreign-hook')?.threadId).toBe(THREAD);
	});

	test('a foreign webhook and ours without a token are not taken: a new one is created', async () => {
		const w = bound({ alive: true });
		w.discord.webhooks.set(FORUM, [
			{ id: 'wh-foreign', token: 'tok-f', applicationId: 'other-app' },
			{ id: 'wh-notoken', token: null, applicationId: w.discord.applicationId },
			{ id: 'wh-noapp', token: 'tok-n', applicationId: null },
		]);
		await once(w);
		expect(w.discord.callsOf('createWebhook')).toHaveLength(1);
		const stored = w.links.webhookOf(FORUM)!;
		expect(['wh-foreign', 'wh-notoken', 'wh-noapp']).not.toContain(stored.id);
	});

	test('ours is listed but not stored (another run, a lost database): it is taken', async () => {
		const w = bound({ alive: true });
		w.discord.webhooks.set(FORUM, [
			{ id: 'wh-foreign', token: 'tok-f', applicationId: 'other-app' },
			{ id: 'wh-ours', token: 'tok-o', applicationId: w.discord.applicationId },
		]);
		await once(w);
		expect(w.discord.callsOf('createWebhook')).toEqual([]);
		expect(w.links.webhookOf(FORUM)).toEqual({ id: 'wh-ours', token: 'tok-o' });
	});
});

describe('a deleted thread', () => {
	for (const status of [400, 404])
		test(`executeWebhook ${status}/10003: the link is dropped, notify.thread_gone, run() does not fail`, async () => {
			const w = hooked();
			w.discord.failures.set(
				'executeWebhook',
				new DiscordApiError(status, 'POST', '/webhooks/wh-old/:token', 10003),
			);
			await (await w.toThread()).run();
			expect(boundThreads(w.links)).toEqual([]);
			expect(w.logs.filter((l) => l.event === 'notify.thread_gone')).toEqual([
				{
					event: 'notify.thread_gone',
					level: 'warn',
					tenant: 'initech',
					channel: FORUM,
					thread: THREAD,
				},
			]);
		});

	test('after a doubtful attempt the doubt goes with the link: the next run() reads no history', async () => {
		const w = hooked();
		const d = await w.toThread();
		w.discord.failOnce.set('executeWebhook', new DiscordApiError(502, 'POST', '/x'));
		await expect(d.run()).rejects.toBeInstanceOf(DiscordApiError);
		w.discord.failOnce.set('executeWebhook', new DiscordApiError(404, 'POST', '/x', 10003));
		await d.run();
		expect(w.discord.callsOf('recentMessages')).toHaveLength(1);
		await d.run();
		expect(w.discord.callsOf('recentMessages')).toHaveLength(1);
	});

	test('a thread found deleted by the retry is unbound', async () => {
		const w = hooked();
		w.discord.failOnce.set('executeWebhook', new DiscordApiError(502, 'POST', '/x'));
		w.discord.failures.set('recentMessages', refusal(404, 10003));
		await w.deliver(await w.toThread());
		expect(boundThreads(w.links)).toEqual([]);
		expect(w.queueLogs.map((l) => l.event)).toEqual(['job.retry']);
	});
});

describe('a repeat of a thread delivery', () => {
	test('a comment longer than Discord takes is found by the cut it was sent with', async () => {
		const w = hooked({ alive: true });
		w.discord.lostResponse.set('executeWebhook', new DiscordApiError(0, 'POST', '/x'));
		await once(w, 'a'.repeat(2500));
		expect(w.discord.posted.get(THREAD)).toHaveLength(1);
		expect(w.queueLogs.map((l) => [l.event, l.attempt])).toEqual([['job.retry', 1]]);
	});

	test('the answer is lost but Discord took the post: the retry does not repeat the message', async () => {
		const w = hooked({ alive: true });
		w.discord.lostResponse.set(
			'executeWebhook',
			new DiscordApiError(0, 'POST', '/webhooks/wh-old/:token'),
		);
		await once(w);
		expect(w.queueLogs.map((l) => [l.event, l.attempt])).toEqual([['job.retry', 1]]);
		expect(w.discord.posted.get(THREAD)).toHaveLength(1);
		expect(w.discord.callsOf('recentMessages')).toEqual([[THREAD, 10]]);
		expect(w.logs.filter((l) => l.event === 'notify.thread_dup_skipped')).toEqual([
			{ event: 'notify.thread_dup_skipped', level: 'warn', tenant: 'initech', thread: THREAD },
		]);
	});

	test('a failure before the post (5xx without a message): the retry posts exactly once', async () => {
		const w = hooked({ alive: true });
		w.discord.failOnce.set(
			'executeWebhook',
			new DiscordApiError(502, 'POST', '/webhooks/wh-old/:token'),
		);
		await once(w);
		expect(w.queueLogs.map((l) => [l.event, l.attempt])).toEqual([['job.retry', 1]]);
		expect(w.discord.posted.get(THREAD)).toHaveLength(1);
		expect(w.discord.callsOf('recentMessages')).toHaveLength(1);
		expect(w.logs.filter((l) => l.event === 'notify.thread_dup_skipped')).toEqual([]);
	});

	test('without failures the history is not read; after a successful retry the doubt is cleared', async () => {
		const w = hooked({ alive: true });
		const d = await w.toThread();
		await d.run();
		expect(w.discord.callsOf('recentMessages')).toEqual([]);
		w.discord.failOnce.set('executeWebhook', new DiscordApiError(500, 'POST', '/x'));
		await expect(d.run()).rejects.toBeInstanceOf(DiscordApiError);
		w.discord.posted.clear();
		await d.run();
		expect(w.discord.callsOf('recentMessages')).toHaveLength(1);
		await d.run();
		expect(w.discord.callsOf('recentMessages')).toHaveLength(1);
	});

	test('the same text earlier from the same webhook and a failure without a post: the second comment is posted', async () => {
		const w = hooked({ alive: true });
		await (await w.toThread('ok')).run();
		w.discord.failOnce.set(
			'executeWebhook',
			new DiscordApiError(502, 'POST', '/webhooks/wh-old/:token'),
		);
		// the first «ok» was posted a minute ago
		clock.t += 60_000;
		await once(w, 'ok');
		expect(w.queueLogs.map((l) => [l.event, l.attempt])).toEqual([['job.retry', 1]]);
		expect(w.discord.posted.get(THREAD)).toHaveLength(2);
		expect(w.logs.filter((l) => l.event === 'notify.thread_dup_skipped')).toEqual([]);
	});

	test('boundary: a post of the same webhook with the same text 5 s before the attempt is ours, 5 s + 1 ms is not', async () => {
		for (const [offset, expected] of [
			[5000, 1],
			[5001, 2],
		] as const) {
			const w = hooked({ alive: true });
			w.discord.posted.set(THREAD, [
				{ id: snowflake(clock.t - offset, 1), webhookId: 'wh-old', content: 'one time' },
			]);
			w.discord.failOnce.set('executeWebhook', new DiscordApiError(0, 'POST', '/x'));
			await once(w);
			expect(w.queueLogs.map((l) => [l.event, l.attempt])).toEqual([['job.retry', 1]]);
			expect(w.discord.posted.get(THREAD)).toHaveLength(expected);
		}
	});

	test('createWebhook failed (502), so nothing was posted: the retry creates it and posts, no history read', async () => {
		const w = bound({ alive: true });
		w.discord.failOnce.set(
			'createWebhook',
			new DiscordApiError(502, 'POST', '/channels/x/webhooks'),
		);
		await once(w);
		expect(w.queueLogs.map((l) => [l.event, l.attempt])).toEqual([['job.retry', 1]]);
		expect(w.discord.posted.get(THREAD)).toHaveLength(1);
		expect(w.discord.callsOf('recentMessages')).toEqual([]);
		expect(w.logs.filter((l) => l.event === 'notify.thread_dup_skipped')).toEqual([]);
	});

	test('the webhook is deleted, the post through the new one accepted, its answer lost: no repeat', async () => {
		const w = hooked({ alive: true });
		w.discord.failOnce.set(
			'executeWebhook',
			new DiscordApiError(404, 'POST', '/webhooks/wh-old/:token', 10015),
		);
		w.discord.lostResponse.set(
			'executeWebhook',
			new DiscordApiError(0, 'POST', '/webhooks/x/:token'),
		);
		await once(w);
		expect(w.queueLogs.map((l) => [l.event, l.attempt])).toEqual([['job.retry', 1]]);
		expect(w.discord.posted.get(THREAD)).toHaveLength(1);
		expect(w.discord.callsOf('createWebhook')).toHaveLength(1);
	});

	test('429, the post was not taken: the retry reads no history', async () => {
		const w = hooked({ alive: true });
		w.discord.failOnce.set(
			'executeWebhook',
			new DiscordApiError(429, 'POST', '/webhooks/wh-old/:token'),
		);
		await once(w);
		expect(w.queueLogs.map((l) => [l.event, l.attempt])).toEqual([['job.retry', 1]]);
		expect(w.discord.posted.get(THREAD)).toHaveLength(1);
		expect(w.discord.callsOf('recentMessages')).toEqual([]);
	});

	test('the same text from another webhook, or another text: the post is not skipped', async () => {
		const w = hooked({ alive: true });
		w.discord.posted.set(THREAD, [
			{ id: snowflake(clock.t, 1), webhookId: 'wh-foreign', content: 'one time' },
			{ id: snowflake(clock.t, 2), webhookId: 'wh-old', content: 'something else' },
		]);
		w.discord.failOnce.set(
			'executeWebhook',
			new DiscordApiError(0, 'POST', '/webhooks/wh-old/:token'),
		);
		await once(w);
		expect(w.queueLogs.map((l) => [l.event, l.attempt])).toEqual([['job.retry', 1]]);
		expect(w.discord.posted.get(THREAD)).toHaveLength(3);
	});
});

describe('the thread is chosen when the delivery runs', () => {
	test('a comment follows the item to the thread linked meanwhile', async () => {
		const w = hooked({ alive: true });
		const d = await w.toThread();
		w.thread(OTHER_THREAD, FORUM, { bind: true });
		await w.deliver(d);
		expect([...w.discord.posted.keys()]).toEqual([OTHER_THREAD]);
	});

	test('a comment does not reach a thread another item has taken', async () => {
		const w = hooked({ alive: true });
		const d = await w.toThread();
		w.thread(OTHER_THREAD, FORUM, { bind: true });
		bindThread(w.links, FORUM, THREAD, ID(101));
		await w.deliver(d);
		expect(w.discord.posted.get(THREAD) ?? []).toEqual([]);
	});

	test('a comment of an item without a thread goes nowhere', async () => {
		const w = hooked();
		const d = await w.toThread();
		w.links.dropIfGone(w.links.ofItem('initech', ITEM)[0]!, refusal(404, 10003));
		await w.deliver(d);
		expect(webhookCalls(w)).toEqual([]);
		expect(w.queueLogs).toEqual([]);
	});
});

describe('a webhook moved to another channel', () => {
	for (const status of [400, 404])
		test(`a live thread stays bound and gets the comment through a new webhook (${status})`, async () => {
			const w = hooked({ alive: true });
			w.discord.failOnce.set('executeWebhook', refusal(status, 10003));
			await w.deliver(await w.toThread());
			expect(boundThreads(w.links)).toEqual([[FORUM, THREAD]]);
			const posts = w.discord.posted.get(THREAD) ?? [];
			expect(posts).toHaveLength(1);
			expect(posts[0]?.webhookId).not.toBe(OLD_HOOK.id);
			expect(w.discord.callsOf('createWebhook')).toHaveLength(1);
		});

	test('the moved webhook is adopted by its new channel', async () => {
		const w = posterWorld();
		w.thread(THREAD, FORUM, { bind: true });
		w.thread(OTHER_THREAD, TEXT, { bind: true });
		w.links.rememberWebhook(FORUM, OLD_HOOK);
		w.discord.webhooks.set(TEXT, [{ ...OLD_HOOK, applicationId: w.discord.applicationId }]);
		await w.deliver(await w.toThread('one time', TEXT));
		expect(w.discord.posted.get(OTHER_THREAD)).toHaveLength(1);
		expect(w.links.webhookOf(TEXT)).toEqual(OLD_HOOK);
		expect(w.links.webhookOf(FORUM)).toBeNull();
	});
});

describe('a repeat after the thread changed or could not be read', () => {
	test('a comment that reached the old thread is not repeated in the new one', async () => {
		const w = hooked({ alive: true });
		const d = await w.toThread();
		w.discord.lostResponse.set('executeWebhook', new DiscordApiError(0, 'POST', '/x'));
		await expect(d.run()).rejects.toBeInstanceOf(DiscordApiError);
		w.thread(OTHER_THREAD, FORUM, { bind: true });
		await d.run();
		expect([...w.discord.posted.keys()]).toEqual([THREAD]);
		expect(w.discord.posted.get(THREAD)).toHaveLength(1);
		expect(w.logs.filter((l) => l.event === 'notify.thread_dup_skipped')).toEqual([
			{ event: 'notify.thread_dup_skipped', level: 'warn', tenant: 'initech', thread: THREAD },
		]);
	});

	test('the doubt follows the thread the second attempt went to', async () => {
		const w = hooked({ alive: true });
		const d = await w.toThread();
		w.discord.failOnce.set('executeWebhook', new DiscordApiError(502, 'POST', '/x'));
		await expect(d.run()).rejects.toBeInstanceOf(DiscordApiError);
		w.thread(OTHER_THREAD, FORUM, { bind: true });
		w.discord.lostResponse.set('executeWebhook', new DiscordApiError(0, 'POST', '/x'));
		await expect(d.run()).rejects.toBeInstanceOf(DiscordApiError);
		await d.run();
		expect([...w.discord.posted.keys()]).toEqual([OTHER_THREAD]);
		expect(w.discord.posted.get(OTHER_THREAD)).toHaveLength(1);
	});

	test('the doubt dates from the first doubtful attempt in the thread', async () => {
		const w = hooked({ alive: true });
		const d = await w.toThread();
		w.discord.lostResponse.set('executeWebhook', new DiscordApiError(0, 'POST', '/x'));
		await expect(d.run()).rejects.toBeInstanceOf(DiscordApiError);
		clock.t += 60_000;
		// the history does not show the post yet, and the second attempt is doubtful too
		const recent = w.discord.recentMessages.bind(w.discord);
		w.discord.recentMessages = async () => {
			w.discord.recentMessages = recent;
			return [];
		};
		w.discord.failOnce.set('executeWebhook', new DiscordApiError(502, 'POST', '/x'));
		await expect(d.run()).rejects.toBeInstanceOf(DiscordApiError);
		await d.run();
		expect(w.discord.posted.get(THREAD)).toHaveLength(1);
	});

	test('a retry that finds the thread deleted goes to the thread linked instead', async () => {
		const w = hooked();
		const d = await w.toThread();
		w.discord.failOnce.set('executeWebhook', new DiscordApiError(502, 'POST', '/x'));
		await expect(d.run()).rejects.toBeInstanceOf(DiscordApiError);
		w.thread(OTHER_THREAD, FORUM, { bind: true });
		w.discord.failures.set('recentMessages', refusal(404, 10003));
		await d.run();
		expect([...w.discord.posted.keys()]).toEqual([OTHER_THREAD]);
		expect(w.discord.posted.get(OTHER_THREAD)).toHaveLength(1);
		expect(boundThreads(w.links)).toEqual([[FORUM, OTHER_THREAD]]);
	});

	test('a history that cannot be read for another reason: the error goes to the queue', async () => {
		const w = hooked({ alive: true });
		const d = await w.toThread();
		w.discord.failOnce.set('executeWebhook', new DiscordApiError(502, 'POST', '/x'));
		await expect(d.run()).rejects.toBeInstanceOf(DiscordApiError);
		w.discord.failOnce.set('recentMessages', refusal(503));
		await expect(d.run()).rejects.toMatchObject({ status: 503 });
		expect(webhookCalls(w)).toHaveLength(1);
		expect(boundThreads(w.links)).toEqual([[FORUM, THREAD]]);
	});

	test('a dropped thread takes its doubt along: a later run does not ask about it again', async () => {
		const w = hooked();
		const d = await w.toThread();
		w.discord.failOnce.set('executeWebhook', new DiscordApiError(502, 'POST', '/x'));
		await expect(d.run()).rejects.toBeInstanceOf(DiscordApiError);
		w.thread(OTHER_THREAD, FORUM, { bind: true });
		w.discord.failOnce.set('recentMessages', refusal(404, 10003));
		w.discord.failOnce.set('executeWebhook', refusal(429));
		await expect(d.run()).rejects.toMatchObject({ status: 429 });
		await d.run();
		expect(w.discord.callsOf('recentMessages')).toHaveLength(1);
		expect(w.discord.posted.get(OTHER_THREAD)).toHaveLength(1);
	});

	test('an item without a thread is logged with the thread the delivery was built for', async () => {
		const w = hooked();
		const d = await w.toThread();
		w.links.dropIfGone(w.links.ofItem('initech', ITEM)[0]!, refusal(404, 10003));
		await d.run();
		expect(w.logs.filter((l) => l.event === 'notify.thread_unlinked')).toStrictEqual([
			{
				event: 'notify.thread_unlinked',
				tenant: 'initech',
				item: ITEM,
				channel: FORUM,
				thread: THREAD,
			},
		]);
	});
});

describe('the webhook refused for a thread', () => {
	test('no answer about the thread: the link stays and the retry posts once', async () => {
		const w = hooked({ alive: true });
		w.discord.failOnce.set('executeWebhook', refusal(400, 10003));
		w.discord.failOnce.set('getChannel', refusal(503));
		await w.deliver(await w.toThread());
		expect(w.discord.posted.get(THREAD)).toHaveLength(1);
		expect(boundThreads(w.links)).toEqual([[FORUM, THREAD]]);
		expect(w.queueLogs.map((l) => [l.event, l.attempt])).toEqual([['job.retry', 1]]);
	});

	test('a thread the bot may not read is a live one', async () => {
		const w = hooked({ alive: true });
		w.discord.failOnce.set('executeWebhook', refusal(400, 10003));
		w.discord.failOnce.set('getChannel', refusal(403, 50001));
		await w.deliver(await w.toThread());
		expect(w.discord.callsOf('createWebhook')).toHaveLength(1);
		expect(w.discord.posted.get(THREAD)).toHaveLength(1);
		expect(boundThreads(w.links)).toEqual([[FORUM, THREAD]]);
		expect(w.queueLogs).toEqual([]);
	});

	test('a new webhook is refused too: the error goes to the queue, the link stays', async () => {
		const w = hooked({ alive: true });
		w.discord.failures.set('executeWebhook', refusal(400, 10003));
		const d = await w.toThread();
		await expect(d.run()).rejects.toMatchObject({ status: 400, code: 10003 });
		expect(webhookCalls(w)).toHaveLength(2);
		expect(boundThreads(w.links)).toEqual([[FORUM, THREAD]]);
	});

	test('an error that is not from Discord is thrown as it is, whatever reason it names', async () => {
		const w = hooked({ alive: true });
		const foreign = Object.assign(new Error('boom'), { reason: 'no_webhook' });
		w.discord.failOnce.set('executeWebhook', foreign as unknown as DiscordApiError);
		const d = await w.toThread();
		await expect(d.run()).rejects.toBe(foreign);
		expect(w.discord.callsOf('createWebhook')).toEqual([]);
	});

	test('a moved webhook that cannot be replaced keeps the link', async () => {
		const w = hooked({ alive: true });
		w.discord.failOnce.set('executeWebhook', refusal(400, 10003));
		w.discord.failOnce.set('createWebhook', refusal(400, 30007));
		await w.deliver(await w.toThread());
		expect(w.queueLogs.map((l) => l.event)).toEqual(['job.dropped']);
		expect(boundThreads(w.links)).toEqual([[FORUM, THREAD]]);
	});
});

describe('webhookUsername', () => {
	test('a long name is cut to 80 characters; no name gives Plane', () => {
		expect(webhookUsername('я'.repeat(100))).toBe('я'.repeat(79) + '…');
		expect(webhookUsername(undefined)).toBe('Plane');
	});

	test('the halves left by one pass do not join into a banned word', () => {
		for (const n of ['disdiscordcord', 'DiscClydeord', 'clclydeyde'])
			expect(webhookUsername(n)).not.toMatch(/discord|clyde/i);
		expect(webhookUsername('disdiscordcord')).toBe('Plane');
	});
});
