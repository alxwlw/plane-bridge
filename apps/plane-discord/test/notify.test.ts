import { CYRILLIC } from '@alxwlw/plane-kit/testing';
import { describe, expect, test } from 'bun:test';

import { DiscordApiError } from '../src/discord/rest.ts';
import { routesFor } from '../src/notify.ts';
import {
	ALICE,
	ANNOUNCE,
	BOB,
	BOT,
	build,
	CAROL,
	comment,
	created,
	D_ALICE,
	D_BOB,
	D_BOT,
	english,
	FORUM,
	FORUM_2,
	ID,
	ITEM,
	LINK,
	mentionHtml,
	MOD_A,
	MOD_B,
	OTHER_PROJECT,
	PROJECT,
	route,
	runAll,
	S_BACKLOG,
	S_CANCEL,
	S_DONE,
	S_DONE_2,
	S_STARTED,
	sent,
	setup,
	tenantOf,
	TEXT,
	updated,
	VOICE,
	boundThreads,
} from './notify-world.ts';
import { listNameless } from './fake-plane.ts';

describe('createNotifier: workitem.created', () => {
	test('проект вне projects: ни канала, ни DM, notify.skip hidden_project', async () => {
		const channels = [route(TEXT)];
		const { notify, discord, logs } = setup(channels, {
			...tenantOf(channels),
			projects: [OTHER_PROJECT],
		});
		expect(await notify(created({ assignees: [BOB] }))).toEqual([]);
		expect(discord.calls).toEqual([]);
		expect(logs.map((l) => [l.event, l.reason])).toEqual([['notify.skip', 'hidden_project']]);
	});

	test('created, канал-форум → пост «LAB-41 Название», тред привязан к задаче; следующее событие по задаче — в тот же пост', async () => {
		const { notify, discord, links } = setup([route(FORUM)]);
		await runAll(await notify(created()));
		expect(discord.callsOf('createForumPost')).toEqual([
			[
				FORUM,
				'LAB-41 Название',
				{ content: `**LAB-41** Название\nЗадача создана · Carol\n${LINK}` },
			],
		]);
		expect(boundThreads(links)).toEqual([[FORUM, 'd1']]);
		// no project to search: the answer is what the binding recorded
		const [link] = links.ofItem('initech', ITEM);
		const blind = { locate: async (): Promise<string | null> => null };
		expect(await links.projectOf(blind, link!)).toBe(PROJECT);
		expect(sent(discord)).toEqual([]);

		await runAll(await notify(updated({ stateId: S_STARTED }, { stateId: S_DONE })));
		expect(discord.callsOf('createForumPost')).toHaveLength(1);
		expect(sent(discord)).toEqual([
			['d1', { content: `**LAB-41** Название\nЗадача закрыта · Carol\n${LINK}` }],
		]);
	});

	test('created, текстовый канал → одно sendMessage', async () => {
		const { notify, discord } = setup([route(TEXT)]);
		await runAll(await notify(created({}, ALICE)));
		expect(sent(discord)).toEqual([
			[TEXT, { content: `**LAB-41** Название\nЗадача создана · <@${D_ALICE}>\n${LINK}` }],
		]);
		expect(discord.callsOf('createForumPost')).toEqual([]);
	});

	test('канал неподдерживаемого типа не мешает остальным доставкам', async () => {
		const { notify, discord } = setup([route(VOICE), route(TEXT)]);
		const deliveries = await notify(created());
		expect(deliveries).toHaveLength(2);
		await runAll(deliveries);
		expect(sent(discord).map(([channel]) => channel)).toEqual([TEXT]);
	});

	test('проект без записи в карте → ни одного вызова Discord', async () => {
		const { notify, discord } = setup([route(FORUM, { projectId: OTHER_PROJECT })]);
		await runAll(await notify(created()));
		expect(discord.calls).toEqual([]);
	});

	test('проекта нет в списке Plane → доставок нет, notify.skip unknown_project', async () => {
		const { notify, plane, discord, logs } = setup([route(TEXT)]);
		plane.server.projects.clear();
		expect(await notify(created())).toEqual([]);
		expect(discord.calls).toEqual([]);
		expect(logs).toContainEqual({
			event: 'notify.skip',
			level: 'error',
			tenant: 'initech',
			reason: 'unknown_project',
			eventKey: 'issue.created:x',
		});
	});

	test('тенанта события нет в runtimes → доставок нет, notify.skip unknown_tenant', async () => {
		const { notify, logs } = setup([route(TEXT)]);
		expect(await notify({ ...created(), tenant: 'ghost' })).toEqual([]);
		expect(logs).toEqual([
			{
				event: 'notify.skip',
				level: 'error',
				tenant: 'ghost',
				reason: 'unknown_tenant',
				eventKey: 'issue.created:x',
			},
		]);
	});

	test('автор с пустым именем в members → «кто-то»', async () => {
		const { notify, plane, discord } = setup([route(TEXT)]);
		listNameless(plane, ID(98));
		await runAll(await notify(created({}, ID(98))));
		expect(sent(discord)[0]?.[1].content.split('\n')[1]).toBe('Задача создана · кто-то');
	});

	test('автор не в таблице и не в members → «кто-то», не пустая строка', async () => {
		const { notify, discord } = setup([route(TEXT)]);
		await runAll(await notify(created({}, ID(99))));
		expect(sent(discord)[0]?.[1].content).toBe(
			`**LAB-41** Название\nЗадача создана · кто-то\n${LINK}`,
		);
	});

	test('метки доставок: id события и адресат, без названия и текста', async () => {
		const { notify } = setup([route(TEXT)]);
		const labels = (await notify(created({ assignees: [BOB] }))).map((d) => d.label);
		expect(labels).toEqual([`issue.created:x→channel:${TEXT}`, `issue.created:x→dm:${D_BOB}`]);
	});
});

