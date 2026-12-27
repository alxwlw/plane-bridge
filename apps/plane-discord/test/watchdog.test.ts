import type { LogEntry } from '@alxwlw/plane-kit/log';
import { CYRILLIC } from '@alxwlw/plane-kit/testing';
import { describe, expect, test } from 'bun:test';

import type { Tenant } from '../src/config.ts';
import { DiscordApiError } from '../src/discord/rest.ts';
import { Store } from '../src/store.ts';
import { checkSilence } from '../src/watchdog.ts';
import { FakeDiscord } from './fake-discord.ts';

const HOUR = 3_600_000;
const SERVICE = '222222222222222222';
const tenantOf = (id: string, over: Partial<Tenant> = {}): Tenant => ({
	id,
	guildId: '111111111111111111',
	workspace: 'example-ws',
	locale: 'ru',
	workspaceId: '00000000-0000-4000-8000-000000000001',
	auth: { clientId: 'c', clientSecret: 's', appInstallationId: 'i' },
	webhookSecret: 'h',
	serviceChannelId: SERVICE,
	createIn: 'project',
	silenceHours: 72,
	hiddenProjects: [],
	projects: null,
	hiddenLabels: [],
	channels: [],
	users: [],
	...over,
});

function setup(tenants: Tenant[] = [tenantOf('initech')]) {
	const store = new Store(':memory:');
	const discord = new FakeDiscord();
	const logs: LogEntry[] = [];
	const check = (now: number, startedAt = 0) =>
		checkSilence({ tenants, store, discord, log: (e) => logs.push(e), now, startedAt });
	const sentTexts = () =>
		(discord.callsOf('sendMessage') as Array<[string, { content: string }]>).map(([c, m]) => [
			c,
			m.content,
		]);
	return { store, discord, logs, check, sentTexts };
}

describe('checkSilence', () => {
	test('тишина дольше silenceHours → одно сообщение в служебный канал и plane.silent; повторная проверка — без второго', async () => {
		const { store, check, sentTexts, logs } = setup();
		store.deliveries.touch('initech', 0);
		await check(73 * HOUR + 5);
		expect(sentTexts()).toEqual([
			[SERVICE, 'Plane молчит 73 ч (example-ws): проверь вебхук — runbook plane-discord'],
		]);
		expect(logs).toEqual([{ event: 'plane.silent', level: 'error', tenant: 'initech', hours: 73 }]);
		await check(90 * HOUR);
		expect(sentTexts()).toHaveLength(1);
		expect(logs).toHaveLength(1);
	});

	test('событие после тревоги → «снова на связи», plane.alive, тревога сброшена', async () => {
		const { store, check, sentTexts, logs } = setup();
		store.deliveries.touch('initech', 0);
		await check(80 * HOUR);
		store.deliveries.touch('initech', 81 * HOUR);
		await check(82 * HOUR);
		expect(sentTexts()[1]).toEqual([SERVICE, 'Plane снова на связи']);
		expect(logs.at(-1)).toEqual({ event: 'plane.alive', tenant: 'initech' });
		await check(83 * HOUR);
		expect(sentTexts()).toHaveLength(2);
	});

	test('serviceChannelId null → только лог', async () => {
		const { store, check, discord, logs } = setup([
			tenantOf('initech', { serviceChannelId: null }),
		]);
		store.deliveries.touch('initech', 0);
		await check(80 * HOUR);
		expect(discord.calls).toEqual([]);
		expect(logs).toEqual([{ event: 'plane.silent', level: 'error', tenant: 'initech', hours: 80 }]);
		// the alert is marked without a channel too: the next check says nothing more
		await check(80 * HOUR + 1);
		expect(logs).toHaveLength(1);
		store.deliveries.touch('initech', 81 * HOUR);
		await check(82 * HOUR);
		expect(discord.calls).toEqual([]);
		expect(logs.at(-1)).toEqual({ event: 'plane.alive', tenant: 'initech' });
	});

	test('silenceHours тенанта свой: 1 ч тенанта и 72 ч другого', async () => {
		const { store, check, sentTexts } = setup([
			tenantOf('fast', { silenceHours: 1 }),
			tenantOf('slow', { serviceChannelId: '333333333333333333' }),
		]);
		store.deliveries.touch('fast', 0);
		store.deliveries.touch('slow', 0);
		await check(2 * HOUR);
		expect(sentTexts()).toEqual([
			[SERVICE, 'Plane молчит 2 ч (example-ws): проверь вебхук — runbook plane-discord'],
		]);
	});

	test('сбой Discord: тревога не помечена, повтор на следующей проверке; другой тенант не страдает', async () => {
		const { store, check, discord, sentTexts, logs } = setup([
			tenantOf('a'),
			tenantOf('b', { serviceChannelId: '333333333333333333' }),
		]);
		store.deliveries.touch('a', 0);
		store.deliveries.touch('b', 0);
		discord.failures.set('sendMessage', new DiscordApiError(500, 'POST', '/channels/x/messages'));
		await check(80 * HOUR);
		// both were tried: a failure of the first does not skip the second
		expect(discord.callsOf('sendMessage')).toHaveLength(2);
		expect(logs).toEqual(
			['a', 'b'].map((tenant) => ({
				event: 'watchdog.failed',
				level: 'error',
				tenant,
				error: 'DiscordApiError',
				// the place in the code, as `failure` gives it
				at: expect.stringMatching(/^test\/watchdog\.test\.ts:\d+$/),
			})),
		);
		discord.failures.clear();
		await check(81 * HOUR);
		// the fake records failed attempts too: two failed, then two delivered
		expect(sentTexts().slice(2)).toEqual([
			[SERVICE, 'Plane молчит 81 ч (example-ws): проверь вебхук — runbook plane-discord'],
			[
				'333333333333333333',
				'Plane молчит 81 ч (example-ws): проверь вебхук — runbook plane-discord',
			],
		]);
		// delivered now, so both are marked: nothing is sent again
		await check(82 * HOUR);
		expect(discord.callsOf('sendMessage')).toHaveLength(4);
	});

	test('silence and recovery messages in English', async () => {
		const { store, check, sentTexts } = setup([tenantOf('initech', { locale: 'en' })]);
		store.deliveries.touch('initech', 0);
		await check(80 * HOUR);
		store.deliveries.touch('initech', 81 * HOUR);
		await check(82 * HOUR);
		expect(sentTexts()).toEqual([
			[SERVICE, 'Plane has been silent for 80 h (example-ws): check the webhook'],
			[SERVICE, 'Plane is sending events again'],
		]);
		for (const [, text] of sentTexts()) expect(text).not.toMatch(CYRILLIC);
	});

	test('each tenant is warned in its own language', async () => {
		const RU_SERVICE = '333333333333333333';
		const { store, check, sentTexts } = setup([
			tenantOf('first', { locale: 'en' }),
			tenantOf('second', { locale: 'ru', serviceChannelId: RU_SERVICE }),
		]);
		store.deliveries.touch('first', 0);
		store.deliveries.touch('second', 0);
		await check(80 * HOUR);
		expect(sentTexts()).toEqual([
			[SERVICE, 'Plane has been silent for 80 h (example-ws): check the webhook'],
			[RU_SERVICE, 'Plane молчит 80 ч (example-ws): проверь вебхук — runbook plane-discord'],
		]);
	});
});
