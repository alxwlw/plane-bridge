import { describe, expect, test } from 'bun:test';
import { CHANNEL, DISCORD_ERR, DiscordApiError } from '../src/discord/rest.ts';
import { FakeDiscord } from './fake-discord.ts';

describe('FakeDiscord', () => {
	test('пишет вызовы по порядку; callsOf отдаёт аргументы одного метода', async () => {
		const fake = new FakeDiscord();
		await fake.sendMessage('c1', { content: 'a' });
		await fake.openDm('u1');
		await fake.sendMessage('c2', { content: 'b' });
		expect(fake.calls.map((c) => c.method)).toEqual(['sendMessage', 'openDm', 'sendMessage']);
		expect(fake.callsOf('sendMessage')).toEqual([
			['c1', { content: 'a' }],
			['c2', { content: 'b' }],
		]);
	});

	test('ошибка по методу: openDm → 403 / 50007, остальные методы работают', async () => {
		const fake = new FakeDiscord();
		fake.failures.set(
			'openDm',
			new DiscordApiError(403, 'POST', '/users/@me/channels', DISCORD_ERR.CANNOT_DM),
		);
		const err = (await fake.openDm('u1').catch((e: unknown) => e)) as DiscordApiError;
		expect([err.status, err.code]).toEqual([403, 50007]);
		expect(fake.calls).toHaveLength(1);
		expect((await fake.sendMessage('c1', { content: 'x' })).id).toBeString();
		expect(await fake.openDm('u1').catch(() => 'failed')).toBe('failed');
	});

	test('каналы с типами: getChannel, listGuildChannels по серверу, createForumPost добавляет пост', async () => {
		const fake = new FakeDiscord();
		fake.channels.set('f1', {
			id: 'f1',
			type: CHANNEL.FORUM,
			parentId: null,
			guildId: 'g1',
			name: 'forum',
		});
		fake.channels.set('x1', {
			id: 'x1',
			type: CHANNEL.TEXT,
			parentId: null,
			guildId: 'g2',
			name: 'other',
		});
		expect((await fake.getChannel('f1')).type).toBe(CHANNEL.FORUM);
		const unknown = await fake.getChannel('nope').catch((e: unknown) => e);
		expect(unknown).toBeInstanceOf(DiscordApiError);
		expect(unknown).toMatchObject({ status: 404, code: 10003, route: '/channels/nope' });
		const post = await fake.createForumPost('f1', 'title', { content: 'c' });
		expect(post.messageId).toBe(post.threadId);
		const inGuild = await fake.listGuildChannels('g1');
		expect(inGuild.map((c) => c.id).sort()).toEqual(['f1', post.threadId].sort());
		expect((await fake.getChannel(post.threadId)).parentId).toBe('f1');
	});

	test('a lost response of createForumPost: the call is refused, the post is there; once', async () => {
		const fake = new FakeDiscord();
		const lost = new DiscordApiError(502, 'POST', '/channels/f1/threads');
		fake.lostResponse.set('createForumPost', lost);
		await expect(fake.createForumPost('f1', 'title', { content: 'c' })).rejects.toBe(lost);
		expect([...fake.channels.values()].map((c) => [c.parentId, c.name])).toEqual([['f1', 'title']]);
		await fake.createForumPost('f1', 'again', { content: 'c' });
		expect(fake.channels.size).toBe(2);
	});

	test('realIds: ids of threads and messages are snowflakes of now()', async () => {
		const fake = new FakeDiscord();
		const at = 1_800_000_000_000;
		fake.now = () => at;
		fake.realIds = true;
		const post = await fake.createForumPost('f1', 'title', { content: 'c' });
		const sent = await fake.sendMessage('c1', { content: 'c' });
		const opened = await fake.startThreadFromMessage('c1', sent.id, 'n');
		for (const id of [post.threadId, sent.id, opened]) {
			expect(id).toMatch(/^\d+$/);
			expect(Number((BigInt(id) >> 22n) + 1420070400000n)).toBe(at);
		}
		expect(new Set([post.threadId, sent.id, opened]).size).toBe(3);
	});
});
