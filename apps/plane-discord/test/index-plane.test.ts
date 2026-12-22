// The composition root with a Plane that does not answer: what the user reads and what `ix.failed` says.
import { afterEach, describe, expect, test } from 'bun:test';

import { PlaneApiError } from '@alxwlw/plane-app/http';

import { describe as describeError } from '../src/discord/ix-common.ts';
import { messages as catalog } from '../src/i18n.ts';
import { PlaneAuthError } from '../src/plane/auth.ts';
import { chatInputPayload } from './discord-harness.ts';
import { ask, GUILD, json, running, start, world } from './index-world.ts';

afterEach(async () => {
	for (const service of running.splice(0)) await service.stop();
});

describe('startService: Plane не отвечает', () => {
	/** `/plane LAB-7` on a service whose Plane is down: what the user reads and the `ix.failed` line. */
	async function card(w: ReturnType<typeof world>, base: string) {
		await ask(
			base,
			chatInputPayload({
				id: '800000000000000020',
				guildId: GUILD,
				name: 'plane',
				options: [{ name: 'key', type: 3, value: 'LAB-7' }],
			}),
		);
		const followup = () =>
			w.discord.find((c) => c.method === 'POST' && c.path.startsWith('/webhooks/'));
		await w.until(
			() => followup() !== undefined && w.entries().some((e) => e.event === 'ix.failed'),
		);
		return {
			reply: followup()?.body?.content,
			line: w.entries().find((e) => e.event === 'ix.failed'),
		};
	}

	test('Plane недоступен → «Plane не отвечает»: и когда токен уже есть, и когда его не выдали', async () => {
		const warm = start();
		await warm.w.until(() => warm.w.entries().some((e) => e.event === 'warm.ok'));
		warm.w.behaviour.planeDown = true;
		const withToken = await card(warm.w, warm.url(''));
		expect(withToken.reply).toBe('Не получилось: Plane не отвечает.');
		expect(withToken.line).toMatchObject({ error: 'PlaneApiError', status: 0 });

		const down = world();
		down.behaviour.planeDown = true;
		const cold = start(down);
		const withoutToken = await card(down, cold.url(''));
		expect(withoutToken.reply).toBe('Не получилось: Plane не отвечает.');
		expect(withoutToken.line).toMatchObject({ error: 'PlaneAuthError' });
		expect(withoutToken.line).not.toHaveProperty('status');
		expect(withoutToken.line).not.toHaveProperty('reason');
	});

	test('строка ix.failed называет причину запроса без ответа: код сети или имя таймаута, без текста ошибки', async () => {
		const failures = [
			[
				Object.assign(new TypeError('connect to https://secret.example'), { code: 'ECONNREFUSED' }),
				'ECONNREFUSED',
			],
			[new DOMException('https://secret.example did not answer', 'TimeoutError'), 'TimeoutError'],
		] as const;
		for (const [thrown, reason] of failures) {
			const w = world();
			const reached = w.options.fetch;
			let cut = false;
			w.options.fetch = async (url, init) => {
				if (cut && new URL(url).pathname.startsWith('/api/v1/')) throw thrown;
				return reached(url, init);
			};
			const { url } = start(w);
			// The token is issued by the warm-up; only the API stops answering.
			await w.until(() => w.entries().some((e) => e.event === 'warm.ok'));
			cut = true;
			const { line } = await card(w, url(''));
			expect(line).toMatchObject({ error: 'PlaneApiError', status: 0, reason });
			expect(w.lines.join('\n')).not.toContain('secret.example');
		}
	});

	test('отказ в токене: в строке ix.failed нет ни status, ни reason', async () => {
		const w = world();
		const reached = w.options.fetch;
		w.options.fetch = async (url, init) =>
			new URL(url).pathname === '/auth/o/token/' ? json({}, 401) : reached(url, init);
		const { url } = start(w);
		const { line } = await card(w, url(''));
		expect(line).toMatchObject({ error: 'PlaneAuthError' });
		expect(line).not.toHaveProperty('status');
		expect(line).not.toHaveProperty('reason');
	});

	test('текст ошибки Plane на обоих языках: статус 0 — «не отвечает», ответ и отказ в токене — прежние', () => {
		const said = (error: unknown) =>
			[catalog('en'), catalog('ru')].map((m) => describeError(m, error));
		const silent = ['Plane is not responding', 'Plane не отвечает'];
		expect(said(new PlaneApiError(0, 'GET', '/projects/'))).toEqual(silent);
		expect(said(new PlaneAuthError(0))).toEqual(silent);
		expect(said(new PlaneApiError(503, 'GET', '/projects/'))).toEqual([
			'Plane answered 503',
			'Plane ответил 503',
		]);
		const internal = ['internal error', 'внутренняя ошибка'];
		expect(said(new PlaneAuthError(401))).toEqual(internal);
		// 200 with a body that carries no token.
		expect(said(new PlaneAuthError(200))).toEqual(internal);
	});
});
