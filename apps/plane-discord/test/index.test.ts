import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import { createHmac } from 'node:crypto';

import { Gateway } from '../src/discord/gateway.ts';
import { startService } from '../src/index.ts';
import { DEFAULT_LOCALE } from '@alxwlw/plane-kit/locale';
import { messages as catalog } from '../src/i18n.ts';
import { commandPayload, submitPayload } from './discord-harness.ts';
import { Store } from '../src/store.ts';
import { fixture } from './fixtures.ts';
import {
	ask,
	ASSIGNEE,
	CHANNEL,
	delivery,
	DM_USER,
	ENV,
	GUILD,
	humanState,
	json,
	messages,
	post,
	PROJECT,
	running,
	SECRET,
	SERVICE,
	sign,
	signed,
	start,
	TENANTS,
	WORKSPACE,
	world,
} from './index-world.ts';

afterEach(async () => {
	for (const service of running.splice(0)) await service.stop();
});

describe('startService', () => {
	test('/healthz → ok, строка listening с картой тенантов без секретов', async () => {
		const { w, url } = start();
		const res = await fetch(url('/healthz'));
		expect(res.status).toBe(200);
		expect(await res.text()).toBe('ok');
		const listening = w.entries().find((e) => e.event === 'listening');
		expect(listening).toMatchObject({
			tenants: [{ id: 'acme', locale: 'ru', channels: 1, users: 1 }],
		});
		expect(typeof listening?.port).toBe('number');
		for (const secret of ['client-secret-value', 'bot-token-value', SECRET])
			expect(w.lines.join('\n')).not.toContain(secret);
	});

	test('плохой конфиг → исключение с именем переменной, порт не открыт', () => {
		const w = world();
		const { PLANE_DISCORD_ACME_WEBHOOK_SECRET: _drop, ...partial } = ENV;
		expect(() => startService(partial, w.options)).toThrow('PLANE_DISCORD_ACME_WEBHOOK_SECRET');
		expect(w.lines).toEqual([]);
	});

	test('вебхук Plane → сообщение в канал Discord (сквозной путь через очередь)', async () => {
		const { w, service, url } = start();
		const res = await post(url(''), delivery('00000000-0000-4000-8000-0000000000a1'));
		expect(res.status).toBe(200);
		await service.idle();
		const sent = messages(w);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.body?.content).toContain('**LAB-57**');
		expect(w.entries().some((e) => e.event === 'plane.accepted')).toBe(true);
	});

	test('the notification links to PLANE_WEB_URL while every Plane request goes to PLANE_URL', async () => {
		const { w, service, url } = start(world(), {
			...ENV,
			PLANE_DISCORD_PLANE_URL: 'https://api.example.com',
			PLANE_DISCORD_PLANE_WEB_URL: 'https://app.example.com/',
		});
		expect((await post(url(''), delivery('00000000-0000-4000-8000-0000000000a2'))).status).toBe(
			200,
		);
		await service.idle();
		const content = String(messages(w)[0]?.body?.content);
		expect(content).toContain('<https://app.example.com/example-ws/browse/LAB-57/>');
		expect(content).not.toContain('api.example.com');
		expect(w.planeHosts.length).toBeGreaterThan(0);
		expect(new Set(w.planeHosts)).toEqual(new Set(['api.example.com']));
	});

	test('один вебхук, два сервера: сообщение уходит в канал только своего', async () => {
		const other = '00000000-0000-4000-8000-0000000000e2';
		const otherChannel = '333333333333333334';
		const [acme] = JSON.parse(TENANTS).tenants;
		const beta = {
			...acme,
			id: 'beta',
			guildId: '111111111111111112',
			projects: [other],
			channels: [{ channelId: otherChannel, projectId: other }],
		};
		const w = world();
		w.options.readFile = () =>
			JSON.stringify({ tenants: [{ ...acme, projects: [PROJECT] }, beta] });
		const { service, url } = start(w, {
			...ENV,
			PLANE_DISCORD_BETA_PLANE_SECRET: 'beta-client-secret',
			PLANE_DISCORD_BETA_WEBHOOK_SECRET: SECRET,
		});
		// With an assignee: a DM depends on no channel route, only on what the server may see.
		const res = await post(
			url(''),
			signed('plane-app-workitem-created', (b) => {
				b.data.assignees = [{ id: ASSIGNEE }];
			}),
		);
		expect(res.status).toBe(200);
		await service.idle();
		const accepted = w.entries().filter((e) => e.event === 'plane.accepted');
		expect(accepted.map((e) => e.tenant)).toEqual(['acme', 'beta']);
		expect(
			w.discord
				.filter((c) => c.method === 'POST' && c.path.endsWith('/messages'))
				.map((c) => c.path)
				.sort(),
		).toEqual([`/channels/${CHANNEL}/messages`, '/channels/dm1/messages']);
		expect(
			w.entries().filter((e) => e.event === 'notify.skip' && e.reason === 'hidden_project'),
		).toMatchObject([{ tenant: 'beta' }]);
	});

	test('комментарий Plane по задаче с тредом → webhook приложения из списка канала, сообщение в тред', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'plane-discord-'));
		try {
			const db = join(dir, 'state.sqlite');
			const seed = new Store(db);
			seed.putThread(
				'acme',
				'00000000-0000-4000-8000-000000000003',
				CHANNEL,
				'444444444444444444',
				null,
			);
			seed.close();
			const w = world();
			// the application's own webhook already exists in the channel: it is adopted, none is created
			w.behaviour.webhooks = [
				{ id: 'wh-other', token: 't-o', application_id: '999999999999999999' },
				{
					id: 'wh-ours',
					token: 'tok-ours',
					application_id: ENV.PLANE_DISCORD_DISCORD_APPLICATION_ID,
				},
			];
			const { service, url } = start(w, { ...ENV, PLANE_DISCORD_DB: db });
			await post(
				url(''),
				signed('plane-app-comment-mentions', () => {}),
			);
			await service.idle();
			const hook = w.discord.filter((c) => c.path.startsWith('/webhooks/wh-ours/'));
			expect(hook.map((c) => c.path)).toEqual(['/webhooks/wh-ours/tok-ours']);
			expect(hook[0]?.authorization).toBeNull();
			expect(w.discord.some((c) => c.method === 'POST' && c.path.endsWith('/webhooks'))).toBe(
				false,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('правка через REST API: одна человеческая доставка state → «Задача закрыта» один раз', async () => {
		const { w, service, url } = start();
		const res = await post(url(''), signed('plane-app-workitem-state-done', humanState));
		expect(res.status).toBe(200);
		await service.idle();
		const sent = messages(w);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.body?.content).toContain('Задача закрыта');
	});

	test('правка через UI: машинный state_id и человеческий state → «Задача закрыта» один раз', async () => {
		const { w, service, url } = start();
		await post(
			url(''),
			signed('plane-app-workitem-state-done', () => {}),
		);
		await post(url(''), signed('plane-app-workitem-state-done', humanState));
		await service.idle();
		const sent = messages(w);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.body?.content).toContain('Задача закрыта');
	});

	test('правка через REST API: assignees добавлен → один DM назначенному', async () => {
		const { w, service, url } = start();
		const res = await post(
			url(''),
			signed('plane-app-workitem-assigned', (b) => {
				b.data.assignees = [{ id: ASSIGNEE }];
				b.activity.field = 'assignees';
				b.activity.old_value = '';
				b.activity.new_value = 'User5';
				b.activity.old_identifier = null;
				b.activity.new_identifier = ASSIGNEE;
			}),
		);
		expect(res.status).toBe(200);
		await service.idle();
		const dms = w.discord.filter((c) => c.method === 'POST' && c.path === '/channels/dm1/messages');
		expect(dms).toHaveLength(1);
		expect(dms[0]?.body?.content).toContain('Тебя назначили');
		expect(messages(w)).toHaveLength(0);
		expect(w.discord.find((c) => c.path === '/users/@me/channels')?.body).toEqual({
			recipient_id: DM_USER,
		});
	});

	// Letters in the id on purpose: toUpperCase() leaves a digits-only UUID as it is.
	const lower = '0000000e-0000-4000-8000-00000000000f';
	const configured = (edit: (tenant: any) => void, w = world()) => {
		const file = JSON.parse(TENANTS);
		edit(file.tenants[0]);
		w.options.readFile = () => JSON.stringify(file);
		return start(w);
	};
	// The stock fake lists PROJECT only: an event of a project it does not list reaches no channel at all.
	const listingLower = () => {
		const w = world();
		const stock = w.options.fetch;
		w.options.fetch = async (url, init) =>
			new URL(url).pathname.endsWith('/projects/')
				? json({
						results: [{ id: lower, identifier: 'LAB', name: 'Lab' }],
						next_page_results: false,
					})
				: stock(url, init);
		return w;
	};

	test('workspaceId конфига заглавными: доставка со строчным id принимается', async () => {
		const { w, service, url } = configured((t) => {
			expect(t.workspaceId).toBe(WORKSPACE);
			t.workspaceId = lower.toUpperCase();
		});
		const res = await post(
			url(''),
			signed('plane-app-workitem-created', (b) => {
				b.workspace_id = lower;
			}),
		);
		expect(res.status).toBe(200);
		await service.idle();
		expect(w.entries().filter((e) => e.event === 'plane.rejected')).toEqual([]);
		expect(messages(w)).toHaveLength(1);
	});

	test('hiddenProjects заглавными: событие скрытого проекта в Discord не уходит', async () => {
		const { w, service, url } = configured((t) => {
			t.channels[0].projectId = lower;
			t.hiddenProjects = [lower.toUpperCase()];
		}, listingLower());
		const res = await post(
			url(''),
			signed('plane-app-workitem-created', (b) => {
				b.data.project = lower;
			}),
		);
		expect(res.status).toBe(200);
		await service.idle();
		expect(w.entries().some((e) => e.event === 'plane.accepted')).toBe(true);
		expect(w.discord.filter((c) => c.method === 'POST')).toEqual([]);
	});

	test('channels.projectId заглавными: событие проекта приходит в канал', async () => {
		const { w, service, url } = configured(
			(t) => (t.channels[0].projectId = lower.toUpperCase()),
			listingLower(),
		);
		const res = await post(
			url(''),
			signed('plane-app-workitem-created', (b) => {
				b.data.project = lower;
			}),
		);
		expect(res.status).toBe(200);
		await service.idle();
		expect(messages(w)).toHaveLength(1);
	});

	test('users.plane заглавными: назначенный получает личное сообщение', async () => {
		const { w, service, url } = configured((t) => (t.users[0].plane = lower.toUpperCase()));
		const res = await post(
			url(''),
			signed('plane-app-workitem-assigned', (b) => {
				b.data.assignees = [{ id: lower }];
				b.activity.field = 'assignees';
				b.activity.old_value = '';
				b.activity.new_value = 'User5';
				b.activity.old_identifier = null;
				b.activity.new_identifier = lower;
			}),
		);
		expect(res.status).toBe(200);
		await service.idle();
		const dms = w.discord.filter((c) => c.method === 'POST' && c.path === '/channels/dm1/messages');
		expect(dms).toHaveLength(1);
	});

	test('тип канала запоминается: два события — один GET /channels', async () => {
		const { w, service, url } = start();
		await post(url(''), delivery('00000000-0000-4000-8000-0000000000a1'));
		await post(url(''), delivery('00000000-0000-4000-8000-0000000000a2'));
		await service.idle();
		expect(messages(w)).toHaveLength(2);
		expect(
			w.discord.filter((c) => c.method === 'GET' && c.path === `/channels/${CHANNEL}`),
		).toHaveLength(1);
	});

	test('сбой запроса типа канала не запоминается: следующее событие спрашивает заново', async () => {
		const { w, service, url } = start();
		w.behaviour.channelStatus = 404;
		await post(url(''), delivery('00000000-0000-4000-8000-0000000000a1'));
		await service.idle();
		expect(messages(w)).toHaveLength(0);
		expect(w.entries().some((e) => e.event === 'job.dropped' && e.level === 'error')).toBe(true);
		w.behaviour.channelStatus = 200;
		await post(url(''), delivery('00000000-0000-4000-8000-0000000000a2'));
		await service.idle();
		expect(messages(w)).toHaveLength(1);
	});

	test('/plane/setup редиректит на Plane, /discord/interactions подключён (без подписи — 401, не 404)', async () => {
		const { url } = start();
		const setup = await fetch(url('/plane/setup?tenant=acme'), { redirect: 'manual' });
		expect(setup.status).toBe(302);
		expect(setup.headers.get('location')).toStartWith(
			'https://plane.example.com/auth/o/authorize-app/?',
		);
		const ix = await fetch(url('/discord/interactions'), { method: 'POST', body: '{}' });
		expect(ix.status).toBe(401);
	});

	test('Plane недоступен на старте: сервис отвечает, прогрев пишет warm.failed (warn)', async () => {
		const w = world();
		w.behaviour.planeDown = true;
		const { url } = start(w);
		expect((await fetch(url('/healthz'))).status).toBe(200);
		await w.until(() => w.entries().some((e) => e.event === 'warm.failed'));
		expect(w.entries().find((e) => e.event === 'warm.failed')).toMatchObject({
			level: 'warn',
			tenant: 'acme',
			error: 'PlaneAuthError',
		});
	});

	test('прогрев: токен выдан, а API не отвечает — строка warm.failed называет статус 0 и причину', async () => {
		const w = world();
		const reached = w.options.fetch;
		w.options.fetch = async (url, init) => {
			if (new URL(url).pathname === '/auth/o/token/') return reached(url, init);
			throw Object.assign(new TypeError('connect refused'), { code: 'ECONNREFUSED' });
		};
		start(w);
		await w.until(() => w.entries().some((e) => e.event === 'warm.failed'));
		expect(w.entries().find((e) => e.event === 'warm.failed')).toMatchObject({
			level: 'warn',
			tenant: 'acme',
			error: 'PlaneApiError',
			status: 0,
			reason: 'ECONNREFUSED',
			// the place in the code, as `failure` gives it
			at: expect.stringMatching(/\.ts:\d+$/),
		});
	});

	test('прогрев идёт у каждого тенанта: сбой первого пишет warm.failed, второй — warm.ok', async () => {
		const file = JSON.parse(TENANTS);
		const acme = file.tenants[0];
		file.tenants.unshift({
			...acme,
			id: 'globex',
			guildId: '111111111111111112',
			workspace: 'broken-ws',
			workspaceId: '00000000-0000-4000-8000-0000000000b2',
		});
		const w = world();
		w.options.readFile = () => JSON.stringify(file);
		const reached = w.options.fetch;
		w.options.fetch = async (url, init) => {
			if (new URL(url).pathname.startsWith('/api/v1/workspaces/broken-ws/'))
				throw new TypeError('network down');
			return reached(url, init);
		};
		start(w, {
			...ENV,
			PLANE_DISCORD_GLOBEX_PLANE_SECRET: 'globex-client-secret',
			PLANE_DISCORD_GLOBEX_WEBHOOK_SECRET: 'globex-webhook-secret',
		});
		const warmed = () => w.entries().filter((e) => String(e.event).startsWith('warm.'));
		await w.until(() => warmed().length === 2);
		expect(warmed().filter((e) => e.event === 'warm.failed')).toMatchObject([
			{ level: 'warn', tenant: 'globex' },
		]);
		expect(warmed().filter((e) => e.event === 'warm.ok')).toMatchObject([{ tenant: 'acme' }]);
	});

	test('логгер, который бросает, не роняет ни запуск, ни ответ', async () => {
		const w = world();
		w.options.write = () => {
			throw new Error('EPIPE');
		};
		const { service, url } = start(w);
		expect((await fetch(url('/healthz'))).status).toBe(200);
		const res = await post(url(''), delivery('00000000-0000-4000-8000-0000000000a1'));
		expect(res.status).toBe(200);
		await service.idle();
		expect(messages(w)).toHaveLength(1);
	});
});

