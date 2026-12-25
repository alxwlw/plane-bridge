import { describe, expect, test } from 'bun:test';

import type { GatewayMessage } from '../src/discord/gateway.ts';
import { DiscordApiError } from '../src/discord/rest.ts';
import { webhookAvatar, webhookUsername } from '../src/notify.ts';
import { userMap } from '../src/text.ts';
import { createThreadSync } from '../src/thread-sync.ts';
import {
	agentMention,
	ALICE,
	BOB,
	BOT,
	CAROL,
	comment,
	created,
	D_ALICE,
	D_BOB,
	english,
	FORUM,
	FORUM_2,
	ID,
	ITEM,
	mentionHtml,
	mentionTag,
	PLANE_URL,
	PROJECT,
	route,
	runAll,
	sent,
	setup,
	tenantOf,
	TEXT,
	bindThread,
	boundThreads,
} from './notify-world.ts';

const THREAD = '140000000000000001';
const THREAD_2 = '140000000000000002';
const AVATAR = 'https://cdn.example.com/carol.png';

const bound = (channels = [route(FORUM)]) => {
	const w = setup(channels);
	bindThread(w.links, FORUM, THREAD);
	w.plane.members = [
		{ id: ALICE, displayName: 'Alice', avatarUrl: null },
		{ id: BOB, displayName: 'Bob', avatarUrl: null },
		{ id: CAROL, displayName: 'Carol', avatarUrl: AVATAR },
	];
	return w;
};
const webhookCalls = (w: ReturnType<typeof bound>) => w.discord.callsOf('executeWebhook');
const OLD_HOOK = { id: 'wh-old', token: 'tok-old' };
/** A message a webhook posted into `THREAD`, as the Gateway delivers it. */
const webhookMessage = (webhookId: string): GatewayMessage => ({
	id: '444444444444444441',
	channelId: THREAD,
	guildId: null,
	type: 0,
	content: 'из Plane',
	author: { id: webhookId, name: 'Carol', bot: true },
	webhookId,
	applicationId: null,
	attachments: [],
	mentions: [],
});

describe('createNotifier: two hosts', () => {
	const urls = { planeUrl: 'https://api.example.com', planeWebUrl: 'https://app.example.com' };
	test('a channel notification links to the web address; a root-path avatar joins PLANE_URL', async () => {
		const text = setup([route(TEXT)], undefined, urls);
		await runAll(await text.notify(created()));
		expect(sent(text.discord)).toEqual([
			[
				TEXT,
				{
					content: expect.stringContaining('<https://app.example.com/example-ws/browse/LAB-41/>'),
				},
			],
		]);
		const w = setup([route(FORUM)], undefined, urls);
		bindThread(w.links, FORUM, THREAD);
		w.plane.members = [{ id: CAROL, displayName: 'Carol', avatarUrl: '/api/assets/v2/static/1/' }];
		await runAll(await w.notify(comment('<p>x</p>')));
		expect(webhookCalls(w)[0]![3]).toEqual({
			content: 'x',
			username: 'Carol',
			avatarUrl: 'https://api.example.com/api/assets/v2/static/1/',
		});
	});
});

