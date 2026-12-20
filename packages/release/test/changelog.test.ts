import { notesFor } from '@alxwlw/release/changelog';
import { parseVersion } from '@alxwlw/release/semver';
import { describe, expect, test } from 'bun:test';

// The top as Changesets writes it, the rest as the releases before Changesets were written by hand.
const fixture = `# Changelog

## 0.2.0

### Minor Changes

- abc1234: the first thing
- def5678: the second thing

### Patch Changes

- @x/kit@0.0.1

## 0.1.10

- ten

## [0.1.0] - 2026-11-30

### Fixed

- zero

[0.1.0]: https://example.invalid/releases/tag/v0.1.0
`;

const v = (t: string) => parseVersion(t)!;

describe('notesFor', () => {
	test('takes the whole body of a version, sub-headings included', () => {
		expect(notesFor(fixture, v('0.2.0'))).toBe(
			'### Minor Changes\n\n- abc1234: the first thing\n- def5678: the second thing\n\n### Patch Changes\n\n- @x/kit@0.0.1',
		);
	});

	test('a release from before Changesets keeps its notes, without the link references', () => {
		expect(notesFor(fixture, v('0.1.0'))).toBe('### Fixed\n\n- zero');
	});

	test('0.1.1 does not match the 0.1.10 heading', () => {
		expect(notesFor(fixture, v('0.1.1'))).toBeUndefined();
		expect(notesFor(fixture, v('0.1.10'))).toBe('- ten');
	});

	test('a heading that is neither form is no heading', () => {
		expect(notesFor('## [0.1.0]\n\n- a\n', v('0.1.0'))).toBeUndefined();
		expect(notesFor('## [0.1.0] - 30.11.2026\n\n- a\n', v('0.1.0'))).toBeUndefined();
		expect(notesFor('## [0.1.0]2026-11-30\n\n- a\n', v('0.1.0'))).toBeUndefined();
		expect(notesFor('## 0.1.0 - 2026-11-30\n\n- a\n', v('0.1.0'))).toBeUndefined();
		expect(notesFor('### 0.1.0\n\n- a\n', v('0.1.0'))).toBeUndefined();
	});

	test('the dots of a version match only dots', () => {
		expect(notesFor('## 0x1x0\n\n- a\n', v('0.1.0'))).toBeUndefined();
		expect(notesFor('## [0x1x0] - 2026-11-30\n\n- a\n', v('0.1.0'))).toBeUndefined();
	});

	test('trailing spaces on the heading are allowed', () => {
		expect(notesFor('## 0.1.0  \n- a\n', v('0.1.0'))).toBe('- a');
		expect(notesFor('## [0.1.0] - 2026-11-30  \n- a\n', v('0.1.0'))).toBe('- a');
	});

	test('a section of blank lines is no notes', () => {
		expect(notesFor('## 0.2.0\n\n\n## 0.1.0\n\n- a\n', v('0.2.0'))).toBeUndefined();
	});

	test('a changelog without the heading yields nothing, not its preamble', () => {
		expect(notesFor('Some preamble\n\n- a\n', v('0.1.0'))).toBeUndefined();
	});

	test('a first-level heading ends the section', () => {
		expect(notesFor('## 0.1.0\n- a\n# Other\n- b\n', v('0.1.0'))).toBe('- a');
	});

	test('CRLF line ends give the same body', () => {
		const crlf = fixture.replace(/\n/g, '\r\n');
		expect(notesFor(crlf, v('0.2.0'))).toBe(notesFor(fixture, v('0.2.0'))!);
		expect(notesFor(crlf, v('0.1.0'))).toBe('### Fixed\n\n- zero');
	});
});
