import { expect, test } from 'bun:test';

import { findCyrillic } from '@alxwlw/plane-kit/testing';

const ROOT = new URL('..', import.meta.url).pathname;

test('no Cyrillic in src', () => {
	expect(findCyrillic(ROOT, ['src'])).toEqual([]);
});