describe('createNotifier: comment.created → тред', () => {
	test('комментарий человека по задаче с тредом → сообщение webhook в тред с именем и аватаром автора', async () => {
		const w = bound();
		await runAll(await w.notify(comment('<p>Готово, проверьте</p>')));
		expect(w.discord.callsOf('createWebhook')).toEqual([[FORUM, 'Plane']]);
		const made = w.links.webhookOf(FORUM)!;
		expect(webhookCalls(w)).toEqual([
			[
				made.id,
				made.token,
				THREAD,
				{ content: 'Готово, проверьте', username: 'Carol', avatarUrl: AVATAR },
			],
		]);
		// nothing went through the bot's own sendMessage
		expect(sent(w.discord)).toEqual([]);
	});

	test('упоминания в тексте: человек из таблицы → <@id>, остальные → @имя', async () => {
		const w = bound();
		await runAll(
			await w.notify(comment(`<p>${mentionTag(ALICE)} и ${mentionTag(CAROL, 'm')}</p>`, BOB)),
		);
		const msg = webhookCalls(w).map((c) => (c[3] as { content: string }).content);
		expect(msg).toEqual([`<@${D_ALICE}> и @Carol`]);
	});

	test('упоминание человека без имени в Plane → «@кто-то»', async () => {
		const w = bound();
		w.plane.members = [{ id: ID(98), displayName: '', avatarUrl: null }];
		await runAll(await w.notify(comment(`<p>${mentionTag(ID(98))}</p>`, BOB)));
		expect((webhookCalls(w)[0]![3] as { content: string }).content).toBe('@кто-то');
	});

	test('an unmapped mention in a relayed comment is @someone in English', async () => {
		const w = setup([route(FORUM)], english(tenantOf([route(FORUM)])));
		bindThread(w.links, FORUM, THREAD);
		w.plane.members = [{ id: ID(98), displayName: '', avatarUrl: null }];
		await runAll(await w.notify(comment(`<p>${mentionTag(ID(98))}</p>`, BOB)));
		expect((webhookCalls(w)[0]![3] as { content: string }).content).toBe('@someone');
	});

	test('комментарий задачи со скрытой меткой в тред не уходит', async () => {
		const w = bound();
		w.tenant.hiddenLabels = [{ projectId: PROJECT, labelId: ID(40) }];
		w.plane.items.get(ITEM)!.labels = [ID(40)];
		expect(await w.notify(comment('<p>текст</p>'))).toEqual([]);
		expect(w.discord.calls).toEqual([]);
		expect(w.logs.map((l) => l.reason)).toEqual(['hidden_label']);
	});

	test('комментарий бота → ничего', async () => {
		const w = bound();
		expect(await w.notify(comment('<p>эхо</p>', BOT))).toEqual([]);
		expect(w.discord.calls).toEqual([]);
		expect(w.logs.some((l) => l.event === 'notify.skip' && l.reason === 'own')).toBe(true);
	});

	test('имя с «Discord» или «clyde» вычищено; пустое → «Plane»', async () => {
		const w = bound();
		w.plane.members = [
			{ id: ALICE, displayName: 'Discord Алиса', avatarUrl: null },
			{ id: BOB, displayName: 'CLYDE', avatarUrl: null },
			{ id: CAROL, displayName: 'Bo DiScOrD clyde  Bo', avatarUrl: null },
		];
		for (const actor of [ALICE, BOB, CAROL, ID(77)])
			await runAll(await w.notify(comment('<p>текст</p>', actor)));
		expect(webhookCalls(w).map((c) => (c[3] as { username: string }).username)).toEqual([
			'Алиса',
			'Plane',
			'Bo Bo',
			'Plane',
		]);
	});

	test('имя и аватар: длинное имя режется до 80, не-https и относительный аватар отбрасываются', () => {
		expect(webhookUsername('я'.repeat(100))).toBe('я'.repeat(79) + '…');
		expect(webhookUsername(undefined)).toBe('Plane');
		expect(webhookAvatar(AVATAR, PLANE_URL)).toBe(AVATAR);
		expect(webhookAvatar('http://cdn.example.com/a.png', PLANE_URL)).toBeUndefined();
		expect(webhookAvatar('media/a.png', PLANE_URL)).toBeUndefined();
		expect(webhookAvatar('javascript:alert(1)', PLANE_URL)).toBeUndefined();
		expect(webhookAvatar('', PLANE_URL)).toBeUndefined();
		expect(webhookAvatar(null, PLANE_URL)).toBeUndefined();
	});

	test('аватар: путь от корня инстанса разрешается от planeUrl, только в https', () => {
		const path = '/api/assets/v2/static/u/';
		const full = 'https://plane.example.com/api/assets/v2/static/u/';
		expect(webhookAvatar(path, PLANE_URL)).toBe(full);
		expect(webhookAvatar(path, 'https://plane.example.com/')).toBe(full);
		expect(webhookAvatar(path, 'https://plane.example.com/sub//')).toBe(
			'https://plane.example.com/sub/api/assets/v2/static/u/',
		);
		expect(webhookAvatar('//evil.example/x.png', PLANE_URL)).toBeUndefined();
		expect(webhookAvatar(path, 'http://plane.example.com')).toBeUndefined();
		expect(
			webhookAvatar('http://plane.example.com/a.png', 'http://plane.example.com'),
		).toBeUndefined();
	});

	test('имя: остатки после вычистки не склеиваются в запрещённое слово', () => {
		for (const n of ['disdiscordcord', 'DiscClydeord', 'clclydeyde'])
			expect(webhookUsername(n)).not.toMatch(/discord|clyde/i);
		expect(webhookUsername('disdiscordcord')).toBe('Plane');
	});

	test('аватар: возвращается разобранный href, а не исходная строка', () => {
		expect(webhookAvatar(' https://cdn.example.com/a.png', PLANE_URL)).toBe(
			'https://cdn.example.com/a.png',
		);
	});

	test('относительный avatar_url Plane → в webhook уходит абсолютный https', async () => {
		const w = bound();
		w.plane.members = [{ id: CAROL, displayName: 'Carol', avatarUrl: '/api/assets/v2/static/c/' }];
		await runAll(await w.notify(comment('<p>x</p>')));
		expect(webhookCalls(w)[0]![3]).toEqual({
			content: 'x',
			username: 'Carol',
			avatarUrl: `${PLANE_URL}/api/assets/v2/static/c/`,
		});
	});

	test('аватар не https → в webhook нет avatarUrl', async () => {
		const w = bound();
		w.plane.members = [{ id: CAROL, displayName: 'Carol', avatarUrl: 'media/c.png' }];
		await runAll(await w.notify(comment('<p>x</p>')));
		expect(webhookCalls(w)[0]![3]).toEqual({ content: 'x', username: 'Carol' });
	});

	test('текст пуст после перевода → сообщения нет', async () => {
		const w = bound();
		expect(await w.notify(comment('<p> </p>'))).toEqual([]);
		expect(w.discord.calls).toEqual([]);
	});

	test('задача без треда → ничего (как раньше)', async () => {
		const w = setup([route(FORUM)]);
		expect(await w.notify(comment('<p>тихо</p>'))).toEqual([]);
	});

	test('два треда задачи в двух каналах → по доставке на тред, webhook у каждого канала свой', async () => {
		const w = bound([route(FORUM), route(FORUM_2)]);
		bindThread(w.links, FORUM_2, THREAD_2);
		const deliveries = await w.notify(comment('<p>всем</p>'));
		expect(deliveries.map((d) => d.label)).toEqual([
			`comment.created:c1→thread:${THREAD}`,
			`comment.created:c1→thread:${THREAD_2}`,
		]);
		await runAll(deliveries);
		const a = w.links.webhookOf(FORUM)!;
		const b = w.links.webhookOf(FORUM_2)!;
		expect(a.id).not.toBe(b.id);
		expect(webhookCalls(w).map((c) => [c[0], c[2]])).toEqual([
			[a.id, THREAD],
			[b.id, THREAD_2],
		]);
	});

	test('упоминание человека в комментарии с тредом → и DM, и сообщение в тред', async () => {
		const w = bound();
		const deliveries = await w.notify(comment(mentionHtml(BOB), ALICE));
		expect(deliveries.map((d) => d.label).sort()).toEqual([
			`comment.created:c1→dm:${D_BOB}`,
			`comment.created:c1→thread:${THREAD}`,
		]);
	});

	test('эхо webhook, созданного доставкой, не становится комментарием', async () => {
		const w = bound();
		await runAll(await w.notify(comment('<p>из Plane</p>')));
		const made = w.links.webhookOf(FORUM)!;
		const rt = {
			tenant: w.tenant,
			plane: w.plane,
			users: userMap(w.tenant.users),
			projects: async () => w.plane.projects,
			states: async () => [],
			members: async () => w.plane.members,
		};
		const sync = createThreadSync({
			runtimes: new Map([['initech', rt]]),
			links: w.links,
			log: () => {},
		});
		await sync(webhookMessage(made.id));
		expect(w.plane.createdComments).toEqual([]);

		// the same after the webhook was recreated: the new one is recorded too
		w.discord.failOnce.set('executeWebhook', new DiscordApiError(404, 'POST', '/x', 10015));
		// the webhook is really gone in Discord: it is no longer listed
		w.discord.webhooks.delete(FORUM);
		await runAll(await w.notify(comment('<p>ещё</p>')));
		const fresh = w.links.webhookOf(FORUM)!;
		expect(fresh.id).not.toBe(made.id);
		await sync(webhookMessage(fresh.id));
		expect(w.plane.createdComments).toEqual([]);
		// positive control: a foreign webhook's message does become a comment
		await sync(webhookMessage('foreign-hook'));
		expect(w.plane.createdComments).toHaveLength(1);
	});
});