describe('routesFor и модули', () => {
	test('запись модуля перекрывает запись проекта; задача в двух модулях → оба канала, без дублей', async () => {
		const channels = [
			route(FORUM),
			route(TEXT, { moduleId: MOD_A }),
			route(ANNOUNCE, { moduleId: MOD_B }),
			route(FORUM_2, { moduleId: ID(23) }),
		];
		const { notify, plane, discord } = setup(channels);
		plane.server.addModule({ id: MOD_A, project: PROJECT, name: 'm', items: [ITEM] });
		plane.server.addModule({ id: MOD_B, project: PROJECT, name: 'm', items: [ITEM] });
		plane.server.addModule({ id: ID(23), project: PROJECT, name: 'm' });
		await runAll(await notify(created()));
		expect(plane.moduleCalls).toEqual([[MOD_A, MOD_B, ID(23)]]);
		expect(sent(discord).map(([channel]) => channel)).toEqual([TEXT, ANNOUNCE]);
		expect(discord.callsOf('createForumPost')).toEqual([]);
	});

	test('задача вне модулей карты → запись проекта; модули в карте проекта запрашиваются один раз', async () => {
		const channels = [route(FORUM), route(TEXT, { moduleId: MOD_A })];
		const { notify, plane, discord } = setup(channels);
		plane.server.addModule({ id: MOD_A, project: PROJECT, name: 'm' });
		await runAll(await notify(created()));
		expect(plane.moduleCalls).toEqual([[MOD_A]]);
		expect(discord.callsOf('createForumPost').map(([channel]) => channel)).toEqual([FORUM]);
		expect(sent(discord)).toEqual([]);
	});

	test('модули чужого проекта не запрашиваются; без модульных записей getWorkItemModules не вызывается', async () => {
		const { notify, plane } = setup([
			route(FORUM),
			route(TEXT, { moduleId: MOD_A, projectId: OTHER_PROJECT }),
		]);
		await notify(created());
		expect(plane.moduleCalls).toEqual([]);
	});

	test('routesFor: модуль задачи без своей записи → запись проекта; один канал дважды → одна запись', () => {
		const tenant = tenantOf([
			route(FORUM),
			route(TEXT, { moduleId: MOD_A }),
			route(ANNOUNCE, { moduleId: MOD_B }),
			route(ANNOUNCE, { moduleId: MOD_A, events: ['closed'] }),
			route(FORUM_2, { projectId: OTHER_PROJECT }),
		]);
		expect(routesFor(tenant, PROJECT, []).map((r) => r.channelId)).toEqual([FORUM]);
		expect(routesFor(tenant, PROJECT, [MOD_B]).map((r) => r.channelId)).toEqual([ANNOUNCE]);
		const both = routesFor(tenant, PROJECT, [MOD_A, MOD_B]);
		expect(both.map((r) => r.channelId)).toEqual([TEXT, ANNOUNCE]);
		// the first entry of a duplicated channel wins
		expect(both[1]?.moduleId).toBe(MOD_B);
	});
});

