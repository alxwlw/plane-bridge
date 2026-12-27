import { describe, expect, test } from 'bun:test';

import { type Asked, reply, plane, probe, removed } from './probe-report-world.ts';

describe('probe-report: the pages and the collection', () => {
	test('a creation Plane refuses leaves no page to search for or remove', async () => {
		const got = await probe(
			plane((a) => (a.path === '/pages/' ? reply(403, { id: 'none' }) : undefined)),
		);
		expect(got.failed.map((l) => l.slice(2))).toEqual([
			'create page — 403, id: none, is_locked: undefined, access: undefined',
			'same external_id again — 403, id: none',
			'find page — no page',
			'find archived page — no page',
			'other bot reads the page — no page',
			'page with 700 links — 403',
		]);
		expect(got.line('cleanup')).toBe('✓ cleanup — 0 of 0 pages deleted');
		expect(removed(got.asked)).toEqual([]);
	});

	test('a page created without an id, or with another status, is a failed row', async () => {
		const noId = await probe(plane((a) => (a.path === '/pages/' ? reply(201, {}) : undefined)));
		expect(noId.line('page with 700 links')).toBe('✗ page with 700 links — 201');
		expect(noId.line('cleanup')).toContain('0 of 0');
		let n = 0;
		const stub: ReturnType<typeof plane> = plane((a) => {
			if (a.path !== '/pages/' || ++n !== 1) return undefined;
			const made = {
				id: 'p200',
				name: '',
				description_html: '',
				external_id: String(a.body?.external_id),
				archived_at: null,
			};
			stub.pages.set('p200', made);
			return reply(200, { ...made, is_locked: true });
		});
		const ok = await probe(stub);
		expect(ok.line('create page')).toBe(
			'✗ create page — 200, id: p200, is_locked: true, access: undefined',
		);
		expect(removed(ok.asked)).toContain('/pages/p200/');
		const open = await probe(
			plane((a) => (a.path === '/pages/' ? reply(201, { id: 'x' }) : undefined)),
		);
		expect(open.line('create page')).toBe(
			'✗ create page — 201, id: x, is_locked: undefined, access: undefined',
		);
	});

	test('a page in the private collection that is not private is a failed row', async () => {
		const got = await probe(
			plane((a) =>
				a.path === '/pages/' && a.method === 'POST'
					? { status: 201, body: { id: 'x', is_locked: true, access: 0 } }
					: undefined,
			),
		);
		expect(got.line('create page')).toBe('✗ create page — 201, id: x, is_locked: true, access: 0');
	});

	test('an open collection is a failed row, whoever owns it', async () => {
		const got = await probe(
			plane((a) =>
				a.path === '/collections/col-1/' && a.client === 'client-one'
					? { status: 200, body: { access: 0, owned_by_id: 'u1' } }
					: undefined,
			),
		);
		expect(got.line('collection')).toBe(
			'✗ collection — 200, access: 0, owned_by_id is our bot: no',
		);
	});

	test('a page made with another status, or not locked, is a failed row though it is private', async () => {
		for (const [status, is_locked] of [
			[200, true],
			[201, false],
		] as const) {
			const got = await probe(
				plane((a) =>
					a.path === '/pages/' ? { status, body: { id: 'x', is_locked, access: 1 } } : undefined,
				),
			);
			expect(got.line('create page')).toBe(
				`✗ create page — ${status}, id: x, is_locked: ${is_locked}, access: 1`,
			);
		}
	});

	test('the owner of the collection is said as ours or not, never by id', async () => {
		const owned = (body: Record<string, unknown>) =>
			plane((a) =>
				a.path === '/collections/col-1/' && a.client === 'client-one'
					? { status: 200, body }
					: undefined,
			);
		const ours = await probe(owned({ access: 1, owned_by_id: 'bot-1' }));
		expect(ours.line('collection')).toBe(
			'✓ collection — 200, access: 1, owned_by_id is our bot: yes',
		);
		for (const owned_by_id of [undefined, '', 7]) {
			const none = await probe(owned({ access: 1, owned_by_id }));
			expect(none.line('collection')).toBe('✗ collection — 200, access: 1, owned_by_id: none');
		}
	});

	const LEFT =
		'a page may be left: look in the collection for «Report probe» and remove it by hand';
	const posted = (a: Asked) => a.path === '/pages/' && a.method === 'POST';

	test('a creation answered by 5xx, or without an id, may have left a page', async () => {
		for (const answer of [
			{ status: 504 },
			{ status: 500, body: { id: 'x' } },
			{ status: 201, body: {} },
			{ status: 200 },
		]) {
			const got = await probe(plane((a) => (posted(a) ? answer : undefined)));
			expect(got.lines.filter((line) => line === LEFT)).toHaveLength(3);
			expect(got.line('cleanup')).toBe('✗ cleanup — 0 of 0 pages deleted, 3 may be left');
			expect(got.code).toBe(1);
		}
	});

	test('one page that may be left fails the cleanup, though every known one is deleted', async () => {
		let n = 0;
		const got = await probe(plane((a) => (posted(a) && ++n === 3 ? { status: 504 } : undefined)));
		expect(got.lines.filter((line) => line === LEFT)).toHaveLength(1);
		expect(got.line('cleanup')).toBe('✗ cleanup — 2 of 2 pages deleted, 1 may be left');
	});

	test('a refused creation left nothing', async () => {
		for (const status of [400, 499]) {
			const got = await probe(plane((a) => (posted(a) ? { status, body: {} } : undefined)));
			expect(got.lines).not.toContain(LEFT);
			expect(got.line('cleanup')).toBe('✓ cleanup — 0 of 0 pages deleted');
		}
	});

	test('a collection of an access nobody has seen is a failed row', async () => {
		const got = await probe(
			plane((a) =>
				a.path === '/collections/col-1/' && a.client === 'client-one'
					? { status: 200, body: { access: 2, owned_by_id: 'u1' } }
					: undefined,
			),
		);
		expect(got.line('collection')).toBe(
			'✗ collection — 200, access: 2, owned_by_id is our bot: no',
		);
	});
});
