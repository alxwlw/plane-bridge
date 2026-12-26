import { PlaneApiError } from '@alxwlw/plane-app/http';
import { CYRILLIC } from '@alxwlw/plane-kit/testing';
import { describe, expect, test } from 'bun:test';

import type { ChannelRoute, Tenant } from '../src/config.ts';
import { CACHE_TTL_MS } from '../src/runtime.ts';
import {
	agentMention,
	ALICE,
	ANNOUNCE,
	BOB,
	build,
	CAROL,
	clock,
	comment,
	created,
	D_ALICE,
	D_BOB,
	english,
	FORUM,
	ID,
	ITEM,
	LINK,
	mentionHtml,
	mentionTag,
	OTHER_PROJECT,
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
	VOICE,
	bindThread,
} from './notify-world.ts';

describe('createNotifier: agent.mention', () => {
	const setupMention = (
		channels: ChannelRoute[],
		urls?: { planeUrl?: string; planeWebUrl?: string },
	) => {
		const ctx = setup(channels, undefined, urls);
		ctx.plane.server.addComment({
			id: ID(200),
			issue: ITEM,
			actor: ALICE,
			comment_html: `<p>Привет, ${mentionTag(ALICE)} ${mentionTag(CAROL)} привет</p>`,
		});
		return ctx;
	};

	test('agent.mention → каналы с mention, цитата из getComment, createRunActivity; без канала — ответ «канал не настроен»', async () => {
		const { notify, discord, plane } = setupMention([
			route(TEXT),
			route(ANNOUNCE, { events: ['created'] }),
		]);
		await runAll(await notify(agentMention()));
		expect(sent(discord)).toEqual([
			[
				TEXT,
				{
					content: `**LAB-41** Название\nУпомянули бота · <@${D_ALICE}>\n${LINK}\n> Привет, <@${D_ALICE}> @Carol привет`,
				},
			],
		]);
		expect(plane.server.activities).toEqual([{ run: ID(300), body: `→ Discord: ${TEXT}` }]);

		const none = setupMention([
			route(TEXT, { events: ['created'] }),
			route(FORUM, { projectId: OTHER_PROJECT }),
		]);
		await runAll(await none.notify(agentMention()));
		expect(none.discord.calls).toEqual([]);
		expect(none.plane.server.activities).toEqual([
			{ run: ID(300), body: 'Канал для проекта не настроен' },
		]);
	});

	test('the mention post links to the web address, not the API address', async () => {
		const { notify, discord } = setupMention([route(TEXT)], {
			planeUrl: 'https://api.example.com',
			planeWebUrl: 'https://app.example.com',
		});
		await runAll(await notify(agentMention()));
		const content = String(sent(discord)[0]?.[1].content);
		expect(content).toContain('<https://app.example.com/example-ws/browse/LAB-41/>');
		expect(content).not.toContain('api.example.com');
	});

	test('ответ run — после доставок в каналы и один на событие; в форум идёт постом', async () => {
		const { notify, discord, plane } = setupMention([route(FORUM), route(TEXT)]);
		const deliveries = await notify(agentMention());
		expect(deliveries.map((d) => d.label)).toEqual([
			`agent_run:r1→channel:${FORUM}`,
			`agent_run:r1→channel:${TEXT}`,
			`agent_run:r1→run:${ID(300)}`,
		]);
		expect(plane.server.activities).toEqual([]);
		await runAll(deliveries);
		expect(plane.server.activities).toEqual([
			{ run: ID(300), body: `→ Discord: ${FORUM}, ${TEXT}` },
		]);
		expect(discord.callsOf('createForumPost')).toHaveLength(1);
	});

	test('без commentId → сообщение без цитаты, getComment не нужен', async () => {
		const { notify, discord } = setup([route(TEXT)]);
		await runAll(await notify(agentMention(null)));
		expect(sent(discord)[0]?.[1].content).toBe(
			`**LAB-41** Название\nУпомянули бота · кто-то\n${LINK}`,
		);
	});

	test('длинная цитата режется до 1000 символов и стоит после ссылки', async () => {
		const { notify, discord, plane } = setupMention([route(TEXT)]);
		plane.server.comments.get(ID(200))!.comment_html = `<p>${'я'.repeat(3000)}</p>`;
		await runAll(await notify(agentMention()));
		const lines = (sent(discord)[0]?.[1].content ?? '').split('\n');
		expect(lines[3]).toBe(`> ${'я'.repeat(999)}…`);
		expect(lines[2]).toBe(LINK);
		expect(lines).toHaveLength(4);
	});

	test('в цитате упомянутый, которого нет ни в таблице, ни в members → «@кто-то»', async () => {
		const { notify, discord, plane } = setupMention([route(TEXT)]);
		plane.server.comments.get(ID(200))!.comment_html = `<p>${mentionTag(ID(99))}</p>`;
		await runAll(await notify(agentMention()));
		expect((sent(discord)[0]?.[1].content ?? '').split('\n')[3]).toBe('> @кто-то');
	});

	test('комментарий без текста → сообщение без цитаты', async () => {
		const { notify, discord, plane } = setupMention([route(TEXT)]);
		plane.server.comments.get(ID(200))!.comment_html = '<p></p>';
		await runAll(await notify(agentMention()));
		expect(sent(discord)[0]?.[1].content).toBe(
			`**LAB-41** Название\nУпомянули бота · <@${D_ALICE}>\n${LINK}`,
		);
	});

	test('многострочная цитата — каждая строка с «> »', async () => {
		const { notify, discord, plane } = setupMention([route(TEXT)]);
		plane.server.comments.get(ID(200))!.comment_html = '<p>первая</p><p>вторая</p>';
		await runAll(await notify(agentMention()));
		expect((sent(discord)[0]?.[1].content ?? '').split('\n').slice(3)).toEqual([
			'> первая',
			'> ',
			'> вторая',
		]);
	});

	const NO_PROJECT = {
		run: ID(300),
		body: 'Не удалось отправить в Discord: проект не найден в Plane',
	};
	const UNKNOWN_PROJECT = {
		event: 'notify.skip',
		level: 'error' as const,
		tenant: 'initech',
		reason: 'unknown_project',
		eventKey: 'agent_run:r1',
	};

	for (const status of [403, 404])
		test(`проекта нет в списке Plane → run всё равно получает ответ, задача не читается (чтение ответило бы ${status})`, async () => {
			const { notify, plane, discord, logs } = setupMention([route(TEXT)]);
			plane.server.projects.clear();
			let reads = 0;
			plane.getWorkItem = async () => {
				reads++;
				throw new PlaneApiError(status, 'GET', '/work-items/');
			};
			await runAll(await notify(agentMention()));
			expect(reads).toBe(0);
			expect(discord.calls).toEqual([]);
			expect(plane.server.activities).toEqual([NO_PROJECT]);
			expect(logs).toContainEqual(UNKNOWN_PROJECT);
		});

	test('проект пропал из списка, пока читалась задача → тот же ответ run', async () => {
		const { notify, plane, discord, logs } = setupMention([route(TEXT)]);
		const read = plane.getWorkItem.bind(plane);
		plane.getWorkItem = async (projectId, workItemId) => {
			const item = await read(projectId, workItemId);
			plane.server.projects.clear();
			// The list expires during the read.
			clock.t += CACHE_TTL_MS;
			return item;
		};
		await runAll(await notify(agentMention()));
		expect(discord.calls).toEqual([]);
		expect(plane.server.activities).toEqual([NO_PROJECT]);
		expect(logs).toContainEqual(UNKNOWN_PROJECT);
	});
});

