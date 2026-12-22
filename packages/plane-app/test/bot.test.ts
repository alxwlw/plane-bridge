import { describe, expect, spyOn, test } from 'bun:test';

import { installationBot } from '../src/index.ts';
import { PlaneApiError, planeHttp } from '../src/http.ts';

type Reply = { status?: number; body: unknown };

function setup(replies: Reply[], installationId = 'inst-1') {
	const urls: string[] = [];
	const http = planeHttp({
		planeUrl: 'https://plane.example.com',
		workspace: 'example-ws',
		auth: { headers: () => Promise.resolve({}), invalidate: () => {} },
		limiter: { acquire: () => Promise.resolve() },
		fetch: (url) => {
			urls.push(String(url));
			const reply = replies.shift();
			if (reply === undefined) throw new Error('no reply left');
			return Promise.resolve(
				new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 }),
			);
		},
	});
	return { urls, bot: installationBot(http, installationId) };
}

describe('installationBot', () => {
	test('one installation as an object', async () => {
		const s = setup([{ body: { app_bot: 'bot-1' } }]);
		expect(await s.bot()).toBe('bot-1');
		expect(s.urls).toEqual(['https://plane.example.com/auth/o/app-installation/?id=inst-1']);
	});

	test('an array: the row of this installation, not the first', async () => {
		const s = setup([
			{
				body: [
					{ id: 'other', app_bot: 'bot-9' },
					{ id: 'inst-1', app_bot: 'bot-1' },
				],
			},
		]);
		expect(await s.bot()).toBe('bot-1');
	});

	test('an array without this installation throws', async () => {
		const s = setup([{ body: [{ id: 'other', app_bot: 'bot-9' }] }]);
		await expect(s.bot()).rejects.toThrow(
			new Error('Plane app-installation: no row for this installation'),
		);
	});

	test('the second call and a parallel call send no request', async () => {
		const s = setup([{ body: { app_bot: 'bot-1' } }]);
		expect(await Promise.all([s.bot(), s.bot()])).toEqual(['bot-1', 'bot-1']);
		expect(await s.bot()).toBe('bot-1');
		expect(s.urls).toHaveLength(1);
	});

	test('the id is remembered with no expiry', async () => {
		let at = 0;
		// ttl takes Date.now when it is created: the spy has to be in place before installationBot.
		const now = spyOn(Date, 'now').mockImplementation(() => at);
		try {
			const s = setup([{ body: { app_bot: 'bot-1' } }]);
			expect(await s.bot()).toBe('bot-1');
			at = 86_400_000;
			expect(await s.bot()).toBe('bot-1');
			expect(s.urls).toHaveLength(1);
		} finally {
			now.mockRestore();
		}
	});

	test('a failure is not remembered', async () => {
		const s = setup([{ status: 500, body: {} }, { body: { app_bot: 'bot-1' } }]);
		await expect(s.bot()).rejects.toThrow('→ 500');
		expect(await s.bot()).toBe('bot-1');
		expect(s.urls).toHaveLength(2);
	});

	test('the id goes to the query encoded and never to the error text', async () => {
		const id = 'in/st 1&x=2';
		const s = setup([{ status: 500, body: {} }], id);
		const err = await s.bot().then(
			() => null,
			(e: unknown) => e,
		);
		expect(err).toBeInstanceOf(PlaneApiError);
		expect((err as PlaneApiError).message).toBe('Plane GET /auth/o/app-installation/ → 500');
		const url = new URL(s.urls[0] ?? '');
		expect(url.pathname).toBe('/auth/o/app-installation/');
		expect([...url.searchParams]).toEqual([['id', id]]);
	});
});
