// What the notifier does with the thread of a work item: who keeps a binding, what drops it, what is our own echo.
import { describe, expect, test } from 'bun:test';

import { DiscordApiError } from '../src/discord/rest.ts';
import {
	agentMention,
	BOB,
	BOT,
	comment,
	created,
	FORUM,
	FORUM_2,
	ID,
	ITEM,
	mentionHtml,
	PROJECT,
	route,
	runAll,
	S_DONE,
	S_STARTED,
	sent,
	setup,
	tenantOf,
	TEXT,
	updated,
	bindThread,
	boundThreads,
} from './notify-world.ts';

/** A forum route with the work item already bound to the thread `t1`. */
function linked() {
	const w = setup([route(FORUM)]);
	bindThread(w.links, FORUM, 't1');
	return w;
}
const refusal = (status: number, code: number | null) =>
	new DiscordApiError(status, 'POST', '/channels/:id', code);

describe('createNotifier: thread links', () => {
	test('a thread linked by hand while the bot opens a post stays linked', async () => {
		const w = setup([route(FORUM)]);
		const create = w.discord.createForumPost.bind(w.discord);
		w.discord.createForumPost = async (...args) => {
			const made = await create(...args);
			bindThread(w.links, FORUM, 'by-hand');
			return made;
		};
		await runAll(await w.notify(created()));
		expect(boundThreads(w.links)).toEqual([[FORUM, 'by-hand']]);
		expect(w.logs.map((e) => [e.event, e.thread])).toEqual([['thread.not_bound', 'd1']]);
	});

	test('a deleted thread is unbound even when Discord refuses the new post', async () => {
		const w = linked();
		w.discord.failures.set('sendMessage', refusal(404, 10003));
		w.discord.failures.set('createForumPost', refusal(403, 50013));
		const deliveries = await w.notify(created());
		await expect(runAll(deliveries)).rejects.toMatchObject({ status: 403, code: 50013 });
		expect(boundThreads(w.links)).toEqual([]);
	});

	test('status 400 with code 10003 means a deleted thread here too', async () => {
		const w = linked();
		w.discord.failOnce.set('sendMessage', refusal(400, 10003));
		await runAll(await w.notify(created()));
		expect(w.discord.callsOf('createForumPost')).toHaveLength(1);
		expect(boundThreads(w.links)).toEqual([[FORUM, 'd1']]);
	});

	for (const code of [null, 10008])
		test(`a 404 that does not name the channel keeps the thread and opens no second post (code ${code})`, async () => {
			const w = linked();
			w.discord.failOnce.set('sendMessage', refusal(404, code));
			const deliveries = await w.notify(created());
			await expect(runAll(deliveries)).rejects.toBeInstanceOf(DiscordApiError);
			expect(w.discord.callsOf('createForumPost')).toEqual([]);
			expect(boundThreads(w.links)).toEqual([[FORUM, 't1']]);
		});

	test('a mention outside a comment is not left to the thread', async () => {
		const w = linked();
		await runAll(await w.notify(agentMention(null)));
		expect(sent(w.discord).map(([channel]) => channel)).toEqual(['t1']);
		expect(w.plane.activities.at(-1)?.body).toBe(`→ Discord: ${FORUM}`);
	});

	test.each([
		['created', created({ assignees: [BOB] }, BOT)],
		['updated', updated({ stateId: S_STARTED }, { stateId: S_DONE }, BOT)],
		['comment', comment(mentionHtml(BOB), BOT)],
	])(
		'the bot’s own change is skipped before Plane is asked about the item (%s)',
		async (_, event) => {
			const channels = [route(TEXT)];
			const w = setup(channels, {
				...tenantOf(channels),
				hiddenLabels: [{ projectId: PROJECT, labelId: ID(40) }],
			});
			let asked = 0;
			const read = w.plane.getWorkItem.bind(w.plane);
			w.plane.getWorkItem = async (...args) => {
				asked++;
				return read(...args);
			};
			expect(await w.notify(event)).toEqual([]);
			expect(asked).toBe(0);
			expect(w.logs).toEqual([
				{ event: 'notify.skip', tenant: 'initech', reason: 'own', eventKey: event.eventKey },
			]);
		},
	);

	test('the bot’s own change in a hidden project keeps the reason hidden_project', async () => {
		const channels = [route(TEXT)];
		const w = setup(channels, { ...tenantOf(channels), hiddenProjects: [PROJECT] });
		let asked = 0;
		w.plane.botUserId = async () => {
			asked++;
			return BOT;
		};
		expect(await w.notify(created({ assignees: [BOB] }, BOT))).toEqual([]);
		expect(asked).toBe(0);
		expect(w.logs.map((e) => [e.event, e.reason])).toEqual([['notify.skip', 'hidden_project']]);
	});

	test.each(['created', 'adopted'])(
		'a webhook is remembered before the first post through it (%s)',
		async (origin) => {
			const w = linked();
			if (origin === 'adopted')
				w.discord.webhooks.set(FORUM, [
					{ id: 'wh-ours', token: 'tok-o', applicationId: w.discord.applicationId },
				]);
			const from = (webhookId: string) =>
				w.links.incoming({
					id: '444444444444444441',
					channelId: 't1',
					guildId: null,
					type: 0,
					content: 'x',
					author: { id: webhookId, name: 'Carol', bot: true },
					webhookId,
					applicationId: null,
					attachments: [],
					mentions: [],
				});
			const seen: unknown[] = [];
			const execute = w.discord.executeWebhook.bind(w.discord);
			w.discord.executeWebhook = async (...args) => {
				seen.push([from(args[0]), from('foreign-hook')?.threadId]);
				return execute(...args);
			};
			await runAll(await w.notify(comment('<p>x</p>')));
			expect(seen).toEqual([[null, 't1']]);
			expect(w.discord.callsOf('createWebhook')).toHaveLength(origin === 'created' ? 1 : 0);
		},
	);

	for (const method of ['listChannelWebhooks', 'createWebhook'] as const)
		test(`an unknown channel answered by ${method} is not about the thread`, async () => {
			const w = linked();
			w.discord.failures.set(method, refusal(404, 10003));
			const deliveries = await w.notify(comment('<p>x</p>'));
			await expect(runAll(deliveries)).rejects.toMatchObject({ status: 404 });
			expect(boundThreads(w.links)).toEqual([[FORUM, 't1']]);
		});

	test('each forum gets a post of its own and keeps its own thread', async () => {
		const w = setup([route(FORUM), route(FORUM_2)]);
		await runAll(await w.notify(created()));
		expect(w.discord.callsOf('createForumPost')).toHaveLength(2);
		expect(boundThreads(w.links)).toEqual([
			[FORUM, 'd1'],
			[FORUM_2, 'd2'],
		]);
	});

	test('a delivery built before the post existed still writes into it', async () => {
		const w = setup([route(FORUM)]);
		const opening = await w.notify(created());
		const closing = await w.notify(updated({ stateId: S_STARTED }, { stateId: S_DONE }));
		await runAll(opening);
		await runAll(closing);
		expect(w.discord.callsOf('createForumPost')).toHaveLength(1);
		expect(sent(w.discord).map(([channel]) => channel)).toEqual(['d1']);
	});
});
