import { PlaneApiError } from '@alxwlw/plane-app/http';
import type { Locale } from '@alxwlw/plane-kit/locale';
import type { LogEntry } from '@alxwlw/plane-kit/log';
import { CYRILLIC } from '@alxwlw/plane-kit/testing';
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Tenant } from '../src/config.ts';
import type { GatewayMessage } from '../src/discord/gateway.ts';
import { DiscordApiError } from '../src/discord/rest.ts';
import { createRuntime } from '../src/runtime.ts';
import { Store } from '../src/store.ts';
import { createThreadSync } from '../src/thread-sync.ts';
import { addProjects, archive, FakePlane } from './fake-plane.ts';

const APP = '999999999999999999';
const GUILD = '111111111111111111';
const THREAD = '222222222222222224';
const PARENT = '222222222222222221';
const MSG = '444444444444444441';
const AUTHOR = '555555555555555551';
const LINKED = '555555555555555552';
const P_LAB = '00000000-0000-4000-8000-0000000000a1';
const P_ENG = '00000000-0000-4000-8000-0000000000a2';
const P_HIDDEN = '00000000-0000-4000-8000-0000000000a3';
const ITEM = '00000000-0000-4000-8000-000000000101';
const PLANE_USER = 'plane-user-1';
const SECRET_TEXT = 'сверхсекретный текст сообщения';

const tenant = (): Tenant => ({
	id: 'initech',
	guildId: GUILD,
	workspace: 'example-ws',
	locale: 'ru',
	workspaceId: '00000000-0000-4000-8000-000000000002',
	auth: { clientId: 'cid', clientSecret: 'csecret', appInstallationId: 'inst' },
	webhookSecret: 'whsec',
	serviceChannelId: null,
	createIn: 'project',
	silenceHours: 72,
	hiddenProjects: [P_HIDDEN],
	projects: null,
	hiddenLabels: [],
	channels: [],
	users: [{ plane: PLANE_USER, discord: LINKED }],
});

const message = (over: Partial<GatewayMessage> = {}): GatewayMessage => ({
	id: MSG,
	channelId: THREAD,
	guildId: GUILD,
	type: 0,
	content: 'Нашёл причину, правка в пути',
	author: { id: AUTHOR, name: 'Мира', bot: false },
	webhookId: null,
	applicationId: null,
	attachments: [],
	mentions: [],
	...over,
});

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A store with a row written before projects were recorded: the interface cannot write one. */
function storeWithOldRow(): Store {
	const dir = mkdtempSync(join(tmpdir(), 'plane-discord-sync-'));
	dirs.push(dir);
	const path = join(dir, 'state.sqlite');
	const store = new Store(path);
	const raw = new Database(path);
	raw
		.query('INSERT INTO threads (tenant, work_item_id, channel_id, thread_id) VALUES (?, ?, ?, ?)')
		.run('initech', ITEM, PARENT, THREAD);
	raw.close();
	return store;
}

function setup(
	opts: { bind?: boolean; projectId?: string | null; itemProject?: string; locale?: Locale } = {},
) {
	const plane = new FakePlane();
	addProjects(plane, [
		{ id: P_LAB, identifier: 'LAB', name: 'Lab', archived: false },
		{ id: P_ENG, identifier: 'ENG', name: 'Eng', archived: false },
		{ id: P_HIDDEN, identifier: 'ZEN', name: 'Hidden', archived: false },
	]);
	plane.server.addItem({
		id: ITEM,
		project: opts.itemProject ?? P_ENG,
		sequence_id: 7,
		name: 'Задача',
		state: 's',
	});
	const t = { ...tenant(), locale: opts.locale ?? 'ru' };
	const rt = createRuntime(t, { planeUrl: 'https://plane.example.com', plane });
	const projectId = opts.projectId === undefined ? P_ENG : opts.projectId;
	const store = projectId === null ? storeWithOldRow() : new Store(':memory:');
	const links = store.threadLinks({ applicationId: APP, log: () => {} });
	if (opts.bind !== false && projectId !== null)
		links.bind({
			tenant: 'initech',
			workItemId: ITEM,
			channelId: PARENT,
			threadId: THREAD,
			projectId,
		});
	const logs: LogEntry[] = [];
	const sync = createThreadSync({
		runtimes: new Map([['initech', rt]]),
		links,
		store,
		log: (e) => logs.push(e),
	});
	return { plane, store, links, sync, logs, tenant: t };
}