describe('hiddenProjects: проект скрыт полностью', () => {
	const hidden = (channels: ChannelRoute[]) =>
		setup(channels, { ...tenantOf(channels), hiddenProjects: [PROJECT] });
	const skipEntry = (eventKey: string) => ({
		event: 'notify.skip',
		level: undefined,
		tenant: 'initech',
		reason: 'hidden_project',
		eventKey,
	});

	test('created: ни канала, ни DM, notify.skip hidden_project, запросов Plane нет', async () => {
		const { notify, discord, plane, logs } = hidden([route(TEXT)]);
		expect(
			await notify(created({ assignees: [BOB], descriptionHtml: mentionHtml(ALICE) })),
		).toEqual([]);
		expect(discord.calls).toEqual([]);
		expect(plane.moduleCalls).toEqual([]);
		expect(logs).toEqual([skipEntry('issue.created:x')]);
	});

	test('updated: закрытие, новый исполнитель и упоминание — ничего', async () => {
		const { notify, discord, logs } = hidden([route(TEXT)]);
		expect(await notify(updated({ stateId: S_STARTED }, { stateId: S_DONE }))).toEqual([]);
		expect(await notify(updated({ assignees: [] }, { assignees: [BOB] }))).toEqual([]);
		expect(
			await notify(updated({ descriptionHtml: null }, { descriptionHtml: mentionHtml(BOB) })),
		).toEqual([]);
		expect(discord.calls).toEqual([]);
		expect(logs.map((l) => l.reason)).toEqual([
			'hidden_project',
			'hidden_project',
			'hidden_project',
		]);
	});

	test('comment.created с упоминанием: DM нет, getComment не вызывается', async () => {
		const { notify, discord, logs } = hidden([]);
		expect(await notify(comment(null))).toEqual([]);
		expect(await notify(comment(mentionHtml(BOB)))).toEqual([]);
		expect(discord.calls).toEqual([]);
		expect(logs).toEqual([skipEntry('comment.created:c1'), skipEntry('comment.created:c1')]);
	});

	test('agent.mention: ни одного вызова Discord, run получает нейтральный ответ без каналов, лог без текстов', async () => {
		const { notify, discord, plane, logs } = hidden([route(TEXT)]);
		const deliveries = await notify(agentMention());
		expect(deliveries).toHaveLength(1);
		await runAll(deliveries);
		expect(discord.calls).toEqual([]);
		expect(plane.server.activities).toEqual([
			{ run: ID(300), body: 'Пересылка в Discord для этого проекта отключена' },
		]);
		expect(JSON.stringify(plane.server.activities)).not.toContain(TEXT);
		expect(logs).toEqual([skipEntry('agent_run:r1')]);
	});

	test('другой проект того же тенанта не затронут', async () => {
		const channels = [route(TEXT)];
		const { notify, discord } = setup(channels, {
			...tenantOf(channels),
			hiddenProjects: [OTHER_PROJECT],
		});
		await runAll(await notify(created()));
		expect(sent(discord).map(([c]) => c)).toEqual([TEXT]);
	});
});

