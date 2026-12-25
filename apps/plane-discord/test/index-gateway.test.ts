import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SerialQueue } from '@alxwlw/plane-kit/queue';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { Store } from '../src/store.ts';
import {
	CHANNEL,
	delivery,
	ENV,
	GUILD,
	json,
	post,
	PROJECT,
	running,
	signed,
	start,
	world,
} from './index-world.ts';

afterEach(async () => {
	for (const service of running.splice(0)) await service.stop();
});

describe('startService: Gateway', () => {
	test('startService поднимает и останавливает Gateway через внедрённую фабрику', async () => {
		const { w, service } = start();
		expect(w.gateways).toHaveLength(1);
		const g = w.gateways[0]!;
		expect(g.opts.token).toBe('bot-token-value');
		expect(g.opts.intents).toBe(1 | 512 | 32768);
		expect(g.started).toBe(1);
		expect(g.stopped).toBe(0);
		await service.stop();
		expect(g.stopped).toBe(1);
	});

	test('сообщение из Gateway привязанного треда → комментарий в Plane через очередь', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'idx-'));
		try {
			const db = join(dir, 'state.sqlite');
			const seed = new Store(db);
			seed.threadLinks({ applicationId: '123456789012345678', log: () => {} }).bind({
				tenant: 'acme',
				workItemId: 'w1',
				channelId: CHANNEL,
				threadId: '777777777777777771',
				projectId: PROJECT,
			});
			seed.close();
			const { w, service } = start(world(), { ...ENV, PLANE_DISCORD_DB: db });
			w.gateways[0]!.opts.onMessage({
				id: '888888888888888881',
				channelId: '777777777777777771',
				guildId: GUILD,
				type: 0,
				content: 'из треда',
				author: { id: '555555555555555551', name: 'Мира', bot: false },
				webhookId: null,
				applicationId: null,
				attachments: [],
				mentions: [],
			});
			// The bot's own message in the same thread is not echoed back.
			w.gateways[0]!.opts.onMessage({
				id: '888888888888888882',
				channelId: '777777777777777771',
				guildId: GUILD,
				type: 0,
				content: 'эхо',
				author: { id: '123456789012345678', name: 'Plane', bot: true },
				webhookId: null,
				applicationId: '123456789012345678',
				attachments: [],
				mentions: [],
			});
			await service.idle();
			const posts = w.planeRequests.filter(
				(r) => r.method === 'POST' && r.path.endsWith('/comments/'),
			);
			expect(posts).toHaveLength(1);
			expect(JSON.parse(posts[0]!.body)).toMatchObject({
				external_source: 'discord',
				external_id: 'w1:888888888888888881',
			});
			expect(w.entries().some((e) => e.event === 'sync.done')).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('комментарий в удалённый тред: собранный сервис пишет notify.thread_gone, задание не падает', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'idx-'));
		try {
			const db = join(dir, 'state.sqlite');
			const seed = new Store(db);
			seed.threadLinks({ applicationId: '123456789012345678', log: () => {} }).bind({
				tenant: 'acme',
				workItemId: 'w1',
				channelId: CHANNEL,
				threadId: '777777777777777771',
				projectId: PROJECT,
			});
			seed.close();
			const w = world();
			const reached = w.options.fetch;
			// The thread is gone: the webhook's post and the question about the thread get the same answer.
			w.options.fetch = async (url, init) =>
				url.includes('thread_id=777777777777777771') || url.endsWith('/channels/777777777777777771')
					? json({ code: 10003, message: 'Unknown Channel' }, 404)
					: reached(url, init);
			const { service, url } = start(w, { ...ENV, PLANE_DISCORD_DB: db });
			await post(
				url(''),
				signed('plane-app-comment-mentions', (b) => {
					b.data.issue = 'w1';
					b.data.comment_html = '<p>в пустоту</p>';
				}),
			);
			await service.idle();
			expect(w.entries().filter((e) => e.event === 'notify.thread_gone')).toMatchObject([
				{ tenant: 'acme', channel: CHANNEL, thread: '777777777777777771' },
			]);
			expect(w.entries().some((e) => e.event === 'job.dropped')).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('канал неподдерживаемого типа: собранный сервис пишет notify.bad_channel', async () => {
		const w = world();
		const reached = w.options.fetch;
		// a voice channel
		w.options.fetch = async (url, init) =>
			url.endsWith(`/channels/${CHANNEL}`)
				? json({ id: CHANNEL, type: 2, guild_id: GUILD, name: 'voice' })
				: reached(url, init);
		const { service, url } = start(w);
		await post(url(''), delivery('00000000-0000-4000-8000-0000000000a2'));
		await service.idle();
		expect(w.entries().filter((e) => e.event === 'notify.bad_channel')).toMatchObject([
			{ tenant: 'acme', channel: CHANNEL, type: 2 },
		]);
		expect(w.entries().some((e) => e.event === 'job.dropped')).toBe(false);
	});

	test('gateway.fatal не останавливает HTTP-сервис', async () => {
		const { w, url } = start();
		w.gateways[0]!.opts.log({ event: 'gateway.fatal', level: 'error', code: 4014 });
		const res = await fetch(url('/healthz'));
		expect(res.status).toBe(200);
		expect(await res.text()).toBe('ok');
	});

	test('эхо нашего webhook не попадает в очередь', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'idx-'));
		const push = spyOn(SerialQueue.prototype, 'push');
		try {
			const db = join(dir, 'state.sqlite');
			const seed = new Store(db);
			const links = seed.threadLinks({ applicationId: '123456789012345678', log: () => {} });
			links.bind({
				tenant: 'acme',
				workItemId: 'w1',
				channelId: CHANNEL,
				threadId: '777777777777777771',
				projectId: PROJECT,
			});
			links.rememberWebhook(CHANNEL, { id: '666666666666666661', token: 'tok' });
			seed.close();
			const { w, service } = start(world(), { ...ENV, PLANE_DISCORD_DB: db });
			const fromWebhook = (id: string, webhookId: string) =>
				w.gateways[0]!.opts.onMessage({
					id,
					channelId: '777777777777777771',
					guildId: GUILD,
					type: 0,
					content: 'из webhook',
					author: { id: '555555555555555551', name: 'Мира', bot: true },
					webhookId,
					applicationId: null,
					attachments: [],
					mentions: [],
				});
			fromWebhook('888888888888888884', '666666666666666661');
			// positive control: a message of somebody else's webhook is queued
			fromWebhook('888888888888888885', '666666666666666662');
			await service.idle();
			const labels = push.mock.calls.map(([label]) => String(label));
			expect(labels.filter((label) => label.startsWith('sync:'))).toEqual([
				'sync:888888888888888885',
			]);
		} finally {
			push.mockRestore();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('тред перепривязан, пока сообщение ждало в очереди → комментарий уходит новой задаче', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'idx-'));
		try {
			const db = join(dir, 'state.sqlite');
			const seed = new Store(db);
			const links = seed.threadLinks({ applicationId: '123456789012345678', log: () => {} });
			const bind = (workItemId: string, threadId: string) =>
				links.bind({
					tenant: 'acme',
					workItemId,
					channelId: CHANNEL,
					threadId,
					projectId: PROJECT,
				});
			bind('w1', '777777777777777771');
			const w = world();
			const gate = Promise.withResolvers<void>();
			w.behaviour.gate = gate.promise;
			const { service, url } = start(w, { ...ENV, PLANE_DISCORD_DB: db });
			// The channel message of a Plane event is held at Discord, and the serial queue behind it.
			await post(url(''), delivery('00000000-0000-4000-8000-0000000000a1'));
			await w.reachedGate;
			w.gateways[0]!.opts.onMessage({
				id: '888888888888888886',
				channelId: '777777777777777771',
				guildId: GUILD,
				type: 0,
				content: 'из треда',
				author: { id: '555555555555555551', name: 'Мира', bot: false },
				webhookId: null,
				applicationId: null,
				attachments: [],
				mentions: [],
			});
			// The item takes another thread, and the thread of the queued message goes to another item.
			bind('w1', '777777777777777772');
			bind('w2', '777777777777777771');
			seed.close();
			gate.resolve();
			await service.idle();
			const posts = w.planeRequests.filter(
				(r) => r.method === 'POST' && r.path.endsWith('/comments/'),
			);
			expect(posts.map((r) => JSON.parse(r.body).external_id)).toEqual(['w2:888888888888888886']);
			expect(posts[0]!.path).toEndWith('/work-items/w2/comments/');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('сообщение вне привязанного треда не попадает в очередь', async () => {
		const push = spyOn(SerialQueue.prototype, 'push');
		try {
			const { w, service } = start();
			w.gateways[0]!.opts.onMessage({
				id: '888888888888888883',
				channelId: '777777777777777772',
				guildId: GUILD,
				type: 0,
				content: 'болтовня',
				author: { id: '555555555555555551', name: 'Мира', bot: false },
				webhookId: null,
				applicationId: null,
				attachments: [],
				mentions: [],
			});
			await service.idle();
			expect(push.mock.calls.filter(([label]) => String(label).startsWith('sync:'))).toEqual([]);
		} finally {
			push.mockRestore();
		}
	});
});
