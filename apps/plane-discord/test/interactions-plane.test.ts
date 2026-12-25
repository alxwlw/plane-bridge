import { describe, expect, test } from 'bun:test';

import { PlaneApiError } from '@alxwlw/plane-app/http';
import { CYRILLIC } from '@alxwlw/plane-kit/testing';

import { commandDefinitions } from '../src/discord/commands.ts';
import { messages } from '../src/i18n.ts';
import { DiscordApiError } from '../src/discord/rest.ts';
import { chatInputPayload, commandPayload } from './discord-harness.ts';
import {
	GUILD,
	LINKED,
	MAPPED,
	MSG,
	msg,
	open,
	P_HIDDEN,
	P_LAB,
	setup,
	submitCreate,
	THREAD,
	type World,
} from './interactions-world.ts';

const slash = (w: World, key: unknown) =>
	w.ask(
		chatInputPayload({
			id: w.ids.next(),
			guildId: GUILD,
			name: 'plane',
			options: key === undefined ? [] : [{ name: 'key', type: 3, value: key }],
		}),
	);

function seed(w: World, assignees: string[] = []) {
	w.plane.states.set(P_LAB, [{ id: 's-doing', name: 'В работе', group: 'started' }]);
	w.plane.members = [{ id: 'plane-user-2', displayName: 'Мира', avatarUrl: null }];
	w.plane.items.set('w40', {
		id: 'w40',
		projectId: P_LAB,
		sequenceId: 40,
		name: 'Починить вход',
		stateId: 's-doing',
		assignees,
		priority: 'urgent',
		descriptionHtml: null,
	});
}

describe('/plane KEY: two hosts', () => {
	test('the card links to the web address', async () => {
		const w = await setup({ planeWebUrl: 'https://app.example.com' });
		seed(w);
		await slash(w, 'lab-40');
		await w.settle();
		const [, reply] = w.discord.callsOf('editOriginal')[0] as [
			string,
			{ embeds: { url: string }[] },
		];
		expect(reply.embeds[0]?.url).toBe('https://app.example.com/example-ws/browse/LAB-40/');
	});
});