describe('startService: учётные данные и журнал', () => {
	test('Discord: бот-токен в заголовке, id приложения в пути webhook; warm.ok с тенантом; строка listening называет тенантов', async () => {
		const { w, service, url } = start();
		await w.until(() => w.entries().some((e) => e.event === 'warm.ok'));
		expect(w.entries().find((e) => e.event === 'warm.ok')).toMatchObject({ tenant: 'acme' });
		expect(w.entries().find((e) => e.event === 'listening')).toMatchObject({
			port: service.port,
			tenants: [{ id: 'acme' }],
		});
		const opened = await ask(url(''), command(CHANNEL, '800000000000000010'));
		await ask(
			url(''),
			submitPayload({
				id: '800000000000000011',
				guildId: GUILD,
				customId: opened.body.data.custom_id as string,
				texts: { title: 'Починить вход' },
			}),
		);
		await w.until(() => w.entries().some((e) => e.event === 'ix.done'));
		const sent = messages(w)[0]!;
		expect(sent.authorization).toBe('Bot bot-token-value');
		const hook = w.discord.find((c) => c.method === 'DELETE')!;
		expect(hook.path).toBe(
			'/webhooks/123456789012345678/tok-800000000000000011/messages/@original',
		);
		expect(hook.authorization).toBeNull();
	});

	test('событие по проекту без канала → notify.skip в журнале сервиса', async () => {
		const { w, service, url } = start();
		const body = structuredClone(fixture('plane-app-workitem-created').body) as {
			data: { project: string };
		};
		body.data.project = '00000000-0000-4000-8000-0000000000ff';
		const raw = JSON.stringify(body);
		const req = Object.assign(
			new Request('http://x/plane/webhook', {
				method: 'POST',
				body: raw,
				headers: { 'x-plane-event': 'issue', 'x-plane-signature': sign(raw) },
			}),
			{ raw },
		);
		await post(url(''), req);
		await service.idle();
		expect(w.entries().find((e) => e.event === 'notify.skip')).toMatchObject({
			tenant: 'acme',
			reason: 'no_effect',
		});
		expect(messages(w)).toHaveLength(0);
	});
});