describe('createNotifier: удалённый тред', () => {
	const gone = () => {
		const w = setup([route(TEXT)]);
		bindThread(w.links, TEXT, THREAD);
		w.links.rememberWebhook(TEXT, OLD_HOOK);
		w.plane.members = [{ id: CAROL, displayName: 'Carol', avatarUrl: null }];
		w.plane.comments.push({
			id: ID(200),
			html: '<p>привет</p>',
			actorId: ALICE,
			externalSource: null,
			externalId: null,
			projectId: PROJECT,
			workItemId: ITEM,
		});
		return w;
	};

	test('executeWebhook 404/10003 → привязка снята, лог thread_gone, run() без ошибки; упоминание бота идёт в канал', async () => {
		const w = gone();
		// with the thread bound the mention is left to the thread sync
		const before = await w.notify(agentMention());
		await runAll(before);
		expect(sent(w.discord)).toEqual([]);
		expect(w.plane.activities.at(-1)?.body).toBe('→ Discord: в тред задачи');

		w.discord.failures.set(
			'executeWebhook',
			new DiscordApiError(404, 'POST', '/webhooks/wh-old/:token', 10003),
		);
		const [d] = await w.notify(comment('<p>в пустоту</p>'));
		await d!.run();
		expect(boundThreads(w.links)).toEqual([]);
		expect(w.logs.filter((l) => l.event === 'notify.thread_gone')).toEqual([
			{
				event: 'notify.thread_gone',
				level: 'warn',
				tenant: 'initech',
				channel: TEXT,
				thread: THREAD,
			},
		]);
		expect(await w.notify(comment('<p>ещё</p>'))).toEqual([]);

		await runAll(await w.notify(agentMention()));
		expect(sent(w.discord).map(([channel]) => channel)).toEqual([TEXT]);
		expect(w.plane.activities.at(-1)?.body).toBe(`→ Discord: ${TEXT}`);
	});
});

