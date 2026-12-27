import { describe, expect, test } from 'bun:test';

import { isRecord } from '../src/record.ts';

describe('isRecord', () => {
	test('an object is a record', () => {
		expect(isRecord({})).toBe(true);
		expect(isRecord({ a: 1 })).toBe(true);
		expect(isRecord(Object.create(null))).toBe(true);
	});

	test('an array, null and a primitive are not', () => {
		for (const value of [[], [{}], null, undefined, '', 'x', 0, true, () => {}])
			expect(isRecord(value)).toBe(false);
	});
});