describe('startService: таймеры', () => {
	test('периоды: прогрев 10 мин, сторож 15 мин, чистка раз в сутки', () => {
		const { w } = start();
		expect(w.ticks.map((t) => t.ms)).toEqual([10 * 60_000, 15 * 60_000, 24 * 60 * 60_000]);
	});

	test('тик сторожа: тишина дольше silenceHours → сообщение в служебный канал', async () => {
		const { w, service } = start();
		const watchdog = w.ticks[1]!;
		watchdog.tick();
		await service.idle();
		expect(messages(w, SERVICE)).toHaveLength(0);
		w.advance(73 * 3_600_000);
		watchdog.tick();
		await w.until(() => messages(w, SERVICE).length > 0);
		expect(messages(w, SERVICE)[0]?.body?.content).toContain('Plane молчит 73 ч (example-ws)');
		await w.until(() => w.entries().some((e) => e.event === 'plane.silent'));
		expect(w.entries().find((e) => e.event === 'plane.silent')).toMatchObject({
			level: 'error',
			tenant: 'acme',
			hours: 73,
		});
	});

	test('тик чистки: ключ дедупликации старше 30 суток забыт, моложе — нет', async () => {
		const { w, service, url } = start();
		const prune = w.ticks[2]!;
		const req = () => delivery('00000000-0000-4000-8000-0000000000a1');
		await post(url(''), req());
		await service.idle();
		w.advance(29 * 24 * 3_600_000);
		prune.tick();
		await post(url(''), req());
		expect(w.entries().filter((e) => e.event === 'plane.duplicate')).toHaveLength(1);
		w.advance(2 * 24 * 3_600_000);
		prune.tick();
		await post(url(''), req());
		await service.idle();
		expect(w.entries().filter((e) => e.event === 'plane.accepted')).toHaveLength(2);
	});

	test('тик прогрева перечитывает проекты', async () => {
		const { w } = start();
		const warmed = () => w.entries().filter((e) => e.event === 'warm.ok').length;
		await w.until(() => warmed() === 1);
		const before = w.planeHits.filter((p) => p.endsWith('/projects/')).length;
		w.advance(10 * 60_000);
		w.ticks[0]!.tick();
		await w.until(() => warmed() === 2);
		expect(w.planeHits.filter((p) => p.endsWith('/projects/')).length).toBe(before + 1);
	});
});

