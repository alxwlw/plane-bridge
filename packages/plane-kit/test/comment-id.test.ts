import { describe, expect, test } from 'bun:test';

import { commentIds } from '../src/comment-id.ts';

describe('commentIds', () => {
	test('one source on two work items gets two ids', () => {
		expect(commentIds('w1', 'm1').externalId).toBe('w1:m1');
		expect(commentIds('w2', 'm1').externalId).toBe('w2:m1');
	});

	test('known holds the new id and the bare source id of older comments', () => {
		expect(commentIds('w1', 'm1').known).toEqual(['w1:m1', 'm1']);
	});
});
