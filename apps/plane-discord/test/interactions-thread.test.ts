import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PlaneApiError } from '@alxwlw/plane-app/http';
import { CYRILLIC } from '@alxwlw/plane-kit/testing';
import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';

import { DiscordApiError } from '../src/discord/rest.ts';
import { messages } from '../src/i18n.ts';
import { Store } from '../src/store.ts';
import { chatInputPayload, commandPayload } from './discord-harness.ts';
import {
	field,
	FORUM,
	GUILD,
	MAPPED,
	msg,
	open,
	P_ENG,
	P_HIDDEN,
	P_LAB,
	setup,
	submitCreate,
	THREAD,
	type World,
} from './interactions-world.ts';

const OTHER_THREAD = '222222222222222230';
const CHANNEL_ANNOUNCE = '222222222222222231';

const threadChannel = (id: string, type = 11, parentId = MAPPED) => ({
	id,
	type,
	parent_id: parentId,
});

const refusals = (w: World) =>
	w.logs
		.filter((l) => l.event === 'ix.refused')
		.map((l) => {
			expect(l.tenant).toBe('initech');
			return { interaction: l.interaction, reason: l.reason };
		});

const link = (w: World, key: unknown, channel: Record<string, unknown> = threadChannel(THREAD)) =>
	w.ask(
		chatInputPayload({
			id: w.ids.next(),
			guildId: GUILD,
			name: 'plane-link',
			channel,
			options: key === undefined ? [] : [{ name: 'key', type: 3, value: key }],
		}),
	);

function seed(w: World, over: { id: string; projectId?: string; seq: number; name?: string }) {
	w.plane.items.set(over.id, {
		id: over.id,
		projectId: over.projectId ?? P_LAB,
		sequenceId: over.seq,
		name: over.name ?? 'Починить вход',
		stateId: '',
		assignees: [],
		priority: 'none',
		descriptionHtml: null,
	});
}

describe('тред из ответа бота (1c)', () => {
	test('create в текстовом канале → тред на ответе бота «LAB-41 Название», связь в store', async () => {
		const w = await setup();
		const { customId } = await open(w, { channel: { id: MAPPED, type: 0 } });
		await submitCreate(w, customId, { title: 'Починить вход' });
		await w.settle();
		const reply = 'd1';
		expect(w.discord.callsOf('startThreadFromMessage')).toEqual([
			[MAPPED, reply, 'LAB-1 Починить вход'],
		]);
		const itemId = w.plane.createdItems[0]!.id;
		expect(w.links.ofItem('initech', itemId)).toEqual([
			{ tenant: 'initech', workItemId: itemId, channelId: MAPPED, threadId: 'd2' },
		]);
		expect(await w.projectOf('d2')).toBe(P_LAB);
	});

	test('create в канале объявлений (тип 5) → тред тоже открывается', async () => {
		const w = await setup();
		const { customId } = await open(w, { channel: { id: MAPPED, type: 5 } });
		await submitCreate(w, customId, { title: 'T' });
		await w.settle();
		expect(w.discord.callsOf('startThreadFromMessage')).toHaveLength(1);
	});

	test('create в треде → нового треда нет', async () => {
		const w = await setup();
		const { customId } = await open(w, { channel: threadChannel(THREAD) });
		await submitCreate(w, customId, { title: 'T' });
		await w.settle();
		expect(w.discord.callsOf('sendMessage')).toHaveLength(1);
		expect(w.discord.callsOf('startThreadFromMessage')).toEqual([]);
		expect(w.linkOf('d2')).toBeNull();
	});

	test('create: ошибка startThread → лог ix.thread_failed, ответ на месте', async () => {
		const w = await setup();
		w.discord.failures.set(
			'startThreadFromMessage',
			new DiscordApiError(403, 'POST', '/channels/:id/messages/:id/threads', 50013),
		);
		const { customId } = await open(w);
		await submitCreate(w, customId, { title: 'T' });
		await w.settle();
		expect(w.logs).toContainEqual({
			event: 'ix.thread_failed',
			level: 'warn',
			tenant: 'initech',
			status: 403,
			code: 50013,
		});
		expect(w.discord.callsOf('sendMessage')).toHaveLength(1);
		expect(w.discord.callsOf('deleteOriginal')).toHaveLength(1);
		expect(w.linkOf('d2')).toBeNull();
		expect(w.logs.map((l) => l.event)).toContain('ix.done');
	});

	test('create: не-Discord ошибка при открытии треда не глотается → «Не получилось»', async () => {
		const w = await setup();
		w.discord.startThreadFromMessage = async () => {
			throw new Error('boom');
		};
		const { customId } = await open(w);
		await submitCreate(w, customId, { title: 'T' });
		await w.settle();
		expect(w.logs.map((l) => l.event)).toContain('ix.failed');
		expect(w.discord.callsOf('editOriginal')[0]?.[1]).toEqual({
			content: 'Не получилось: внутренняя ошибка.',
		});
	});

	test('create: «Уже есть» (повтор) → второго треда нет', async () => {
		const w = await setup();
		const first = await open(w);
		await submitCreate(w, first.customId, { title: 'T' });
		await w.settle();
		const again = await open(w);
		await submitCreate(w, again.customId, { title: 'T' });
		await w.settle();
		expect(w.discord.callsOf('startThreadFromMessage')).toHaveLength(1);
	});
});