const UNMAPPED = '999999999999999999';
const command = (channelId: string, id: string) =>
	commandPayload({
		id,
		guildId: GUILD,
		channel: { id: channelId, type: 0 },
		name: catalog('ru').createCommand,
		message: {
			id: '444444444444444441',
			content: 'Починить вход',
			author: { id: '555555555555555551', username: 'mira' },
			attachments: [],
			mentions: [],
		},
	});

describe('startService: Discord interactions', () => {
	test('команда в чужом для карты канале при тёплом кэше → модалка с проектами из Plane', async () => {
		const { w, url } = start();
		await w.until(() => w.entries().some((e) => e.event === 'warm.ok'));
		const res = await ask(url(''), command(UNMAPPED, '800000000000000001'));
		expect(res.status).toBe(200);
		expect(res.body.type).toBe(9);
		expect(JSON.stringify(res.body)).toContain('LAB');
	});

	test('кэш проектов холодный (Plane недоступен) → «повтори через минуту», а не падение', async () => {
		const w = world();
		w.behaviour.planeDown = true;
		const { url } = start(w);
		const res = await ask(url(''), command(UNMAPPED, '800000000000000002'));
		expect(res.body).toMatchObject({
			type: 4,
			data: { content: 'Plane недоступен, повтори через минуту.' },
		});
	});

	test('a guild not in the config gets notConfigured of the default locale', async () => {
		const { url } = start();
		const payload = { ...command(CHANNEL, '800000000000000003'), guild_id: '111111111111111199' };
		const res = await ask(url(''), payload);
		expect(res.body.data.content).toBe(catalog(DEFAULT_LOCALE).notConfigured);
	});

	test('отправка формы: сразу type 5, задача создаётся после ответа, в канал уходит reply', async () => {
		const { w, service, url } = start();
		const opened = await ask(url(''), command(CHANNEL, '800000000000000004'));
		expect(opened.body.type).toBe(9);
		const customId = opened.body.data.custom_id as string;
		const sent = await ask(
			url(''),
			submitPayload({
				id: '800000000000000005',
				guildId: GUILD,
				customId,
				texts: { title: 'Починить вход', description: 'текст' },
			}),
		);
		expect(sent.body).toEqual({ type: 5, data: { flags: 64 } });
		await w.until(() => w.entries().some((e) => e.event === 'ix.done'));
		await service.idle();
		const created = w.planeRequests.filter(
			(r) => r.method === 'POST' && r.path.endsWith('/work-items/'),
		);
		expect(created).toHaveLength(1);
		expect(JSON.parse(created[0]!.body)).toMatchObject({
			name: 'Починить вход',
			external_source: 'discord',
			external_id: '444444444444444441',
		});
		expect(messages(w)[0]?.body?.content).toContain('`LAB-7`');
	});

	test('a created work item is linked on PLANE_WEB_URL while every Plane request goes to PLANE_URL', async () => {
		const { w, service, url } = start(world(), {
			...ENV,
			PLANE_DISCORD_PLANE_URL: 'https://api.example.com',
			PLANE_DISCORD_PLANE_WEB_URL: 'https://app.example.com',
		});
		const opened = await ask(url(''), command(CHANNEL, '800000000000000014'));
		expect(opened.body.type).toBe(9);
		await ask(
			url(''),
			submitPayload({
				id: '800000000000000015',
				guildId: GUILD,
				customId: opened.body.data.custom_id as string,
				texts: { title: 'Fix login', description: 'text' },
			}),
		);
		await w.until(() => w.entries().some((e) => e.event === 'ix.done'));
		await service.idle();
		const content = String(messages(w)[0]?.body?.content);
		expect(content).toContain('(<https://app.example.com/example-ws/browse/');
		expect(content).not.toContain('api.example.com');
		expect(w.planeHosts.length).toBeGreaterThan(0);
		expect(new Set(w.planeHosts)).toEqual(new Set(['api.example.com']));
	});
});