describe('createNotifier: workitem.updated', () => {
	test('started → completed: «закрыта»; → cancelled: «отменена»; completed → другое completed: ничего', async () => {
		const { notify, discord, logs } = setup([route(TEXT)]);
		await runAll(await notify(updated({ stateId: S_STARTED }, { stateId: S_DONE })));
		await runAll(await notify(updated({ stateId: S_STARTED }, { stateId: S_CANCEL })));
		expect(sent(discord).map(([, m]) => m.content.split('\n')[1])).toEqual([
			'Задача закрыта · Carol',
			'Задача отменена · Carol',
		]);
		const before = discord.calls.length;
		const none = await notify(updated({ stateId: S_DONE }, { stateId: S_DONE_2 }));
		expect(none).toEqual([]);
		expect(discord.calls.length).toBe(before);
		expect(logs).toContainEqual({
			event: 'notify.skip',
			tenant: 'initech',
			reason: 'no_effect',
			eventKey: 'issue.updated:x',
		});
	});

	test('completed → cancelled — другая группа: «отменена»; из started в started — ничего', async () => {
		const { notify, discord } = setup([route(TEXT)]);
		await runAll(await notify(updated({ stateId: S_DONE }, { stateId: S_CANCEL })));
		expect(sent(discord)[0]?.[1].content.split('\n')[1]).toBe('Задача отменена · Carol');
		expect(await notify(updated({ stateId: S_BACKLOG }, { stateId: S_STARTED }))).toEqual([]);
	});

	test('состояние без прежнего (old_value null) → completed: закрытие; смена исполнителей закрытой задачи — нет', async () => {
		const { notify, discord } = setup([route(TEXT)]);
		await runAll(await notify(updated({}, { stateId: S_DONE })));
		expect(sent(discord)).toHaveLength(1);
		// the same completed item, but the changed field is the assignees: not a closing
		const none = await notify(updated({ assignees: [] }, { stateId: S_DONE, assignees: [CAROL] }));
		expect(none).toEqual([]);
		const noneDescription = await notify(
			updated({ descriptionHtml: null }, { stateId: S_DONE, descriptionHtml: '<p>x</p>' }),
		);
		expect(noneDescription).toEqual([]);
		expect(sent(discord)).toHaveLength(1);
	});

	test('состояния нет в списке проекта → notify.skip unknown_state, доставок нет', async () => {
		const { notify, logs } = setup([route(TEXT)]);
		expect(await notify(updated({ stateId: S_STARTED }, { stateId: ID(77) }))).toEqual([]);
		expect(logs).toContainEqual({
			event: 'notify.skip',
			level: 'error',
			tenant: 'initech',
			reason: 'unknown_state',
			eventKey: 'issue.updated:x',
		});
	});

	test('прежнего состояния нет в списке проекта, новое completed → закрытие', async () => {
		const { notify, discord } = setup([route(TEXT)]);
		await runAll(await notify(updated({ stateId: ID(78) }, { stateId: S_DONE })));
		expect(sent(discord)).toHaveLength(1);
	});

	test('канал без closed в events не получает закрытие', async () => {
		const { notify, discord } = setup([route(TEXT, { events: ['created', 'mention'] })]);
		await runAll(await notify(updated({ stateId: S_STARTED }, { stateId: S_DONE })));
		expect(discord.calls).toEqual([]);
	});

	test('модульная запись без closed перекрывает проектную с closed', async () => {
		const { notify, plane, discord } = setup([
			route(FORUM),
			route(TEXT, { moduleId: MOD_A, events: ['created'] }),
		]);
		plane.server.addModule({ id: MOD_A, project: PROJECT, name: 'm', items: [ITEM] });
		await runAll(await notify(updated({ stateId: S_STARTED }, { stateId: S_DONE })));
		expect(discord.calls).toEqual([]);
	});

	test('новые исполнители из таблицы → DM каждому, кроме автора; немапленный — без DM', async () => {
		const { notify, discord } = setup([route(TEXT)]);
		const deliveries = await notify(
			updated({ assignees: [BOB] }, { assignees: [BOB, ALICE, CAROL, ID(14)] }, ALICE),
		);
		// ALICE is the author, CAROL and ID(14) are not in the table, BOB was assigned before.
		expect(deliveries).toEqual([]);
		const second = await notify(
			updated({ assignees: [] }, { assignees: [BOB, ALICE, CAROL] }, ALICE),
		);
		expect(second).toHaveLength(1);
		await runAll(second);
		expect(discord.callsOf('openDm')).toEqual([[D_BOB]]);
		expect(sent(discord)).toEqual([
			[`dm-${D_BOB}`, { content: `**LAB-41** Название\nТебя назначили · <@${D_ALICE}>\n${LINK}` }],
		]);
	});

	test('упоминание в описании: DM только новым относительно previous', async () => {
		const { notify, discord } = setup([route(TEXT)]);
		const deliveries = await notify(
			updated(
				{ descriptionHtml: mentionHtml(ALICE) },
				{ descriptionHtml: mentionHtml(ALICE, BOB, CAROL) },
			),
		);
		await runAll(deliveries);
		expect(discord.callsOf('openDm')).toEqual([[D_BOB]]);
		expect(sent(discord)[0]?.[1].content).toBe(
			`**LAB-41** Название\nТебя упомянули в описании · Carol\n${LINK}`,
		);
	});

	test('описание было пустым и стало пустым, или упоминание убрали → доставок нет', async () => {
		const { notify } = setup([route(TEXT)]);
		expect(await notify(updated({ descriptionHtml: null }, { descriptionHtml: null }))).toEqual([]);
		const second = await notify(
			updated({ descriptionHtml: mentionHtml(BOB) }, { descriptionHtml: null }),
		);
		expect(second).toEqual([]);
	});

	test('автор — бот → доставок нет, notify.skip own', async () => {
		const { notify, discord, logs } = setup([route(TEXT)]);
		expect(await notify(updated({ stateId: S_STARTED }, { stateId: S_DONE }, BOT))).toEqual([]);
		expect(await notify(created({ assignees: [BOB] }, BOT))).toEqual([]);
		expect(await notify(comment(mentionHtml(BOB), BOT))).toEqual([]);
		expect(discord.calls).toEqual([]);
		expect(logs.filter((e) => e.event === 'notify.skip' && e.reason === 'own')).toEqual([
			{ event: 'notify.skip', tenant: 'initech', reason: 'own', eventKey: 'issue.updated:x' },
			{ event: 'notify.skip', tenant: 'initech', reason: 'own', eventKey: 'issue.created:x' },
			{ event: 'notify.skip', tenant: 'initech', reason: 'own', eventKey: 'comment.created:c1' },
		]);
	});

	test('бот тенанта — свой: app_bot другого тенанта не считается своим', async () => {
		const { notify, plane } = setup([route(TEXT)]);
		plane.server.botId = ID(15);
		const deliveries = await notify(created({}, BOT));
		expect(deliveries).toHaveLength(1);
	});
});

