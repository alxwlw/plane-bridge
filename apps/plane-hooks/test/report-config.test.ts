import { readFileSync } from 'node:fs';

import { describe, expect, test } from 'bun:test';

import { loadServiceConfig } from '../src/config.ts';
import { TEST_KEY_PEM } from './config-fixture.ts';

const EXAMPLE = readFileSync(new URL('../tenants.example.json', import.meta.url), 'utf8');

const ENV = {
	PLANE_HOOKS_PLANE_URL: 'https://plane.example.com',
	PLANE_HOOKS_PUBLIC_URL: 'https://hooks.example.com',
	PLANE_HOOKS_ACME_PLANE_SECRET: 'plane-secret',
	PLANE_HOOKS_ACME_GRAFANA_TOKEN: `ph_${'a'.repeat(48)}`,
	PLANE_HOOKS_GH_ACME_PRIVATE_KEY: Buffer.from(TEST_KEY_PEM).toString('base64'),
	PLANE_HOOKS_GH_ACME_WEBHOOK_SECRET: 'gh-secret',
};

const COLLECTION = '11111111-2222-4333-8444-aaaaaaaaaaaa';
const READER = '22222222-3333-4444-8555-bbbbbbbbbbbb';
const OTHER = '33333333-4444-4555-8666-cccccccccccc';
/** 2026-12-28 is a Monday. */
const FULL = { collection: COLLECTION, readers: [READER], from: '2026-12-28' };

function load(weeklyReport?: unknown) {
	const file = JSON.parse(EXAMPLE);
	if (weeklyReport !== undefined) file.tenants[0].weeklyReport = weeklyReport;
	return loadServiceConfig(ENV, () => JSON.stringify(file));
}

/** The whole message of the refusal. */
function refusal(weeklyReport: unknown): string {
	try {
		load(weeklyReport);
	} catch (error) {
		return (error as Error).message;
	}
	throw new Error('expected loadServiceConfig to throw');
}

const at = (path: string, message: string) =>
	`plane-hooks: tenants[0].weeklyReport${path} ${message}`;

describe('weeklyReport', () => {
	test('a tenant without the key has no report', () => {
		expect(load().tenants[0]?.weeklyReport).toBeNull();
	});

	test('the whole key is read; the zone is UTC without one', () => {
		expect(load(FULL).tenants[0]?.weeklyReport).toEqual({
			...FULL,
			timeZone: 'UTC',
			modules: null,
		});
		const zoned = { ...FULL, readers: [READER, OTHER], timeZone: 'Europe/Berlin' };
		expect(load(zoned).tenants[0]?.weeklyReport).toEqual({ ...zoned, modules: null });
	});

	test('ids are taken in lower case', () => {
		const upper = {
			...FULL,
			collection: COLLECTION.toUpperCase(),
			readers: [READER.toUpperCase()],
		};
		expect(load(upper).tenants[0]?.weeklyReport).toMatchObject({
			collection: COLLECTION,
			readers: [READER],
		});
	});

	const monday = 'must be a Monday, YYYY-MM-DD';
	test.each([
		['from that is a Tuesday', { from: '2026-12-29' }, '.from', monday],
		['from that is no date', { from: '2026-02-30' }, '.from', monday],
		['an unknown zone', { timeZone: 'Europe/Nowhere' }, '.timeZone', 'must be an IANA time zone'],
		['no readers', { readers: [] }, '.readers', 'must list at least one reader'],
		[
			'a reader twice',
			{ readers: [READER, READER.toUpperCase()] },
			'.readers[1]',
			'is a duplicate',
		],
		['a reader that is no uuid', { readers: ['someone'] }, '.readers[0]', 'must be a UUID'],
		['a collection that is no uuid', { collection: 'reports' }, '.collection', 'must be a UUID'],
		['an extra key', { weekly: true }, '.weekly', 'is not a known key'],
	])('%s is refused with its path and without the value', (_name, over, path, message) => {
		expect(refusal({ ...FULL, ...over })).toBe(at(path, message));
	});

	test.each([
		['collection', '.collection', 'must be a UUID'],
		['readers', '.readers', 'must be an array'],
		['from', '.from', 'must be a non-empty string'],
	])('without %s the start fails', (key, path, message) => {
		const rest = Object.fromEntries(Object.entries(FULL).filter(([name]) => name !== key));
		expect(refusal(rest)).toBe(at(path, message));
	});

	test('null is not an absent key', () => {
		expect(refusal(null)).toBe(at('', 'must be an object'));
	});

	test.each([
		[{}, 7],
		[{ unfiledAfterDays: 1 }, 1],
		[{ unfiledAfterDays: 30 }, 30],
	])('modules %j turns the part on with %i days', (modules, unfiledAfterDays) => {
		expect(load({ ...FULL, modules }).tenants[0]?.weeklyReport?.modules).toEqual({
			unfiledAfterDays,
		});
	});

	const days = '.modules.unfiledAfterDays';
	const whole = 'must be an integer of 1 or more';
	test.each([
		['no days at all', { unfiledAfterDays: 0 }, days, whole],
		['a fraction of a day', { unfiledAfterDays: 1.5 }, days, whole],
		['days as a text', { unfiledAfterDays: '7' }, days, whole],
		['an unknown key', { days: 7 }, '.modules.days', 'is not a known key'],
		['null for the part', null, '.modules', 'must be an object'],
	])('%s in modules is refused with its path', (_name, modules, path, message) => {
		expect(refusal({ ...FULL, modules })).toBe(at(path, message));
	});
});