describe('/plane KEY', () => {
	test('/plane lab-40 → публичный deferred (без flags 64), затем editOriginal с карточкой', async () => {
		const w = await setup();
		seed(w);
		const res = await slash(w, ' lab-40 ');
		await w.settle();
		expect(res.body).toEqual({ type: 5 });
		const [call] = w.discord.callsOf('editOriginal');
		expect(call).toEqual([
			'tok-900000000000000001',
			{
				content: '',
				embeds: [
					{
						title: 'LAB-40 Починить вход',
						url: 'https://plane.example.com/example-ws/browse/LAB-40/',
						fields: [
							{ name: 'Состояние', value: 'В работе', inline: true },
							{ name: 'Исполнители', value: '—', inline: true },
							{ name: 'Приоритет', value: 'Срочный', inline: true },
						],
					},
				],
			},
		]);
		expect(w.discord.callsOf('deleteOriginal')).toEqual([]);
	});

	test('/plane abc → сразу ephemeral, ни одного вызова Plane', async () => {
		const w = await setup();
		for (const key of ['abc', '', 42, undefined, 'LAB-' + '9'.repeat(30)]) {
			const res = await slash(w, key);
			expect(res.body.type).toBe(4);
			expect(res.body.data.flags).toBe(64);
			expect(res.body.data.content).toBe('Нужен ключ вида LAB-40.');
		}
		await w.settle();
		expect(w.planeCalls).toEqual([]);
		expect(w.discord.calls).toEqual([]);
	});

	test('несуществующий ключ → deleteOriginal и ephemeral followup', async () => {
		const w = await setup();
		const res = await slash(w, 'LAB-99');
		await w.settle();
		expect(res.body).toEqual({ type: 5 });
		expect(w.discord.calls.map((c) => c.method)).toEqual(['deleteOriginal', 'followup']);
		expect(w.discord.callsOf('followup')[0]?.[1]).toEqual({
			content: 'Задача LAB-99 не найдена.',
			ephemeral: true,
		});
	});

	test('ключ скрытого проекта → как несуществующий', async () => {
		const w = await setup();
		w.plane.items.set('wz', {
			id: 'wz',
			projectId: P_HIDDEN,
			sequenceId: 7,
			name: 'Секретная задача',
			stateId: 's',
			assignees: [],
			priority: 'none',
			descriptionHtml: null,
		});
		await slash(w, 'ZEN-7');
		await w.settle();
		expect(w.discord.callsOf('editOriginal')).toEqual([]);
		expect(w.discord.callsOf('followup')[0]?.[1]).toEqual({
			content: 'Задача ZEN-7 не найдена.',
			ephemeral: true,
		});
		expect(JSON.stringify(w.discord.calls)).not.toContain('Секретная');
	});

	test('message-команда с именем plane — неизвестная, карточка не строится', async () => {
		const w = await setup();
		seed(w);
		const res = await w.ask(
			commandPayload({
				id: w.ids.next(),
				guildId: GUILD,
				channel: { id: MAPPED, type: 0 },
				name: 'plane',
				message: msg(),
			}),
		);
		await w.settle();
		expect(res.body.data).toMatchObject({ content: 'Неизвестная команда.', flags: 64 });
		expect(w.planeCalls).toEqual([]);
	});

	test('ошибка Plane → deleteOriginal и ephemeral «Не получилось: Plane ответил 503»', async () => {
		const w = await setup();
		w.plane.getWorkItemByKey = async () => {
			throw new PlaneApiError(503, 'GET', '/x');
		};
		await slash(w, 'LAB-40');
		await w.settle();
		expect(w.discord.calls.map((c) => c.method)).toEqual(['deleteOriginal', 'followup']);
		expect(w.discord.callsOf('followup')[0]?.[1]).toEqual({
			content: 'Не получилось: Plane ответил 503.',
			ephemeral: true,
		});
		expect(w.logs.some((l) => l.event === 'ix.failed')).toBe(true);
	});

	test('исполнитель из таблицы → <@id>, остальные → display name, неизвестный → кто-то', async () => {
		const w = await setup();
		seed(w, ['plane-user-1', 'plane-user-2', 'plane-user-3']);
		await slash(w, 'LAB-40');
		await w.settle();
		const embed = (w.discord.callsOf('editOriginal')[0]?.[1] as { embeds: any[] }).embeds[0];
		expect(embed.fields[1].value).toBe(`<@${LINKED}>, Мира, кто-то`);
	});

	test('нет состояния и пустое имя участника → «—» и «кто-то»', async () => {
		const w = await setup();
		seed(w, ['plane-user-2']);
		w.plane.members = [{ id: 'plane-user-2', displayName: '', avatarUrl: null }];
		w.plane.states.set(P_LAB, []);
		await slash(w, 'LAB-40');
		await w.settle();
		const embed = (w.discord.callsOf('editOriginal')[0]?.[1] as { embeds: any[] }).embeds[0];
		expect(embed.fields.map((f: any) => f.value)).toEqual(['—', 'кто-то', 'Срочный']);
	});

	test('другая slash-команда → неизвестная; лог отказа и успеха без текстов', async () => {
		const w = await setup();
		seed(w);
		const other = await w.ask(
			chatInputPayload({ id: w.ids.next(), guildId: GUILD, name: 'other', options: [] }),
		);
		expect(other.body.data).toMatchObject({ content: 'Неизвестная команда.', flags: 64 });
		const payload = chatInputPayload({
			id: w.ids.next(),
			guildId: GUILD,
			name: 'plane',
			options: [{ name: 'key', type: 3, value: 'LAB-40' }],
		});
		const noToken = await w.ask({ ...payload, token: undefined });
		expect(noToken.body.data).toMatchObject({
			content: 'Не удалось разобрать запрос Discord.',
			flags: 64,
		});
		expect(w.logs.at(-1)).toMatchObject({
			event: 'ix.refused',
			tenant: 'initech',
			interaction: '900000000000000002',
			reason: 'no_token',
		});
		const bad = await slash(w, 'abc');
		expect(bad.body.data.flags).toBe(64);
		expect(w.logs.at(-1)).toMatchObject({
			event: 'ix.refused',
			tenant: 'initech',
			reason: 'bad_key',
		});
		await slash(w, 'LAB-40');
		await w.settle();
		expect(w.logs.at(-1)).toMatchObject({
			event: 'ix.done',
			tenant: 'initech',
			interaction: '900000000000000004',
			kind: 'card',
			ms: 0,
		});
	});

	test('сбой Discord при отправке карточки: лог со статусом Discord, ephemeral «Discord ответил»', async () => {
		const w = await setup();
		seed(w);
		w.discord.failures.set('editOriginal', new DiscordApiError(429, 'PATCH', '/x'));
		await slash(w, 'LAB-40');
		await w.settle();
		expect(w.logs.find((l) => l.event === 'ix.failed')).toMatchObject({
			error: 'DiscordApiError',
			status: 429,
		});
		expect(w.discord.callsOf('followup')[0]?.[1]).toEqual({
			content: 'Не получилось: Discord ответил 429.',
			ephemeral: true,
		});
	});

	test('сбой Plane: лог ix.failed с именем и статусом; сбой уборки и followup — в лог', async () => {
		const w = await setup();
		w.plane.getWorkItemByKey = async () => {
			throw new PlaneApiError(502, 'GET', '/x');
		};
		w.discord.failures.set('deleteOriginal', new DiscordApiError(500, 'DELETE', '/x'));
		w.discord.failures.set('followup', new DiscordApiError(500, 'POST', '/x'));
		await slash(w, 'LAB-40');
		await w.settle();
		const byEvent = (event: string) => w.logs.find((l) => l.event === event);
		expect(byEvent('ix.failed')).toMatchObject({
			level: 'error',
			tenant: 'initech',
			interaction: '900000000000000001',
			kind: 'card',
			error: 'PlaneApiError',
			status: 502,
			ms: 0,
		});
		expect(byEvent('ix.failed')).not.toHaveProperty('reason');
		expect(byEvent('ix.cleanup_failed')).toMatchObject({ level: 'warn', kind: 'card' });
		expect(byEvent('ix.reply_failed')).toMatchObject({ level: 'error', kind: 'card' });
	});

	test('состояние, созданное после заполнения кэша → Plane спрошен ещё раз', async () => {
		const w = await setup();
		seed(w);
		await slash(w, 'LAB-40');
		await w.settle();
		w.plane.states.get(P_LAB)?.push({ id: 's-new', name: 'Ревью', group: 'started' });
		w.plane.items.get('w40')!.stateId = 's-new';
		await slash(w, 'LAB-40');
		await w.settle();
		const embed = (w.discord.callsOf('editOriginal')[1]?.[1] as { embeds: any[] }).embeds[0];
		expect(embed.fields[0].value).toBe('Ревью');
		expect(w.planeCalls.filter((c) => c === 'listStates')).toHaveLength(2);
	});

	test('нет такого ключа и скрытый проект → ровно одна запись лога ix.done/not_found, без текстов', async () => {
		const w = await setup();
		w.plane.items.set('wz', {
			id: 'wz',
			projectId: P_HIDDEN,
			sequenceId: 7,
			name: 'Секретная задача',
			stateId: 's',
			assignees: [],
			priority: 'none',
			descriptionHtml: null,
		});
		await slash(w, 'LAB-99');
		await slash(w, 'ZEN-7');
		await w.settle();
		expect(w.logs).toEqual([
			{
				event: 'ix.done',
				tenant: 'initech',
				interaction: '900000000000000001',
				kind: 'card',
				result: 'not_found',
				ms: 0,
			},
			{
				event: 'ix.done',
				tenant: 'initech',
				interaction: '900000000000000002',
				kind: 'card',
				result: 'not_found',
				ms: 0,
			},
		]);
	});

	test('без исполнителей, которых нужно называть, участники не спрашиваются', async () => {
		const w = await setup();
		seed(w, ['plane-user-1']);
		w.plane.listMembers = async () => {
			throw new PlaneApiError(503, 'GET', '/x');
		};
		await slash(w, 'LAB-40');
		await w.settle();
		const embed = (w.discord.callsOf('editOriginal')[0]?.[1] as { embeds: any[] }).embeds[0];
		expect(embed.fields[1].value).toBe(`<@${LINKED}>`);
		seed(w, []);
		await slash(w, 'LAB-40');
		await w.settle();
		expect(w.discord.callsOf('editOriginal')).toHaveLength(2);
		expect(w.discord.callsOf('followup')).toEqual([]);
		expect(w.planeCalls).not.toContain('listMembers');
	});

	test('участники запрашиваются один раз на карточку, сколько бы ни было неизвестных исполнителей', async () => {
		const w = await setup();
		seed(w, ['plane-user-2', 'plane-user-3']);
		w.plane.members = [
			{ id: 'plane-user-2', displayName: 'Мира', avatarUrl: null },
			{ id: 'plane-user-3', displayName: 'Дана', avatarUrl: null },
		];
		await slash(w, 'LAB-40');
		await w.settle();
		const embed = (w.discord.callsOf('editOriginal')[0]?.[1] as { embeds: any[] }).embeds[0];
		expect(embed.fields[1].value).toBe('Мира, Дана');
		expect(w.planeCalls.filter((c) => c === 'listMembers')).toHaveLength(1);
		// The state is known: no second request for it either.
		expect(w.planeCalls.filter((c) => c === 'listStates')).toHaveLength(1);
	});

	test('markdown в имени состояния и исполнителя приходит в поля экранированным', async () => {
		const w = await setup();
		seed(w, ['plane-user-2']);
		w.plane.members = [
			{ id: 'plane-user-2', displayName: '**Мира** [x](https://example.com)', avatarUrl: null },
		];
		w.plane.states.set(P_LAB, [
			{ id: 's-doing', name: '[x](https://example.com) **жирно**', group: 'started' },
		]);
		await slash(w, 'LAB-40');
		await w.settle();
		const embed = (w.discord.callsOf('editOriginal')[0]?.[1] as { embeds: any[] }).embeds[0];
		expect(embed.fields[0].value).toBe('\\[x\\](https://example.com) \\*\\*жирно\\*\\*');
		expect(embed.fields[1].value).toBe('\\*\\*Мира\\*\\* \\[x\\](https://example.com)');
	});

	test('commandDefinitions: plane с обязательной опцией key; обе MESSAGE-команды на месте', () => {
		const defs = commandDefinitions(messages('ru')) as { name: string; type: number }[];
		expect(defs.map((d) => [d.name, d.type])).toEqual([
			['Создать задачу в Plane', 3],
			['Добавить в задачу', 3],
			['plane', 1],
			['plane-link', 1],
		]);
		expect(defs[2] as unknown).toEqual({
			name: 'plane',
			type: 1,
			description: 'Карточка задачи Plane',
			options: [
				{ name: 'key', type: 3, description: 'Ключ задачи, например LAB-40', required: true },
			],
			contexts: [0],
			integration_types: [0],
		});
	});

	test('commandDefinitions: плюс plane-link с обязательной опцией key, только гильдия', () => {
		const defs = commandDefinitions(messages('ru'));
		expect(defs).toHaveLength(4);
		expect(defs[3] as unknown).toEqual({
			name: 'plane-link',
			type: 1,
			description: 'Привязать тред к задаче Plane',
			options: [
				{ name: 'key', type: 3, description: 'Ключ задачи, например LAB-40', required: true },
			],
			contexts: [0],
			integration_types: [0],
		});
	});
});