describe('createNotifier: бот не получает личку', () => {
	const withBotMapped = () => {
		const tenant = tenantOf([]);
		// a misconfigured table that maps the bot itself must not turn into a DM
		tenant.users = [...tenant.users, { plane: BOT, discord: D_BOT }];
		return setup([], tenant);
	};

	test('создана задача с ботом-исполнителем и упомянутым ботом → DM только человеку', async () => {
		const { notify, discord } = withBotMapped();
		await runAll(
			await notify(created({ assignees: [BOT, BOB], descriptionHtml: mentionHtml(BOT) })),
		);
		expect(discord.callsOf('openDm')).toEqual([[D_BOB]]);
	});

	test('обновление: бот назначен и упомянут в описании → DM нет', async () => {
		const { notify } = withBotMapped();
		expect(await notify(updated({ assignees: [] }, { assignees: [BOT] }))).toEqual([]);
		expect(
			await notify(updated({ descriptionHtml: null }, { descriptionHtml: mentionHtml(BOT) })),
		).toEqual([]);
	});
});

describe('createNotifier: личка при создании', () => {
	test('исполнитель и упомянутый в описании → DM; человек и исполнитель, и упомянутый — одно письмо «назначили»', async () => {
		const { notify, discord } = setup([]);
		const deliveries = await notify(
			created({ assignees: [BOB, ALICE], descriptionHtml: mentionHtml(BOB, ALICE) }, ALICE),
		);
		await runAll(deliveries);
		expect(discord.callsOf('openDm')).toEqual([[D_BOB]]);
		expect(sent(discord)[0]?.[1].content.split('\n')[1]).toBe(`Тебя назначили · <@${D_ALICE}>`);
	});

	test('закрытая личка пишется в лог с id тенанта', async () => {
		const { notify, discord, logs } = setup([]);
		discord.failures.set('openDm', new DiscordApiError(403, 'POST', '/x', 50007));
		await runAll(await notify(created({ assignees: [BOB] }, ALICE)));
		expect(logs).toContainEqual({
			event: 'dm.closed',
			level: 'warn',
			tenant: 'initech',
			user: D_BOB,
		});
	});

	test('только упомянут в описании → «упомянули в описании»', async () => {
		const { notify, discord } = setup([]);
		await runAll(await notify(created({ descriptionHtml: mentionHtml(BOB) }, ALICE)));
		expect(sent(discord).map(([channel]) => channel)).toEqual([`dm-${D_BOB}`]);
		expect(sent(discord)[0]?.[1].content.split('\n')[1]).toBe(
			`Тебя упомянули в описании · <@${D_ALICE}>`,
		);
	});
});