describe('логи', () => {
	test('ни одна запись не содержит названия задачи, текста описания и комментария', async () => {
		const { notify, logs } = setup([route(VOICE), route(TEXT)]);
		await runAll(
			await notify(
				created({ name: 'СЕКРЕТНОЕ-НАЗВАНИЕ', descriptionHtml: mentionHtml(BOB) }, ALICE),
			),
		);
		await notify({ ...updated({ stateId: S_STARTED }, { stateId: ID(77) }), tenant: 'initech' });
		expect(logs.length).toBeGreaterThan(0);
		expect(JSON.stringify(logs)).not.toContain('СЕКРЕТНОЕ');
	});
});

describe('createNotifier: English tenant, agent.mention', () => {
	const EN_LINK = '[Open in Plane](<https://plane.example.com/example-ws/browse/LAB-41/>)';
	const world = (channels: ChannelRoute[], over: Partial<Tenant> = {}) => {
		const ctx = setup(channels, { ...english(tenantOf(channels)), ...over });
		ctx.plane.server.addComment({
			id: ID(200),
			issue: ITEM,
			actor: ALICE,
			comment_html: `<p>Привет, ${mentionTag(ALICE)} ${mentionTag(ID(99))}</p>`,
		});
		return ctx;
	};

	test('bot mention post in English', async () => {
		const { notify, discord, plane } = world([route(TEXT)]);
		await runAll(await notify(agentMention()));
		expect(sent(discord)).toEqual([
			[
				TEXT,
				{
					content: `**LAB-41** Название\nBot mentioned · <@${D_ALICE}>\n${EN_LINK}\n> Привет, <@${D_ALICE}> @someone`,
				},
			],
		]);
		expect(plane.server.activities).toEqual([{ run: ID(300), body: `→ Discord: ${TEXT}` }]);
	});

	test('a bot mention without a comment names someone in English', async () => {
		const { notify, discord } = world([route(TEXT)]);
		await runAll(await notify(agentMention(null)));
		expect(sent(discord)[0]?.[1].content).toBe(
			`**LAB-41** Название\nBot mentioned · someone\n${EN_LINK}`,
		);
	});

	test('run answers in English', async () => {
		const hidden = world([route(TEXT)], { hiddenProjects: [PROJECT] });
		await runAll(await hidden.notify(agentMention()));
		const noChannel = world([route(TEXT, { events: ['created'] })]);
		await runAll(await noChannel.notify(agentMention()));
		const inThread = world([route(FORUM)]);
		bindThread(inThread.links, FORUM, '140000000000000001');
		await runAll(await inThread.notify(agentMention()));
		const noProject = world([route(TEXT)]);
		noProject.plane.server.projects.clear();
		await runAll(await noProject.notify(agentMention()));
		const bodies = [hidden, noChannel, inThread, noProject].map((w) =>
			w.plane.server.activities.map((a) => a.body),
		);
		expect(bodies).toEqual([
			['Forwarding to Discord is turned off for this project'],
			['No channel is set up for this project'],
			['→ Discord: to the work item thread'],
			['Could not send to Discord: project not found in Plane'],
		]);
		for (const b of bodies.flat()) expect(b).not.toMatch(CYRILLIC);
	});

	test('comment mention DM in English', async () => {
		const { notify, discord } = world([route(TEXT)]);
		await runAll(await notify(comment(mentionHtml(BOB), ALICE)));
		expect(sent(discord)).toEqual([
			[
				`dm-${D_BOB}`,
				{
					content: `**LAB-41** Название\nYou were mentioned in a comment · <@${D_ALICE}>\n${EN_LINK}`,
				},
			],
		]);
	});
});