describe('/plane KEY in English', () => {
	test('card command in English', async () => {
		const w = await setup({ locale: 'en' });
		seed(w, ['plane-user-2', 'plane-user-3']);
		w.plane.members = [{ id: 'plane-user-2', displayName: '', avatarUrl: null }];
		w.plane.items.get('w40')!.name = 'Fix login';
		w.plane.states.set(P_LAB, [{ id: 's-doing', name: 'Doing', group: 'started' }]);
		await slash(w, 'LAB-40');
		await w.settle();
		const [, payload] = w.discord.callsOf('editOriginal')[0] as [string, { embeds: any[] }];
		expect(payload.embeds[0].fields).toEqual([
			{ name: 'State', value: 'Doing', inline: true },
			{ name: 'Assignees', value: 'someone, someone', inline: true },
			{ name: 'Priority', value: 'Urgent', inline: true },
		]);
		expect(JSON.stringify(payload)).not.toMatch(CYRILLIC);
	});

	test('card refusals and failures in English', async () => {
		const w = await setup({ locale: 'en' });
		const refused = await slash(w, 'abc');
		expect(refused.body.data.content).toBe('Use a key like LAB-40.');
		const payload = chatInputPayload({
			id: w.ids.next(),
			guildId: GUILD,
			name: 'plane',
			options: [{ name: 'key', type: 3, value: 'LAB-40' }],
		});
		const noToken = await w.ask({ ...payload, token: undefined });
		expect(noToken.body.data.content).toBe('Could not read the Discord request.');

		await slash(w, 'LAB-99');
		await w.settle();
		expect(w.discord.callsOf('followup').at(-1)?.[1]).toEqual({
			content: 'Work item LAB-99 not found.',
			ephemeral: true,
		});

		w.plane.getWorkItemByKey = async () => {
			throw new PlaneApiError(500, 'GET', '/x');
		};
		await slash(w, 'LAB-40');
		await w.settle();
		expect(w.discord.callsOf('followup').at(-1)?.[1]).toEqual({
			content: 'Failed: Plane answered 500.',
			ephemeral: true,
		});
	});
});