describe('startService: Plane и лимиты', () => {
	test('запросы к Plane идут в нужный воркспейс с учётными данными тенанта', async () => {
		const { w } = start();
		await w.until(() =>
			w.planeRequests.some((r) => r.path.startsWith('/api/v1/workspaces/example-ws/projects/')),
		);
		const token = w.planeRequests.find((r) => r.path === '/auth/o/token/')!;
		expect(token.headers.get('authorization')).toBe(
			`Basic ${Buffer.from('example-client-id:client-secret-value').toString('base64')}`,
		);
		expect(new URLSearchParams(token.body).get('app_installation_id')).toBe('inst-1');
		await w.until(() =>
			w.planeRequests.some((r) => r.path.startsWith('/auth/o/app-installation/')),
		);
		expect(
			w.planeRequests.find((r) => r.path.startsWith('/auth/o/app-installation/'))?.path,
		).toContain('id=inst-1');
	});

	test('тело до 8 MiB доходит до обработчика (200 и plane.rejected), больше — отказ Bun', async () => {
		const { w, url } = start();
		const post5 = await fetch(url('/plane/webhook'), {
			method: 'POST',
			body: new Uint8Array(5 * 1024 * 1024),
		});
		expect(post5.status).toBe(200);
		expect(w.entries().find((e) => e.event === 'plane.rejected')).toMatchObject({
			level: 'error',
			reason: 'too_large',
		});
		const post9 = await fetch(url('/plane/webhook'), {
			method: 'POST',
			body: new Uint8Array(9 * 1024 * 1024),
		});
		expect(post9.status).toBe(413);
	});
});