describe('createThreadSync', () => {
	test('сообщение в привязанном треде → комментарий «Имя (Discord): …» со ссылкой и external_id', async () => {
		const w = setup();
		await w.sync(message());
		expect(w.plane.server.createdComments).toHaveLength(1);
		const c = w.plane.server.createdComments[0]!;
		expect(c.project).toBe(P_ENG);
		expect(c.issue).toBe(ITEM);
		expect(c.external_source).toBe('discord');
		expect(c.external_id).toBe(`${ITEM}:${MSG}`);
		expect(c.comment_html).toBe(
			'<p><strong>Мира</strong> (Discord):</p><p>Нашёл причину, правка в пути</p>' +
				`<p><a href="https://discord.com/channels/${GUILD}/${THREAD}/${MSG}">сообщение</a></p>`,
		);
		expect(w.logs.find((l) => l.event === 'sync.done')).toMatchObject({
			tenant: 'initech',
			thread: THREAD,
			message: MSG,
			created: true,
		});
	});

	test('повтор того же сообщения → второго комментария нет', async () => {
		const w = setup();
		await w.sync(message());
		await w.sync(message());
		expect(w.plane.server.createdComments).toHaveLength(1);
		expect(w.logs.some((l) => l.event === 'sync.duplicate')).toBe(true);
	});

	test('сообщение уже записано с прежним external_id (без задачи) → второго комментария нет', async () => {
		const w = setup();
		w.plane.server.addComment({
			id: 'c-old',
			issue: ITEM,
			actor: 'bot-1',
			comment_html: '<p>x</p>',
			external_source: 'discord',
			external_id: MSG,
		});
		await w.sync(message());
		expect(w.plane.server.createdComments).toHaveLength(0);
		expect(w.logs.some((l) => l.event === 'sync.duplicate')).toBe(true);
	});

	test('сообщение с нашим application_id, нашего webhook и нашего бота → пропуск', async () => {
		const w = setup();
		w.links.rememberWebhook(PARENT, { id: '777777777777777771', token: 'tok' });
		await w.sync(message({ id: '1', applicationId: APP }));
		await w.sync(message({ id: '2', webhookId: '777777777777777771' }));
		await w.sync(message({ id: '3', author: { id: APP, name: 'Plane', bot: true } }));
		expect(w.plane.server.createdComments).toHaveLength(0);
		expect(w.logs).toEqual([]);
	});

	test('чужой webhook в привязанном треде → комментарий', async () => {
		const w = setup();
		w.links.rememberWebhook(PARENT, { id: '777777777777777771', token: 'tok' });
		await w.sync(
			message({
				webhookId: '777777777777777772',
				author: { id: '888888888888888881', name: 'Grafana', bot: true },
			}),
		);
		expect(w.plane.server.createdComments).toHaveLength(1);
		expect(w.plane.server.createdComments[0]!.comment_html).toContain('<strong>Grafana</strong>');
	});

	test('системные сообщения (type 18, 21) → пропуск; ответ (type 19) синхронизируется', async () => {
		const w = setup();
		await w.sync(message({ id: '1', type: 18 }));
		await w.sync(message({ id: '2', type: 21 }));
		expect(w.plane.server.createdComments).toHaveLength(0);
		await w.sync(message({ id: '3', type: 19 }));
		expect(w.plane.server.createdComments).toHaveLength(1);
	});

	test('тред без привязки → ничего', async () => {
		const w = setup({ bind: false });
		await w.sync(message());
		expect(w.plane.server.createdComments).toHaveLength(0);
		expect(w.logs).toEqual([]);
	});

	test('автор из таблицы → упоминание Plane, упоминания в тексте — по таблице или @имя', async () => {
		const w = setup();
		await w.sync(
			message({
				author: { id: LINKED, name: 'Linked', bot: false },
				content: `привет <@${LINKED}> и <@${AUTHOR}>`,
				mentions: [
					{ id: LINKED, name: 'Linked' },
					{ id: AUTHOR, name: 'Мира' },
				],
			}),
		);
		const html = w.plane.server.createdComments[0]!.comment_html!;
		expect(html).toStartWith('<p><strong><mention-component id="');
		const mentions = [...html.matchAll(/entity_identifier="([^"]+)"/g)].map((m) => m[1]);
		expect(mentions).toEqual([PLANE_USER, PLANE_USER]);
		expect(html).toContain(' и Мира');
		expect(html).not.toContain('Linked');
	});

	test('вложения — ссылками, не http — отбрасываются', async () => {
		const w = setup();
		await w.sync(
			message({
				content: '',
				attachments: [
					{ url: 'https://cdn.example.com/a.png?x=1&y=2', filename: 'a<b>.png' },
					{ url: 'javascript:alert(1)', filename: 'evil' },
				],
			}),
		);
		expect(w.plane.server.createdComments[0]!.comment_html).toBe(
			'<p><strong>Мира</strong> (Discord):</p>' +
				'<ul><li><a href="https://cdn.example.com/a.png?x=1&amp;y=2">a&lt;b&gt;.png</a></li></ul>' +
				`<p><a href="https://discord.com/channels/${GUILD}/${THREAD}/${MSG}">сообщение</a></p>`,
		);
	});

	test('пустой текст без вложений → пропуск и sync.empty без текста', async () => {
		const w = setup();
		await w.sync(message({ content: '  ' }));
		expect(w.plane.server.createdComments).toHaveLength(0);
		expect(w.logs).toEqual([
			{ event: 'sync.empty', level: 'warn', tenant: 'initech', thread: THREAD, message: MSG },
		]);
	});

	test('старая строка без project_id: задача в первом проекте списка → комментарий в нём', async () => {
		const w = setup({ projectId: null, itemProject: P_LAB });
		await w.sync(message());
		expect(w.plane.server.createdComments.map((c) => c.project)).toEqual([P_LAB]);
	});

	test('старая строка без project_id → комментарий ушёл в найденный проект', async () => {
		const w = setup({ projectId: null, itemProject: P_ENG });
		await w.sync(message());
		expect(w.plane.server.createdComments[0]!.project).toBe(P_ENG);
	});

	const unresolved = [
		{
			event: 'sync.unresolved',
			level: 'warn' as const,
			tenant: 'initech',
			thread: THREAD,
			message: MSG,
		},
	];

	test('строка без project_id и задача в архиве единственного проекта → sync.unresolved', async () => {
		const w = setup({ projectId: null, itemProject: P_LAB });
		for (const id of [P_ENG, P_HIDDEN]) w.plane.server.projects.delete(id);
		archive(w.plane, ITEM);
		await w.sync(message());
		expect(w.plane.server.createdComments).toHaveLength(0);
		expect(w.logs).toEqual(unresolved.map((entry) => ({ ...entry, item: ITEM })));
	});

	test('строка без project_id и задача нигде не найдена → sync.unresolved', async () => {
		const w = setup({ projectId: null });
		w.plane.server.items.clear();
		await w.sync(message());
		expect(w.plane.server.createdComments).toHaveLength(0);
		expect(w.logs).toEqual(unresolved.map((entry) => ({ ...entry, item: ITEM })));
	});

	test('строка без project_id: сбой Plane (не 404 и не 403) при обходе пробрасывается', async () => {
		const w = setup({ projectId: null });
		w.plane.getWorkItem = async () => {
			throw new PlaneApiError(500, 'GET', '/x/');
		};
		await expect(w.sync(message())).rejects.toThrow(PlaneApiError);
		expect(w.plane.server.createdComments).toHaveLength(0);
		expect(w.logs).toEqual([]);
	});

	test('длинное имя автора режется; упоминание вне списка mentions → «пользователь»', async () => {
		const w = setup();
		await w.sync(
			message({
				author: { id: AUTHOR, name: 'Я'.repeat(100), bot: false },
				content: `<@${LINKED}x> <@4242>`,
			}),
		);
		const html = w.plane.server.createdComments[0]!.comment_html!;
		expect(html).toStartWith(`<p><strong>${'Я'.repeat(79)}…</strong> (Discord):</p>`);
		expect(html).toContain('пользователь');
	});

	test('сообщение без guild_id → ссылка на сервер тенанта', async () => {
		const w = setup();
		await w.sync(message({ guildId: null }));
		expect(w.plane.server.createdComments[0]!.comment_html).toContain(
			`https://discord.com/channels/${GUILD}/${THREAD}/${MSG}`,
		);
	});

	test('тенант привязки не настроен → sync.skipped no_tenant', async () => {
		const w = setup();
		w.links.bind({
			tenant: 'gone',
			workItemId: 'item-x',
			channelId: PARENT,
			threadId: '222222222222222229',
			projectId: P_ENG,
		});
		await w.sync(message({ channelId: '222222222222222229' }));
		expect(w.logs).toEqual([
			{
				event: 'sync.skipped',
				level: 'warn',
				tenant: 'gone',
				thread: '222222222222222229',
				message: MSG,
				reason: 'no_tenant',
			},
		]);
	});

	test('имя вложения: пустое → «файл», длинное → 200 символов', async () => {
		const w = setup();
		await w.sync(
			message({
				content: '',
				attachments: [
					{ url: 'https://cdn.example.com/x', filename: '' },
					{ url: 'https://cdn.example.com/y', filename: 'ы'.repeat(300) },
				],
			}),
		);
		const html = w.plane.server.createdComments[0]!.comment_html!;
		expect(html).toContain('<a href="https://cdn.example.com/x">файл</a>');
		expect(html).toContain(`<a href="https://cdn.example.com/y">${'ы'.repeat(199)}…</a>`);
	});

	test('задача скрытого проекта → пропуск без текста в логе', async () => {
		const w = setup({ projectId: P_HIDDEN, itemProject: P_HIDDEN });
		await w.sync(message({ content: SECRET_TEXT }));
		expect(w.plane.server.createdComments).toHaveLength(0);
		expect(w.plane.calls).toEqual([]);
		expect(w.logs).toEqual([
			{ event: 'sync.skipped', tenant: 'initech', thread: THREAD, message: MSG, reason: 'hidden' },
		]);
	});

	test('тред задачи со скрытой меткой → пропуск hidden, комментария нет', async () => {
		const w = setup();
		w.tenant.hiddenLabels = [{ projectId: P_ENG, labelId: 'label-1' }];
		w.plane.server.items.get(ITEM)!.labels = ['label-1'];
		await w.sync(message({ content: SECRET_TEXT }));
		expect(w.plane.server.createdComments).toHaveLength(0);
		expect(w.logs).toEqual([
			{ event: 'sync.skipped', tenant: 'initech', thread: THREAD, message: MSG, reason: 'hidden' },
		]);
	});

	test('скрытый проект, найденный обходом (первый в списке) → тоже пропуск', async () => {
		const w = setup({ projectId: null, itemProject: P_HIDDEN });
		for (const id of [P_LAB, P_ENG]) w.plane.server.projects.delete(id);
		await w.sync(message({ content: SECRET_TEXT }));
		expect(w.plane.server.createdComments).toHaveLength(0);
		expect(w.logs.map((l) => l.event)).toEqual(['sync.skipped']);
	});

	test('скрытый проект, найденный обходом → тоже пропуск', async () => {
		const w = setup({ projectId: null, itemProject: P_HIDDEN });
		await w.sync(message({ content: SECRET_TEXT }));
		expect(w.plane.server.createdComments).toHaveLength(0);
		expect(w.logs.map((l) => l.event)).toEqual(['sync.skipped']);
	});

	test('в логах нет текста сообщения', async () => {
		const w = setup();
		await w.sync(message({ content: SECRET_TEXT }));
		expect(JSON.stringify(w.logs)).not.toContain(SECRET_TEXT);
	});

	test('длинный текст режется до 4000 символов', async () => {
		const w = setup();
		await w.sync(message({ content: 'я'.repeat(5000) }));
		const html = w.plane.server.createdComments[0]!.comment_html!;
		expect(html).toContain('я'.repeat(3999) + '…');
		expect(html).not.toContain('я'.repeat(4000));
	});

	test('сбой Plane пробрасывается (очередь повторит)', async () => {
		const w = setup();
		w.plane.createComment = async () => {
			throw new Error('boom');
		};
		await expect(w.sync(message())).rejects.toThrow('boom');
	});

	test('thread comment in English', async () => {
		const w = setup({ locale: 'en' });
		await w.sync(
			message({
				author: { id: AUTHOR, name: 'Mira', bot: false },
				content: 'cc <@555555555555555559>',
				mentions: [
					{ id: '555555555555555559', name: 'Ken' },
					{ id: LINKED, name: 'Lin' },
				],
				attachments: [{ url: 'https://cdn.example.com/a.png', filename: '' }],
			}),
		);
		const html = w.plane.server.createdComments[0]!.comment_html!;
		expect(html).toBe(
			'<p><strong>Mira</strong> (Discord):</p><p>cc Ken</p>' +
				'<ul><li><a href="https://cdn.example.com/a.png">file</a></li></ul>' +
				`<p><a href="https://discord.com/channels/${GUILD}/${THREAD}/${MSG}">message</a></p>`,
		);
		const bare = setup({ locale: 'en' });
		await bare.sync(
			message({
				author: { id: AUTHOR, name: 'Mira', bot: false },
				content: 'cc <@555555555555555559>',
				mentions: [],
			}),
		);
		expect(bare.plane.server.createdComments[0]!.comment_html).toContain('<p>cc user</p>');
		expect(html).not.toMatch(CYRILLIC);
		expect(bare.plane.server.createdComments[0]!.comment_html).not.toMatch(CYRILLIC);
	});
});