describe('createNotifier: agent.mention и треды', () => {
	const withComment = (w: ReturnType<typeof setup>) =>
		w.plane.comments.push({
			id: ID(200),
			html: '<p>привет</p>',
			actorId: ALICE,
			externalSource: null,
			externalId: null,
			projectId: PROJECT,
			workItemId: ITEM,
		});

	test('упоминание бота по задаче с привязанным тредом → сообщения 1a в этот канал нет', async () => {
		const w = setup([route(FORUM), route(TEXT)]);
		withComment(w);
		bindThread(w.links, FORUM, THREAD);
		const deliveries = await w.notify(agentMention());
		await runAll(deliveries);
		expect(sent(w.discord).map(([channel]) => channel)).toEqual([TEXT]);
		expect(w.discord.callsOf('createForumPost')).toEqual([]);
		expect(w.plane.activities.map((a) => a.body)).toEqual([`→ Discord: ${TEXT}`]);
	});

	test('все каналы упоминания с тредом → только ответ в Agent Run', async () => {
		const w = setup([route(FORUM)]);
		withComment(w);
		bindThread(w.links, FORUM, THREAD);
		const deliveries = await w.notify(agentMention());
		expect(deliveries.map((d) => d.label)).toEqual(['agent_run:r1→run:' + ID(300)]);
		await runAll(deliveries);
		expect(w.discord.calls).toEqual([]);
		expect(w.plane.activities.map((a) => a.body)).toEqual(['→ Discord: в тред задачи']);
	});

	test('тред другой задачи канал не закрывает', async () => {
		const w = setup([route(FORUM)]);
		withComment(w);
		bindThread(w.links, FORUM, THREAD, ID(101));
		await runAll(await w.notify(agentMention()));
		expect(w.discord.callsOf('createForumPost')).toHaveLength(1);
	});
});