describe('startService: остановка', () => {
	test('stop: порт закрыт, таймеры сняты, текущая отправка дожидается', async () => {
		const w = world();
		let cancelled = 0;
		w.options.every = (tick, ms) => {
			w.ticks.push({ tick, ms });
			return () => void cancelled++;
		};
		const gate = Promise.withResolvers<void>();
		w.behaviour.gate = gate.promise;
		const { service, url } = start(w);
		running.pop();
		await post(url(''), delivery('00000000-0000-4000-8000-0000000000a1'));
		await w.reachedGate;
		let stopped = false;
		const stopping = service.stop().then(() => (stopped = true));
		expect(cancelled).toBe(3);
		for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
		expect(stopped).toBe(false);
		await new Promise<void>((resolve, reject) => {
			const socket = connect(service.port, '127.0.0.1');
			socket.on('connect', () => {
				socket.destroy();
				reject(new Error('the port still accepts connections'));
			});
			socket.on('error', () => resolve());
		});
		gate.resolve();
		await stopping;
		expect(messages(w)).toHaveLength(1);
		expect(w.entries().find((e) => e.event === 'stopped')).toMatchObject({ drained: true });
		// A closed store throws on use: the prune tick, called after the stop, logs prune.failed.
		w.ticks[2]!.tick();
		await w.until(() => w.entries().some((e) => e.event === 'prune.failed'));
	});

	test('остановка ждёт работу после ответа: задача из формы создана', async () => {
		const w = world();
		const planeAndDiscord = w.options.fetch;
		// A slow Plane: the form is answered long before the work item is made.
		w.options.fetch = async (url, init) => {
			if (init.method === 'POST' && new URL(url).pathname.endsWith('/work-items/'))
				await Bun.sleep(50);
			return planeAndDiscord(url, init);
		};
		const { service, url } = start(w);
		const opened = await ask(url(''), command(CHANNEL, '800000000000000024'));
		const sent = await ask(
			url(''),
			submitPayload({
				id: '800000000000000025',
				guildId: GUILD,
				customId: opened.body.data.custom_id as string,
				texts: { title: 'Fix login', description: 'text' },
			}),
		);
		const over = () => w.entries().some((e) => e.event === 'ix.done' || e.event === 'ix.failed');
		try {
			expect(sent.body.type).toBe(5);
			await service.stop();
			expect(
				w.planeRequests.filter((r) => r.method === 'POST' && r.path.endsWith('/work-items/')),
			).toHaveLength(1);
			expect(w.entries().filter((e) => e.event === 'ix.done')).toHaveLength(1);
			expect(
				w.entries().filter((e) => /^ix\.(failed|reply_failed)$/.test(String(e.event))),
			).toEqual([]);
		} finally {
			// If the stop ever returns early, the work ends here, not under the next test.
			await w.until(over);
		}
	});
});