describe('hiddenLabels: задача со скрытой меткой отвечает как несуществующая', () => {
	const LABEL = '00000000-0000-4000-8000-0000000000f1';
	const hide = (w: World) => {
		w.rt.tenant = { ...w.rt.tenant, hiddenLabels: [{ projectId: P_LAB, labelId: LABEL }] };
	};
	const labelled = async () => {
		const w = await setup();
		seed(w);
		w.plane.items.get('w40')!.labels = [LABEL];
		hide(w);
		return w;
	};
	const slashLink = (w: World, key: string) =>
		w.ask(
			chatInputPayload({
				id: w.ids.next(),
				guildId: GUILD,
				name: 'plane-link',
				channel: { id: THREAD, type: 11, parent_id: MAPPED },
				options: [{ name: 'key', type: 3, value: key }],
			}),
		);
	const followups = (w: World) =>
		w.discord.callsOf('followup').map((c) => (c[1] as { content: string }).content);
	const edits = (w: World) =>
		w.discord.callsOf('editOriginal').map((c) => (c[1] as { content?: string }).content);

	test('/plane KEY → «не найдена», карточки нет', async () => {
		const w = await labelled();
		await slash(w, 'LAB-40');
		await w.settle();
		expect(followups(w)).toEqual(['Задача LAB-40 не найдена.']);
		expect(w.discord.callsOf('editOriginal')).toEqual([]);
		expect(JSON.stringify(w.discord.calls)).not.toContain('Починить');
	});

	test('/plane-link KEY → «не найдена», привязки треда нет', async () => {
		const w = await labelled();
		await slashLink(w, 'LAB-40');
		await w.settle();
		expect(followups(w)).toEqual(['Задача LAB-40 не найдена.']);
		expect(w.linkOf(THREAD)).toBeNull();
	});

	test('/plane-link на тред, привязанный к скрытой меткой задаче: её ключ не называется', async () => {
		const w = await labelled();
		w.plane.items.set('w41', {
			...w.plane.items.get('w40')!,
			id: 'w41',
			sequenceId: 41,
			labels: [],
		});
		w.links.bind({
			tenant: 'initech',
			workItemId: 'w40',
			channelId: MAPPED,
			threadId: THREAD,
			projectId: P_LAB,
		});
		await slashLink(w, 'LAB-41');
		await w.settle();
		expect(followups(w)).toEqual([messages('ru').threadLinkedElsewhere]);
		expect(w.linkOf(THREAD)?.workItemId).toBe('w40');
	});

	test('повтор «Создать задачу» на сообщение с уже скрытой задачей: «не найдена», треда нет', async () => {
		const w = await labelled();
		w.store.putDiscordItem('initech', MSG, P_LAB, 'w40');
		const { customId } = await open(w);
		await submitCreate(w, customId, { title: 'Другое' });
		await w.settle();
		expect(edits(w)).toEqual(['Задача не найдена.']);
		expect(w.discord.callsOf('sendMessage')).toEqual([]);
		expect(w.discord.callsOf('startThreadFromMessage')).toEqual([]);
		expect(w.plane.createdItems).toEqual([]);
	});

	test('задача найдена по external_id и уже скрыта: «не найдена», ни ключа, ни треда', async () => {
		const w = await labelled();
		Object.assign(w.plane.items.get('w40')!, { externalSource: 'discord', externalId: MSG });
		const { customId } = await open(w);
		await submitCreate(w, customId, { title: 'Другое' });
		await w.settle();
		expect(edits(w)).toEqual(['Задача не найдена.']);
		expect(w.discord.callsOf('sendMessage')).toEqual([]);
		expect(w.discord.callsOf('startThreadFromMessage')).toEqual([]);
		expect(w.plane.createdItems).toEqual([]);
	});
});

describe('тред из ответа бота: связь человека не перебивается', () => {
	test('тред задачи привязан, пока бот открывал свой → остаётся он, thread.not_bound', async () => {
		const w = await setup();
		const startThread = w.discord.startThreadFromMessage.bind(w.discord);
		w.discord.startThreadFromMessage = async (channelId, messageId, name) => {
			const itemId = w.plane.createdItems[0]!.id;
			w.links.bind({
				tenant: 'initech',
				workItemId: itemId,
				channelId: MAPPED,
				threadId: THREAD,
				projectId: P_LAB,
			});
			return startThread(channelId, messageId, name);
		};
		const { customId } = await open(w, { channel: { id: MAPPED, type: 0 } });
		await submitCreate(w, customId, { title: 'T' });
		await w.settle();
		const itemId = w.plane.createdItems[0]!.id;
		expect(w.links.ofItem('initech', itemId).map((l) => l.threadId)).toEqual([THREAD]);
		expect(w.logs.filter((l) => l.event === 'thread.not_bound')).toEqual([
			{
				event: 'thread.not_bound',
				level: 'warn',
				tenant: 'initech',
				item: itemId,
				channel: MAPPED,
				thread: 'd2',
			},
		]);
	});
});
