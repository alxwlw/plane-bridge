import { describe, expect, test } from 'bun:test';

import { dueWeek, isMonday, isTimeZone, weekOf } from '../src/report/week.ts';

const at = (iso: string) => Date.parse(iso);
const hours = (monday: string, zone: string) => {
	const week = weekOf(monday, zone);
	return (week.end - week.start) / 3_600_000;
};

describe('weekOf', () => {
	test('runs from Monday 00:00 to the next one in the zone of the tenant', () => {
		expect(weekOf('2026-12-28', 'Europe/Kyiv')).toEqual({
			monday: '2026-12-28',
			start: at('2026-12-27T22:00:00Z'),
			end: at('2027-01-03T22:00:00Z'),
		});
		expect(weekOf('2026-12-28', 'UTC')).toEqual({
			monday: '2026-12-28',
			start: at('2026-12-28T00:00:00Z'),
			end: at('2027-01-04T00:00:00Z'),
		});
	});

	test('a week with a change of the clock is an hour longer or shorter', () => {
		expect(hours('2026-10-19', 'Europe/Berlin')).toBe(169);
		expect(hours('2027-03-22', 'Europe/Berlin')).toBe(167);
		expect(hours('2026-12-28', 'Europe/Berlin')).toBe(168);
	});
});

describe('dueWeek', () => {
	// Berlin is at +01:00 in January.
	const due = (local: string) => dueWeek(at(`${local}+01:00`), 'Europe/Berlin');

	test('a week is due from 06:00 of the Monday after it', () => {
		expect(due('2027-01-04T05:59:00').monday).toBe('2026-12-21');
		expect(due('2027-01-04T06:00:00').monday).toBe('2026-12-28');
		expect(due('2027-01-10T23:59:00').monday).toBe('2026-12-28');
	});

	test('the week comes with the bounds of the zone', () => {
		expect(due('2027-01-04T06:00:00')).toEqual(weekOf('2026-12-28', 'Europe/Berlin'));
	});

	test('the day is the one of the zone, not the one of UTC', () => {
		// Monday 07:00 in Kiritimati (+14:00) is still Sunday in UTC.
		expect(dueWeek(at('2027-01-03T17:00:00Z'), 'Pacific/Kiritimati').monday).toBe('2026-12-28');
	});

	test('06:00 is the local time on the Monday after a change of the clock', () => {
		// The clock of Berlin went forward on Sunday 2027-03-28: Monday 06:00 is 04:00 UTC.
		expect(dueWeek(at('2027-03-29T04:00:00Z'), 'Europe/Berlin').monday).toBe('2027-03-22');
		expect(dueWeek(at('2027-03-29T03:59:00Z'), 'Europe/Berlin').monday).toBe('2027-03-15');
	});
});

describe('isMonday', () => {
	test('takes a real Monday written as YYYY-MM-DD', () => {
		expect(isMonday('2026-12-28')).toBe(true);
	});

	test.each([
		'2026-12-29',
		'2026-02-30',
		'28.12.2026',
		'',
		'20261228',
		'2026-12-28T10:00',
		' 2026-12-28',
	])('refuses %p', (date) => {
		expect(isMonday(date)).toBe(false);
	});
});

describe('isTimeZone', () => {
	test('takes a zone of the database', () => {
		expect(isTimeZone('Europe/Berlin')).toBe(true);
		expect(isTimeZone('UTC')).toBe(true);
		expect(isTimeZone('Europe/Kyiv')).toBe(true);
		expect(isTimeZone('Etc/GMT+2')).toBe(true);
	});

	test('takes a fixed offset', () => {
		expect(isTimeZone('+02:00')).toBe(true);
		expect(isTimeZone('-0330')).toBe(true);
	});

	test.each([
		'Europe/Nowhere',
		'',
		'2026-12-28T00:00Z',
		'2026-12-28T00:00+02:00[Europe/Kyiv]',
		'+002026-12-28T00:00Z',
	])('refuses %p', (name) => {
		expect(isTimeZone(name)).toBe(false);
	});
});