describe('«Создать задачу» в треде', () => {
	test('тред типа 10, 11, 12 маршрутизируется по родителю: проект из маппинга, без select', async () => {
		for (const type of [10, 11, 12]) {
			const w = await setup();
			const { body } = await open(w, { channel: threadChannel(THREAD, type) });
			expect(body.type).toBe(9);
			expect(field(body, 'project')).toBeUndefined();
			expect(field(body, 'title')).toBeDefined();
		}
	});
});

describe('/plane-link', () => {
	test('в треде → связь; другая задача в тот же тред → ephemeral «уже привязан»', async () => {
		const w = await setup();
		seed(w, { id: 'w40', seq: 40 });
		seed(w, { id: 'w41', seq: 41, name: 'Другое' });
		const res = await link(w, ' lab-40 ');
		await w.settle();
		expect(res.body).toEqual({ type: 5 });
		expect(w.discord.callsOf('editOriginal')).toEqual([
			[
				'tok-900000000000000001',
				{
					content:
						'Тред привязан к [`LAB-40` «Починить вход»](<https://plane.example.com/example-ws/browse/LAB-40/>).',
				},
			],
		]);
		expect(w.links.ofItem('initech', 'w40')).toEqual([
			{ tenant: 'initech', workItemId: 'w40', channelId: MAPPED, threadId: THREAD },
		]);
		expect(await w.projectOf(THREAD)).toBe(P_LAB);

		await link(w, 'LAB-41');
		await w.settle();
		expect(w.discord.callsOf('deleteOriginal')).toEqual([['tok-900000000000000002']]);
		expect(w.discord.callsOf('followup')).toEqual([
			['tok-900000000000000002', { content: 'Тред уже привязан к LAB-40.', ephemeral: true }],
		]);
		expect(w.linkOf(THREAD)?.workItemId).toBe('w40');
		expect(w.logs.filter((l) => l.event === 'ix.done').map((l) => l.result)).toEqual([
			'linked',
			'already_linked',
		]);
	});

	for (const [label, itemId] of [
		['той же задачей', 'w40'],
		['другой задачей', 'w41'],
	] as const)
		test(`/plane-link: тред записан под прежним id тенанта с ${label} → привязан заново`, async () => {
			const w = await setup();
			seed(w, { id: 'w40', seq: 40 });
			seed(w, { id: 'w41', seq: 41, name: 'Другое' });
			w.links.bind({
				tenant: 'renamed',
				workItemId: itemId,
				channelId: MAPPED,
				threadId: THREAD,
				projectId: P_LAB,
			});
			await link(w, 'LAB-40');
			await w.settle();
			expect(w.linkOf(THREAD)).toEqual({
				tenant: 'initech',
				workItemId: 'w40',
				channelId: MAPPED,
				threadId: THREAD,
			});
			expect(await w.projectOf(THREAD)).toBe(P_LAB);
			expect(w.links.ofItem('renamed', itemId)).toEqual([]);
			expect(w.discord.callsOf('editOriginal')).toHaveLength(1);
			expect(w.discord.callsOf('followup')).toEqual([]);
		});

	test('/plane-link → бот входит в тред перед привязкой (в приватном треде тоже)', async () => {
		const w = await setup();
		seed(w, { id: 'w40', seq: 40 });
		let boundAtJoin: unknown = 'not called';
		const join = w.discord.joinThread.bind(w.discord);
		w.discord.joinThread = async (id) => {
			boundAtJoin = w.linkOf(id);
			return join(id);
		};
		await link(w, 'LAB-40', threadChannel(THREAD, 12));
		await w.settle();
		expect(boundAtJoin).toBeNull();
		expect(w.discord.callsOf('joinThread')).toEqual([[THREAD]]);
		expect(w.linkOf(THREAD)?.workItemId).toBe('w40');
	});

	test('/plane-link: join отказан → связи нет, ephemeral с просьбой добавить бота', async () => {
		const w = await setup();
		seed(w, { id: 'w40', seq: 40 });
		w.discord.failures.set('joinThread', new DiscordApiError(403, 'PUT', '/channels/:id', 50001));
		await link(w, 'LAB-40', threadChannel(THREAD, 12));
		await w.settle();
		expect(w.linkOf(THREAD)).toBeNull();
		expect(w.discord.callsOf('editOriginal')).toEqual([]);
		expect(w.discord.callsOf('deleteOriginal')).toEqual([['tok-900000000000000001']]);
		expect(w.discord.callsOf('followup')).toEqual([
			[
				'tok-900000000000000001',
				{ content: 'Не могу войти в тред: добавь @Plane в тред и повтори.', ephemeral: true },
			],
		]);
		expect(w.logs.find((l) => l.event === 'ix.join_failed')).toMatchObject({
			level: 'warn',
			status: 403,
			code: 50001,
		});
		expect(w.logs.filter((l) => l.event === 'ix.done').map((l) => l.result)).toEqual([
			'join_failed',
		]);
	});

	test('/plane-link: join 503 → «Не получилось…», связи нет', async () => {
		const w = await setup();
		seed(w, { id: 'w40', seq: 40 });
		w.discord.failures.set('joinThread', new DiscordApiError(503, 'PUT', '/channels/:id'));
		await link(w, 'LAB-40');
		await w.settle();
		expect(w.linkOf(THREAD)).toBeNull();
		expect(w.discord.callsOf('followup')).toEqual([
			[
				'tok-900000000000000001',
				{ content: 'Не получилось: Discord ответил 503.', ephemeral: true },
			],
		]);
		expect(w.logs.find((l) => l.event === 'ix.join_failed')).toMatchObject({
			status: 503,
			code: null,
		});
	});

	test('/plane-link: join отказан только статусом 403 или только кодом 50001 → просьба добавить бота', async () => {
		for (const error of [
			new DiscordApiError(403, 'PUT', '/channels/:id'),
			new DiscordApiError(400, 'PUT', '/channels/:id', 50001),
		]) {
			const w = await setup();
			seed(w, { id: 'w40', seq: 40 });
			w.discord.failures.set('joinThread', error);
			await link(w, 'LAB-40');
			await w.settle();
			expect(w.discord.callsOf('followup')[0]?.[1]).toMatchObject({
				content: 'Не могу войти в тред: добавь @Plane в тред и повтори.',
			});
		}
	});

	test('/plane-link: join отказан кодом 10003 → просьба добавить бота', async () => {
		const w = await setup();
		seed(w, { id: 'w40', seq: 40 });
		w.discord.failures.set('joinThread', new DiscordApiError(404, 'PUT', '/channels/:id', 10003));
		await link(w, 'LAB-40');
		await w.settle();
		expect(w.discord.callsOf('followup')[0]?.[1]).toMatchObject({
			content: 'Не могу войти в тред: добавь @Plane в тред и повтори.',
		});
	});

	test('/plane-link: две команды с разными ключами в одном треде, пока идёт join → вторая получает «уже привязан»', async () => {
		const w = await setup();
		seed(w, { id: 'w40', seq: 40 });
		seed(w, { id: 'w41', seq: 41, name: 'Другое' });
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => (release = resolve));
		let arrived = 0;
		let bothIn: () => void = () => {};
		const both = new Promise<void>((resolve) => (bothIn = resolve));
		w.discord.joinThread = async () => {
			if (++arrived === 2) bothIn();
			await gate;
		};
		await link(w, 'LAB-40');
		await link(w, 'LAB-41');
		await both;
		release();
		await w.settle();
		expect(w.linkOf(THREAD)?.workItemId).toBe('w40');
		expect(w.discord.callsOf('followup')).toEqual([
			['tok-900000000000000002', { content: 'Тред уже привязан к LAB-40.', ephemeral: true }],
		]);
		expect(w.logs.some((l) => l.event === 'ix.failed')).toBe(false);
	});

	test('/plane-link: сбой join не от Discord API → связи нет, ix.failed', async () => {
		const w = await setup();
		seed(w, { id: 'w40', seq: 40 });
		w.discord.joinThread = async () => {
			throw new Error('boom');
		};
		await link(w, 'LAB-40');
		await w.settle();
		expect(w.linkOf(THREAD)).toBeNull();
		expect(w.logs.some((l) => l.event === 'ix.failed')).toBe(true);
		expect(w.logs.some((l) => l.event === 'ix.join_failed')).toBe(false);
	});

	test('тот же ключ в уже привязанном треде → снова «привязан»', async () => {
		const w = await setup();
		seed(w, { id: 'w40', seq: 40 });
		await link(w, 'LAB-40');
		await link(w, 'LAB-40');
		await w.settle();
		expect(w.discord.callsOf('editOriginal')).toHaveLength(2);
		expect(w.discord.callsOf('followup')).toEqual([]);
	});

	test('тот же ключ в другом треде того же канала → связь переезжает на новый тред', async () => {
		const w = await setup();
		seed(w, { id: 'w40', seq: 40 });
		await link(w, 'LAB-40');
		await link(w, 'LAB-40', threadChannel(OTHER_THREAD));
		await w.settle();
		expect(w.linkOf(OTHER_THREAD)?.workItemId).toBe('w40');
		expect(w.linkOf(THREAD)).toBeNull();
	});

	test('вне треда → ephemeral «Команда работает в треде.», без запросов в Plane', async () => {
		const w = await setup();
		seed(w, { id: 'w40', seq: 40 });
		for (const channel of [{ id: MAPPED, type: 0 }, { id: FORUM, type: 15 }, {}]) {
			const res = await link(w, 'LAB-40', channel);
			expect(res.body.type).toBe(4);
			expect(res.body.data.flags).toBe(64);
			expect(res.body.data.content).toBe('Команда работает в треде.');
		}
		await w.settle();
		expect(w.planeCalls).toEqual([]);
		expect(w.linkOf(THREAD)).toBeNull();
		expect(refusals(w).map((r) => r.reason)).toEqual(['not_thread', 'not_thread', 'not_thread']);
	});

	test('/plane-link неверный ключ → сразу ephemeral, ни одного вызова Plane', async () => {
		const w = await setup();
		for (const key of ['abc', '', 42, undefined, 'LAB-' + '9'.repeat(30)]) {
			const res = await link(w, key);
			expect(res.body.type).toBe(4);
			expect(res.body.data.flags).toBe(64);
			expect(res.body.data.content).toBe('Нужен ключ вида LAB-40.');
		}
		await w.settle();
		expect(w.planeCalls).toEqual([]);
		expect(refusals(w).map((r) => r.reason)).toEqual(Array(5).fill('bad_key'));
	});

	test('/plane-link ключ скрытого проекта → как несуществующий', async () => {
		const w = await setup();
		seed(w, { id: 'wz', projectId: P_HIDDEN, seq: 7 });
		await link(w, 'ZEN-7');
		await link(w, 'LAB-999');
		await w.settle();
		const texts = w.discord.callsOf('followup').map((c) => (c[1] as { content: string }).content);
		expect(texts).toEqual(['Задача ZEN-7 не найдена.', 'Задача LAB-999 не найдена.']);
		expect(w.discord.callsOf('deleteOriginal')).toEqual([
			['tok-900000000000000001'],
			['tok-900000000000000002'],
		]);
		expect(w.discord.callsOf('followup').map((c) => c[0])).toEqual([
			'tok-900000000000000001',
			'tok-900000000000000002',
		]);
		const done = (result: string, interaction: string) => ({
			event: 'ix.done',
			tenant: 'initech',
			interaction,
			kind: 'link',
			result,
			ms: 0,
		});
		expect(w.logs.filter((l) => l.event === 'ix.done')).toEqual([
			done('not_found', '900000000000000001'),
			done('not_found', '900000000000000002'),
		]);
		expect(w.linkOf(THREAD)).toBeNull();
	});

	test('/plane-link в треде канала объявлений (тип 10) → связь', async () => {
		const w = await setup();
		seed(w, { id: 'w40', seq: 40 });
		await link(w, 'LAB-40', threadChannel(OTHER_THREAD, 10, CHANNEL_ANNOUNCE));
		await w.settle();
		expect(w.links.ofItem('initech', 'w40')).toEqual([
			{ tenant: 'initech', workItemId: 'w40', channelId: CHANNEL_ANNOUNCE, threadId: OTHER_THREAD },
		]);
		expect(await w.projectOf(OTHER_THREAD)).toBe(P_LAB);
	});

	/** A row written before projects were recorded: the interface cannot write one. */
	async function withOldRow(run: (w: World) => Promise<void>): Promise<void> {
		const dir = mkdtempSync(join(tmpdir(), 'plane-discord-ix-'));
		try {
			const path = join(dir, 'state.sqlite');
			const w = await setup({ store: new Store(path) });
			const db = new Database(path);
			db.query(
				'INSERT INTO threads (tenant, work_item_id, channel_id, thread_id) VALUES (?, ?, ?, ?)',
			).run('initech', 'w41', MAPPED, THREAD);
			db.close();
			seed(w, { id: 'w40', seq: 40 });
			seed(w, { id: 'w41', seq: 41 });
			await run(w);
			w.store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	test('тред старой строки без проекта держит другая задача → её ключ назван', async () => {
		await withOldRow(async (w) => {
			await link(w, 'LAB-40');
			await w.settle();
			expect(w.discord.callsOf('followup')).toEqual([
				[
					'tok-900000000000000001',
					{ content: messages('ru').threadLinkedTo('LAB-41'), ephemeral: true },
				],
			]);
		});
	});

	test('Plane не отвечает о задаче старой строки → текст без ключа', async () => {
		await withOldRow(async (w) => {
			w.plane.getWorkItem = async () => {
				throw new PlaneApiError(500, 'GET', '/x/');
			};
			await link(w, 'LAB-40');
			await w.settle();
			expect(w.discord.callsOf('followup')).toEqual([
				[
					'tok-900000000000000001',
					{ content: 'Тред уже привязан к другой задаче.', ephemeral: true },
				],
			]);
			expect(w.logs.filter((l) => l.event === 'ix.done').map((l) => l.result)).toEqual([
				'already_linked',
			]);
		});
	});

	test('другая задача из скрытого проекта или недоступная → текст без ключа', async () => {
		const w = await setup();
		seed(w, { id: 'w40', seq: 40 });
		seed(w, { id: 'wz', projectId: P_HIDDEN, seq: 7 });
		w.links.bind({
			tenant: 'initech',
			workItemId: 'wz',
			channelId: MAPPED,
			threadId: THREAD,
			projectId: P_HIDDEN,
		});
		await link(w, 'LAB-40');
		w.links.bind({
			tenant: 'initech',
			workItemId: 'gone',
			channelId: MAPPED,
			threadId: OTHER_THREAD,
			projectId: P_ENG,
		});
		await link(w, 'LAB-40', threadChannel(OTHER_THREAD));
		await w.settle();
		const texts = w.discord.callsOf('followup').map((c) => (c[1] as { content: string }).content);
		expect(texts).toEqual([
			'Тред уже привязан к другой задаче.',
			'Тред уже привязан к другой задаче.',
		]);
	});

	test('приватный тред (12) и канал только в ix.channel_id → связь', async () => {
		const w = await setup();
		seed(w, { id: 'w40', seq: 40 });
		await link(w, 'LAB-40', threadChannel(OTHER_THREAD, 12));
		await w.settle();
		expect(w.linkOf(OTHER_THREAD)?.channelId).toBe(MAPPED);
		const bare = chatInputPayload({
			id: w.ids.next(),
			guildId: GUILD,
			name: 'plane-link',
			channel: { type: 11, parent_id: MAPPED },
			options: [{ name: 'key', type: 3, value: 'LAB-40' }],
		});
		await w.ask({ ...bare, channel_id: THREAD });
		await w.settle();
		// the second thread took the link over: same item, same parent channel
		expect(w.linkOf(THREAD)?.channelId).toBe(MAPPED);
		expect(w.linkOf(OTHER_THREAD)).toBeNull();
	});

	test('тред без id или без parent_id → ephemeral «Не удалось определить канал.», Plane не тронут', async () => {
		const w = await setup();
		for (const channel of [
			{ id: THREAD, type: 11 },
			{ type: 11, parent_id: MAPPED },
		]) {
			const res = await link(w, 'LAB-40', channel);
			expect(res.body.data.content).toBe('Не удалось определить канал.');
		}
		await w.settle();
		expect(w.planeCalls).toEqual([]);
		expect(refusals(w)).toEqual([
			{ interaction: '900000000000000001', reason: 'no_channel' },
			{ interaction: '900000000000000002', reason: 'no_channel' },
		]);
	});

	test('нет токена interaction → ephemeral «Не удалось разобрать запрос Discord.»', async () => {
		const w = await setup();
		const payload = chatInputPayload({
			id: w.ids.next(),
			guildId: GUILD,
			name: 'plane-link',
			channel: threadChannel(THREAD),
			options: [{ name: 'key', type: 3, value: 'LAB-40' }],
		});
		const res = await w.ask({ ...payload, token: undefined });
		expect(res.body.data.content).toBe('Не удалось разобрать запрос Discord.');
		expect(refusals(w)).toEqual([{ interaction: '900000000000000001', reason: 'no_token' }]);
		expect(w.planeCalls).toEqual([]);
	});

	test('message-команда с именем plane-link → «Неизвестная команда», не /plane-link', async () => {
		const w = await setup();
		const res = await w.ask(
			commandPayload({
				id: w.ids.next(),
				guildId: GUILD,
				channel: threadChannel(THREAD),
				name: 'plane-link',
				message: msg(),
			}),
		);
		expect(res.body.data.content).toBe('Неизвестная команда.');
		expect(w.planeCalls).toEqual([]);
	});

	test('editOriginal упал после привязки → связь остаётся, ephemeral «Тред привязан», ix.done linked', async () => {
		const w = await setup();
		seed(w, { id: 'w40', seq: 40 });
		w.discord.failures.set(
			'editOriginal',
			new DiscordApiError(503, 'PATCH', '/webhooks/:app/:token/messages/@original'),
		);
		await link(w, 'LAB-40');
		await w.settle();
		expect(w.linkOf(THREAD)?.workItemId).toBe('w40');
		expect(w.discord.callsOf('followup')).toEqual([
			[
				'tok-900000000000000001',
				{
					content:
						'Тред привязан к [`LAB-40` «Починить вход»](<https://plane.example.com/example-ws/browse/LAB-40/>).',
					ephemeral: true,
				},
			],
		]);
		// the public placeholder does not stay: it is withdrawn like the refusals do
		expect(w.discord.callsOf('deleteOriginal')).toEqual([['tok-900000000000000001']]);
		expect(w.logs).toContainEqual({
			event: 'ix.confirm_failed',
			level: 'warn',
			tenant: 'initech',
			interaction: '900000000000000001',
			kind: 'link',
			status: 503,
			code: null,
		});
		expect(w.logs.filter((l) => l.event === 'ix.done').map((l) => l.result)).toEqual(['linked']);
		expect(w.logs.map((l) => l.event)).not.toContain('ix.failed');
	});

	test('editOriginal и deleteOriginal упали → ephemeral «Тред привязан» всё равно уходит', async () => {
		const w = await setup();
		seed(w, { id: 'w40', seq: 40 });
		w.discord.failures.set('editOriginal', new DiscordApiError(503, 'PATCH', '/x'));
		w.discord.failures.set('deleteOriginal', new DiscordApiError(503, 'DELETE', '/x'));
		await link(w, 'LAB-40');
		await w.settle();
		expect(w.discord.callsOf('deleteOriginal')).toHaveLength(1);
		const followups = w.discord.callsOf('followup') as [
			string,
			{ content: string; ephemeral: boolean },
		][];
		expect(followups).toHaveLength(1);
		expect(followups[0]![1].content).toContain('Тред привязан к');
		expect(followups[0]![1].ephemeral).toBe(true);
		expect(w.logs.map((l) => l.event)).toContain('ix.cleanup_failed');
	});

	test('editOriginal и followup упали → связь и ix.done linked всё равно записаны', async () => {
		const w = await setup();
		seed(w, { id: 'w40', seq: 40 });
		w.discord.failures.set('editOriginal', new DiscordApiError(0, 'PATCH', '/x'));
		w.discord.failures.set('followup', new DiscordApiError(0, 'POST', '/x'));
		await link(w, 'LAB-40');
		await w.settle();
		expect(w.linkOf(THREAD)?.workItemId).toBe('w40');
		expect(w.logs.map((l) => l.event)).toEqual(
			expect.arrayContaining(['ix.confirm_failed', 'ix.reply_failed', 'ix.done']),
		);
		expect(w.logs.filter((l) => l.event === 'ix.done').map((l) => l.result)).toEqual(['linked']);
	});

	test('ошибка Plane → «Не получилось», публичная заглушка удалена, лог ix.failed', async () => {
		const w = await setup();
		w.plane.getWorkItemByKey = async () => {
			throw new Error('boom');
		};
		await link(w, 'LAB-40');
		await w.settle();
		expect(w.discord.callsOf('deleteOriginal')).toEqual([['tok-900000000000000001']]);
		expect(w.discord.callsOf('followup')).toEqual([
			['tok-900000000000000001', { content: 'Не получилось: внутренняя ошибка.', ephemeral: true }],
		]);
		expect(w.logs).toContainEqual({
			event: 'ix.failed',
			level: 'error',
			tenant: 'initech',
			interaction: '900000000000000001',
			kind: 'link',
			error: 'Error',
			status: undefined,
			ms: 0,
		});
		expect(w.linkOf(THREAD)).toBeNull();
	});
});

describe('/plane-link in English', () => {
	const URL = 'https://plane.example.com/example-ws/browse/LAB-40/';
	const linked = `Thread linked to [\`LAB-40\` “Fix login”](<${URL}>).`;

	test('link replies in English', async () => {
		const w = await setup({ locale: 'en' });
		seed(w, { id: 'w40', seq: 40, name: 'Fix login' });
		seed(w, { id: 'w41', seq: 41, name: 'Other' });
		const text = async (res: ReturnType<typeof link>) => (await res).body.data.content;
		expect(await text(link(w, 'LAB-40', threadChannel(THREAD, 0)))).toBe(
			'This command works in a thread.',
		);
		expect(await text(link(w, 'LAB-40', { id: THREAD, type: 11 }))).toBe(
			'Could not determine the channel.',
		);
		expect(await text(link(w, 'abc'))).toBe('Use a key like LAB-40.');
		const payload = chatInputPayload({
			id: w.ids.next(),
			guildId: GUILD,
			name: 'plane-link',
			channel: threadChannel(THREAD),
			options: [{ name: 'key', type: 3, value: 'LAB-40' }],
		});
		expect((await w.ask({ ...payload, token: undefined })).body.data.content).toBe(
			'Could not read the Discord request.',
		);

		await link(w, 'LAB-99');
		await w.settle();
		expect(w.discord.callsOf('followup').at(-1)?.[1]).toEqual({
			content: 'Work item LAB-99 not found.',
			ephemeral: true,
		});

		await link(w, 'LAB-40');
		await w.settle();
		expect(w.discord.callsOf('editOriginal')).toEqual([
			['tok-900000000000000006', { content: linked }],
		]);
		await link(w, 'LAB-41');
		await w.settle();
		expect(w.discord.callsOf('followup').at(-1)?.[1]).toEqual({
			content: 'This thread is already linked to LAB-40.',
			ephemeral: true,
		});
		expect(JSON.stringify(w.discord.calls)).not.toMatch(CYRILLIC);
	});

	test('link replies in English: unknown other item, join refused, failures', async () => {
		const w = await setup({ locale: 'en' });
		seed(w, { id: 'w40', seq: 40, name: 'Fix login' });
		w.links.bind({
			tenant: 'initech',
			workItemId: 'gone',
			channelId: MAPPED,
			threadId: THREAD,
			projectId: P_LAB,
		});
		await link(w, 'LAB-40');
		await w.settle();
		expect(w.discord.callsOf('followup').at(-1)?.[1]).toEqual({
			content: 'This thread is already linked to another work item.',
			ephemeral: true,
		});

		const j = await setup({ locale: 'en' });
		seed(j, { id: 'w40', seq: 40, name: 'Fix login' });
		j.discord.failures.set('joinThread', new DiscordApiError(403, 'PUT', '/channels/:id', 50001));
		await link(j, 'LAB-40');
		await j.settle();
		expect(j.discord.callsOf('followup')).toEqual([
			[
				'tok-900000000000000001',
				{
					content: 'Cannot join the thread: add @Plane to the thread and try again.',
					ephemeral: true,
				},
			],
		]);

		const d = await setup({ locale: 'en' });
		seed(d, { id: 'w40', seq: 40, name: 'Fix login' });
		d.discord.failures.set('joinThread', new DiscordApiError(500, 'PUT', '/channels/:id'));
		await link(d, 'LAB-40');
		await d.settle();
		expect(d.discord.callsOf('followup')[0]?.[1]).toEqual({
			content: 'Failed: Discord answered 500.',
			ephemeral: true,
		});

		const p = await setup({ locale: 'en' });
		p.plane.getWorkItemByKey = async () => {
			throw new Error('boom');
		};
		await link(p, 'LAB-40');
		await p.settle();
		expect(p.discord.callsOf('followup')[0]?.[1]).toEqual({
			content: 'Failed: internal error.',
			ephemeral: true,
		});
	});

	test('the private follow-up repeats the English confirmation when the public edit fails', async () => {
		const w = await setup({ locale: 'en' });
		seed(w, { id: 'w40', seq: 40, name: 'Fix login' });
		w.discord.failures.set('editOriginal', new DiscordApiError(500, 'PATCH', '/x'));
		await link(w, 'LAB-40');
		await w.settle();
		expect(w.discord.callsOf('followup')).toEqual([
			['tok-900000000000000001', { content: linked, ephemeral: true }],
		]);
	});
});