describe('createNotifier: comment.created', () => {
	test('упоминание в комментарии → DM упомянутому; упомянул сам себя — нет', async () => {
		const { notify, discord } = setup([route(TEXT)]);
		const deliveries = await notify(comment(mentionHtml(BOB, ALICE), ALICE));
		await runAll(deliveries);
		expect(discord.callsOf('openDm')).toEqual([[D_BOB]]);
		expect(sent(discord)).toEqual([
			[
				`dm-${D_BOB}`,
				{
					content: `**LAB-41** Название\nТебя упомянули в комментарии · <@${D_ALICE}>\n${LINK}`,
				},
			],
		]);
		expect(await notify(comment(mentionHtml(ALICE), ALICE))).toEqual([]);
	});

	test('HTML из события нет → comment берётся через getComment', async () => {
		const { notify, plane, discord } = setup([route(TEXT)]);
		plane.server.addComment({
			id: ID(200),
			issue: ITEM,
			actor: CAROL,
			comment_html: mentionHtml(BOB),
		});
		await runAll(await notify(comment(null)));
		expect(discord.callsOf('openDm')).toEqual([[D_BOB]]);
	});

	test('комментарий без упоминаний → доставок нет, запросов Plane к задаче нет', async () => {
		const { notify, plane, logs } = setup([route(TEXT)]);
		plane.server.items.clear();
		expect(await notify(comment('<p>просто текст</p>'))).toEqual([]);
		expect(logs).toContainEqual({
			event: 'notify.skip',
			tenant: 'initech',
			reason: 'no_effect',
			eventKey: 'comment.created:c1',
		});
	});

	test('comment.created с упоминанием бота → ни одного сообщения в каналы, DM только упомянутому человеку', async () => {
		const tenant = tenantOf([route(TEXT), route(FORUM)]);
		// a misconfigured table that maps the bot itself must not turn into a DM
		tenant.users = [...tenant.users, { plane: BOT, discord: D_BOT }];
		const { notify, discord } = setup([], tenant);
		await runAll(await notify(comment(mentionHtml(BOT, BOB))));
		expect(discord.callsOf('openDm')).toEqual([[D_BOB]]);
		expect(sent(discord).map(([channel]) => channel)).toEqual([`dm-${D_BOB}`]);
		expect(discord.callsOf('createForumPost')).toEqual([]);
	});
});