describe('общий воркспейс: на упоминание агента отвечает один тенант', () => {
	const UMBRELLA_CHANNEL = ANNOUNCE;
	/** Two servers of one workspace; `mine` of the event's project is the second one's. */
	const world = (mine: 'umbrella' | 'nobody', over: Partial<Tenant> = {}) => {
		const base = setup([route(TEXT)]);
		const first: Tenant = { ...tenantOf([route(TEXT)]), projects: [OTHER_PROJECT], ...over };
		const second: Tenant = {
			...tenantOf([route(UMBRELLA_CHANNEL)], 'umbrella'),
			projects: mine === 'umbrella' ? [PROJECT] : [ID(3)],
			...over,
		};
		const ctx = build(base.plane, base.discord, [first, second]);
		const mention = async () => {
			for (const tenant of ['initech', 'umbrella'])
				await runAll(await ctx.notify({ ...agentMention(null), tenant }));
		};
		return { ...ctx, mention };
	};
	const skips = (logs: ReturnType<typeof world>['logs']) =>
		logs.map((l) => [l.tenant, l.reason] as const);

	test('два тенанта одного workspace: отвечает тот, чей проект; второй молчит', async () => {
		const w = world('umbrella');
		await w.mention();
		expect(w.plane.server.activities).toEqual([{ run: ID(300), body: `→ Discord: ${ANNOUNCE}` }]);
		expect(sent(w.discord).map(([channel]) => channel)).toEqual([ANNOUNCE]);
		expect(skips(w.logs)).toEqual([['initech', 'not_owner']]);
	});

	test('проекта нет ни у кого: нейтральный ответ первого тенанта', async () => {
		const w = world('nobody');
		await w.mention();
		expect(w.plane.server.activities).toEqual([
			{ run: ID(300), body: 'Пересылка в Discord для этого проекта отключена' },
		]);
		expect(w.discord.calls).toEqual([]);
		expect(skips(w.logs)).toEqual([
			['initech', 'hidden_project'],
			['umbrella', 'not_owner'],
		]);
	});

	test('скрытая метка: один нейтральный ответ, в Discord ничего', async () => {
		const w = world('umbrella', { hiddenLabels: [{ projectId: PROJECT, labelId: ID(40) }] });
		w.plane.server.items.get(ITEM)!.labels = [ID(40)];
		await w.mention();
		expect(w.plane.server.activities).toEqual([
			{ run: ID(300), body: 'Пересылка в Discord для этого проекта отключена' },
		]);
		expect(w.discord.calls).toEqual([]);
		expect(skips(w.logs)).toEqual([
			['initech', 'not_owner'],
			['umbrella', 'hidden_label'],
		]);
	});
});