describe('startService: тики', () => {
	test('чистка идёт уже на старте', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'plane-discord-'));
		try {
			const db = join(dir, 'state.sqlite');
			const w = world();
			const seed = new Store(db);
			expect(seed.deliveries.claim('stale', w.options.now() - 31 * 24 * 3_600_000)).toBe(true);
			seed.close();
			start(w, { ...ENV, PLANE_DISCORD_DB: db });
			const after = new Store(db);
			// free again: the start has pruned it
			expect(after.deliveries.claim('stale', w.options.now())).toBe(true);
			after.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('тики, упавшие целиком, — строки watchdog.failed и prune.failed без текста ошибки', async () => {
		let broken = false;
		const w = world();
		const clock = w.options.now;
		w.options.now = () => {
			if (broken) throw new TypeError('secret-from-a-request');
			return clock();
		};
		start(w);
		await w.until(() => w.entries().some((e) => e.event === 'warm.ok'));
		w.lines.length = 0;
		broken = true;
		for (const { tick } of [w.ticks[1]!, w.ticks[2]!]) {
			tick();
			await new Promise((resolve) => setImmediate(resolve));
		}
		broken = false;
		expect(w.entries()).toEqual(
			['watchdog.failed', 'prune.failed'].map((event) => ({
				ts: expect.any(String),
				event,
				level: 'error',
				error: 'TypeError',
				at: expect.stringMatching(/^test\/index\.test\.ts:\d+$/),
			})),
		);
	});
});

describe('startService: значения по умолчанию', () => {
	test('без подмен: конфиг из файла PLANE_DISCORD_CONFIG, часы и Gateway настоящие, порт из PORT', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'plane-discord-'));
		const gatewayStart = spyOn(Gateway.prototype, 'start').mockImplementation(() => {});
		const served = spyOn(Bun, 'serve').mockImplementation(
			(options) =>
				({
					port: (options as { port: number }).port,
					stop: async () => {},
				}) as unknown as ReturnType<typeof Bun.serve>,
		);
		try {
			const file = join(dir, 'tenants.json');
			writeFileSync(file, TENANTS);
			const w = world();
			const service = startService(
				{ ...ENV, PORT: '9123', PLANE_DISCORD_CONFIG: file },
				{
					...w.options,
					readFile: undefined,
					now: undefined,
					gateway: undefined,
					listenPort: undefined,
				},
			);
			expect(service.port).toBe(9123);
			expect(served.mock.calls[0]?.[0]).toMatchObject({ port: 9123, idleTimeout: 10 });
			expect(gatewayStart).toHaveBeenCalledTimes(1);
			await service.stop();
		} finally {
			served.mockRestore();
			gatewayStart.mockRestore();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