describe('createNotifier: English tenant', () => {
	const EN_LINK = '[Open in Plane](<https://plane.example.com/example-ws/browse/LAB-41/>)';
	const en = (channels = [route(TEXT)]) => setup(channels, english(tenantOf(channels)));

	test('created post and assignee DM in English', async () => {
		const { notify, discord } = en();
		await runAll(await notify(created({ assignees: [BOB] }, ALICE)));
		expect(sent(discord)).toEqual([
			[TEXT, { content: `**LAB-41** Название\nWork item created · <@${D_ALICE}>\n${EN_LINK}` }],
			[
				`dm-${D_BOB}`,
				{ content: `**LAB-41** Название\nYou were assigned · <@${D_ALICE}>\n${EN_LINK}` },
			],
		]);
	});

	test('closed and cancelled posts in English', async () => {
		const { notify, discord } = en();
		await runAll(await notify(updated({ stateId: S_STARTED }, { stateId: S_DONE })));
		await runAll(await notify(updated({ stateId: S_STARTED }, { stateId: S_CANCEL })));
		expect(sent(discord).map(([, m]) => m.content.split('\n')[1])).toEqual([
			'Work item closed · Carol',
			'Work item cancelled · Carol',
		]);
	});

	test('description mention DM in English', async () => {
		const { notify, discord } = en();
		await runAll(
			await notify(
				updated({ descriptionHtml: null }, { descriptionHtml: mentionHtml(BOB) }, ALICE),
			),
		);
		expect(sent(discord)).toEqual([
			[
				`dm-${D_BOB}`,
				{
					content: `**LAB-41** Название\nYou were mentioned in the description · <@${D_ALICE}>\n${EN_LINK}`,
				},
			],
		]);
	});

	test('an unknown actor is someone in English', async () => {
		const { notify, discord } = en();
		await runAll(await notify(created({}, ID(99))));
		expect(sent(discord)[0]?.[1].content).toBe(
			`**LAB-41** Название\nWork item created · someone\n${EN_LINK}`,
		);
	});

	test('no Russian text in any English post or DM', async () => {
		const { notify, discord } = en();
		await runAll(await notify(created({ assignees: [BOB], descriptionHtml: mentionHtml(BOB) })));
		await runAll(await notify(updated({ stateId: S_STARTED }, { stateId: S_DONE })));
		const texts = sent(discord).map(([, m]) => m.content.replace('Название', ''));
		expect(texts).toHaveLength(3);
		for (const t of texts) expect(t).not.toMatch(CYRILLIC);
	});

	test('one notifier, two tenants, two languages', async () => {
		const first = english(tenantOf([route(TEXT)], 'initech'));
		const second = tenantOf([route(ANNOUNCE)], 'umbrella');
		const base = setup([route(TEXT)]);
		const { notify, discord } = build(base.plane, base.discord, [first, second]);
		await runAll(await notify(created()));
		await runAll(await notify({ ...created(), tenant: 'umbrella' }));
		expect(sent(discord)).toEqual([
			[TEXT, { content: `**LAB-41** Название\nWork item created · Carol\n${EN_LINK}` }],
			[ANNOUNCE, { content: `**LAB-41** Название\nЗадача создана · Carol\n${LINK}` }],
		]);
	});
});