describe('перенос задачи без события', () => {
	const skipped = {
		event: 'sync.skipped',
		tenant: 'initech',
		thread: THREAD,
		message: MSG,
		reason: 'hidden',
	};
	const moved = { event: 'thread.moved', tenant: 'initech', item: ITEM, threads: 1 };
	const done = {
		event: 'sync.done',
		tenant: 'initech',
		thread: THREAD,
		message: MSG,
		created: true,
	};
	const recorded = (w: ReturnType<typeof setup>) =>
		w.links.projectOf(
			{ locate: async () => null },
			{ tenant: 'initech', workItemId: ITEM, channelId: PARENT, threadId: THREAD },
		);
	const postedTo = (w: ReturnType<typeof setup>) =>
		w.plane.server.createdComments.map((c) => c.project);
	/** A transfer the service heard nothing of. */
	const transfer = (w: ReturnType<typeof setup>, project: string) => {
		w.plane.server.addState({ id: 's2', project, name: 'Todo', group: 'unstarted' });
		w.plane.server.transfer(ITEM, project);
	};

	test.each(['project', 'intake'] as const)(
		'задача перенесена → комментарий в новом проекте, он записан за тредом (createIn %s)',
		async (createIn) => {
			const w = setup();
			w.tenant.createIn = createIn;
			transfer(w, P_LAB);
			await w.sync(message());
			expect(postedTo(w)).toEqual([P_LAB]);
			expect(w.plane.server.commentsOf(ITEM)).toHaveLength(1);
			expect(await recorded(w)).toBe(P_LAB);
			expect(w.logs).toEqual([moved, done]);
		},
	);

	test('перенесена → новый проект записан и за сообщением, из которого задача, и за её заявкой', async () => {
		const w = setup();
		w.store.putDiscordItem('initech', 'msg-1', P_ENG, ITEM);
		w.store.intakeRequests.file(
			{
				tenant: 'initech',
				workItemId: ITEM,
				projectId: P_ENG,
				channelId: PARENT,
				messageId: 'msg-1',
			},
			1,
		);
		transfer(w, P_LAB);
		await w.sync(message());
		expect(await recorded(w)).toBe(P_LAB);
		expect(w.store.getDiscordItem('initech', 'msg-1')?.projectId).toBe(P_LAB);
		expect(w.store.intakeRequests.due('initech', 5).map((r) => r.projectId)).toEqual([P_LAB]);
	});

	test('перенесена в скрытый проект → комментария нет нигде, следующее сообщение Plane не спрашивает', async () => {
		const w = setup();
		transfer(w, P_HIDDEN);
		await w.sync(message({ content: SECRET_TEXT }));
		expect(postedTo(w)).toEqual([]);
		expect(await recorded(w)).toBe(P_HIDDEN);
		expect(w.logs).toEqual([moved, skipped]);
		w.plane.calls.length = 0;
		await w.sync(message({ content: SECRET_TEXT }));
		expect(w.plane.calls).toEqual([]);
		expect(postedTo(w)).toEqual([]);
	});

	test('перенесена под скрытую метку нового проекта → комментария нет нигде', async () => {
		const w = setup();
		w.tenant.hiddenLabels = [{ projectId: P_LAB, labelId: 'label-1' }];
		transfer(w, P_LAB);
		w.plane.server.items.get(ITEM)!.labels = ['label-1'];
		await w.sync(message({ content: SECRET_TEXT }));
		expect(postedTo(w)).toEqual([]);
		expect(w.logs).toEqual([moved, skipped]);
	});

	test('в архиве (404, обход не находит) → комментарий через записанный проект', async () => {
		const w = setup();
		archive(w.plane, ITEM);
		await w.sync(message());
		expect(postedTo(w)).toEqual([P_ENG]);
		expect(await recorded(w)).toBe(P_ENG);
		expect(w.logs).toEqual([done]);
	});

	test('404, а обход называет записанный проект → это не перенос', async () => {
		const w = setup();
		w.plane.failNext('getWorkItem', new PlaneApiError(404, 'GET', '/x/'));
		await w.sync(message());
		expect(postedTo(w)).toEqual([P_ENG]);
		expect(w.logs).toEqual([done]);
	});

	test.each([
		['без скрытых меток', []],
		['со скрытой меткой в проекте', [{ projectId: P_ENG, labelId: 'label-1' }]],
	])('задача на месте, %s → одно чтение задачи, обхода нет', async (_name, hiddenLabels) => {
		const w = setup();
		w.tenant.hiddenLabels = hiddenLabels;
		w.plane.server.items.get(ITEM)!.labels = [];
		await w.sync(message());
		expect(w.plane.calls).toEqual(['getWorkItem', 'findCommentByExternalId', 'createComment']);
	});

	test.each([
		['без скрытых меток', []],
		['со скрытой меткой в проекте', [{ projectId: P_ENG, labelId: 'label-1' }]],
	])(
		'заявка без решения, %s → по id не видна нигде, комментарий в записанном проекте',
		async (_name, hiddenLabels) => {
			const w = setup();
			w.tenant.createIn = 'intake';
			w.tenant.hiddenLabels = hiddenLabels;
			w.plane.server.projects.get(P_ENG)!.intake_view = true;
			w.plane.server.items.delete(ITEM);
			w.plane.server.addState({ id: 't', project: P_ENG, name: 'Triage', group: 'triage' });
			w.plane.server.addRequest({ id: ITEM, project: P_ENG, name: 'Заявка', labels: [] });
			await w.sync(message());
			expect(postedTo(w)).toEqual([P_ENG]);
			expect(w.logs).toEqual([done]);
			// The walk over the three projects; the record of Intake only for the labels, after it.
			expect(w.plane.calls).toEqual([
				'getWorkItem',
				'listProjects',
				'getWorkItem',
				'getWorkItem',
				'getWorkItem',
				...(hiddenLabels.length === 0 ? [] : ['getWorkItem', 'getIntakeItem']),
				'findCommentByExternalId',
				'createComment',
			]);
		},
	);

	test.each(['the record of the former project', 'a 403'] as const)(
		'перенесена, а Intake прежнего проекта отвечает: %s → комментарий в новом проекте',
		async (answer) => {
			const w = setup();
			w.tenant.createIn = 'intake';
			const stale = await w.plane.getWorkItem(P_ENG, ITEM);
			transfer(w, P_LAB);
			w.plane.getIntakeItem = async () => {
				if (answer === 'a 403') throw new PlaneApiError(403, 'GET', '/intake-issues/');
				return { status: 'accepted', duplicateOf: null, item: stale };
			};
			await w.sync(message());
			expect(postedTo(w)).toEqual([P_LAB]);
			expect(w.plane.server.commentsOf(ITEM)).toHaveLength(1);
			expect(w.logs).toEqual([moved, done]);
		},
	);

	test('чтение в найденном проекте ответило 404 → ошибка наружу, Intake не спрошен, комментария нет', async () => {
		const w = setup();
		w.tenant.createIn = 'intake';
		transfer(w, P_LAB);
		const ask = w.plane.getWorkItem.bind(w.plane);
		let shown = 0;
		w.plane.getWorkItem = async (projectId, workItemId) => {
			// The search is answered; the read that follows it is refused.
			if (projectId === P_LAB && ++shown === 2) throw new PlaneApiError(404, 'GET', '/x/');
			return ask(projectId, workItemId);
		};
		await expect(w.sync(message())).rejects.toMatchObject({ status: 404 });
		expect(w.plane.calls).not.toContain('getIntakeItem');
		expect(postedTo(w)).toEqual([]);
	});

	test('в архиве под скрытыми метками проекта → метки не прочесть, ошибка 404 наружу, комментария нет', async () => {
		const w = setup();
		w.tenant.hiddenLabels = [{ projectId: P_ENG, labelId: 'label-1' }];
		archive(w.plane, ITEM);
		await expect(w.sync(message({ content: SECRET_TEXT }))).rejects.toMatchObject({ status: 404 });
		expect(postedTo(w)).toEqual([]);
		expect(w.logs).toEqual([]);
	});

	test.each([403, 500])(
		'чтение ответило %i → ошибка наружу, комментария и обхода нет',
		async (status) => {
			const w = setup();
			w.plane.failNext('getWorkItem', new PlaneApiError(status, 'GET', '/x/'));
			await expect(w.sync(message())).rejects.toMatchObject({ status });
			expect(postedTo(w)).toEqual([]);
			expect(w.plane.calls).toEqual(['getWorkItem']);
			expect(w.logs).toEqual([]);
		},
	);

	test('404 не от Plane → ошибка наружу, обхода нет', async () => {
		const w = setup();
		const foreign = Object.assign(new Error('not plane'), { status: 404 });
		w.plane.failNext('getWorkItem', foreign);
		await expect(w.sync(message())).rejects.toBe(foreign);
		expect(postedTo(w)).toEqual([]);
		expect(w.plane.calls).toEqual(['getWorkItem']);
	});

	test('тред отвязан, пока искали задачу → thread.moved не пишется, комментарий доходит', async () => {
		const w = setup();
		transfer(w, P_LAB);
		const ask = w.plane.getWorkItem.bind(w.plane);
		w.plane.getWorkItem = async (projectId, workItemId) => {
			const link = w.links.incoming(message());
			if (link !== null)
				w.links.dropIfGone(link, new DiscordApiError(400, 'GET', '/channels/:id', 10003));
			return ask(projectId, workItemId);
		};
		await w.sync(message());
		expect(postedTo(w)).toEqual([P_LAB]);
		expect(w.logs).toEqual([done]);
	});
});
