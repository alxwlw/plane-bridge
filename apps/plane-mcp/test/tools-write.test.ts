import { PlaneApiError } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import type { ItemDetail } from '../src/plane.ts';
import type { ToolDeps, Workspace } from '../src/tools/common.ts';
import { addComment, createItem, textToHtml } from '../src/tools/write.ts';
import { type FakeCall, type FakeData, fakeApi } from './fake-api.ts';

const OWNER_ACME = '00000000-0000-4000-8000-000000000a01';
const OWNER_BETA = '00000000-0000-4000-8000-000000000b01';
const PROJECT_WEB = '00000000-0000-4000-8000-000000000011';
const PROJECT_API = '00000000-0000-4000-8000-000000000012';
const ITEM_ID = '00000000-0000-4000-8000-000000000021';

const projects = [
	{ id: PROJECT_API, identifier: 'API', name: 'Backend' },
	{ id: PROJECT_WEB, identifier: 'WEB', name: 'Website' },
];

const existing: ItemDetail = {
	id: ITEM_ID,
	projectId: PROJECT_WEB,
	projectIdentifier: 'WEB',
	sequenceId: 7,
	name: 'Existing',
	stateName: 'Todo',
	stateGroup: 'unstarted',
	priority: 'none',
	targetDate: null,
	assignees: [],
	descriptionHtml: null,
};

function setup(acme: FakeData = {}, beta: FakeData = {}, tenants: 1 | 2 = 2) {
	const a = fakeApi({ projects, ...acme });
	const b = fakeApi(beta);
	const workspaces: Workspace[] = [
		{ id: 'acme', slug: 'example-ws', ownerId: OWNER_ACME, plane: a.api },
		{ id: 'beta', slug: 'beta-ws', ownerId: OWNER_BETA, plane: b.api },
	].slice(0, tenants);
	const deps: ToolDeps = { workspaces, webUrl: 'https://plane.example.com' };
	return { deps, acmeCalls: a.calls, betaCalls: b.calls };
}

const writes = (calls: FakeCall[]) =>
	calls.filter((c) => c.method === 'createItem' || c.method === 'createComment');

describe('textToHtml', () => {
	test('textToHtml escapes and keeps paragraphs', () => {
		expect(textToHtml('<b>x</b> & "y"\r\nline2\n\n\n  \npara2')).toBe(
			'<p>&lt;b&gt;x&lt;/b&gt; &amp; &quot;y&quot;<br>line2</p><p>para2</p>',
		);
		expect(textToHtml('  ')).toBe('');
		expect(textToHtml('')).toBe('');
	});
});

describe('createItem', () => {
	test('createItem sends the escaped item assigned to the owner', async () => {
		const { deps, acmeCalls } = setup();
		const result = await createItem(deps, {
			workspace: 'acme',
			project: 'WEB',
			title: '  Ship it ',
			description: 'a <i>',
			priority: 'high',
			due: '2026-12-24',
		});
		expect(result).toEqual({
			ok: true,
			data: {
				key: 'WEB-1001',
				workspace: 'acme',
				url: 'https://plane.example.com/example-ws/browse/WEB-1001/',
			},
		});
		expect(writes(acmeCalls)).toEqual([
			{
				method: 'createItem',
				args: [
					PROJECT_WEB,
					{
						name: 'Ship it',
						descriptionHtml: '<p>a &lt;i&gt;</p>',
						priority: 'high',
						targetDate: '2026-12-24',
						assignees: [OWNER_ACME],
					},
				],
			},
		]);
	});

	test('assignToOwner false leaves it unassigned', async () => {
		const { deps, acmeCalls } = setup();
		await createItem(deps, { workspace: 'acme', project: 'WEB', title: 'T', assignToOwner: false });
		expect(writes(acmeCalls)).toEqual([
			{
				method: 'createItem',
				args: [
					PROJECT_WEB,
					{ name: 'T', descriptionHtml: '', priority: 'none', targetDate: null, assignees: [] },
				],
			},
		]);
	});

	test('a single tenant is the default workspace', async () => {
		const { deps, acmeCalls } = setup({}, {}, 1);
		const result = await createItem(deps, { project: 'API', title: 'T' });
		expect(result).toMatchObject({ ok: true, data: { key: 'API-1001', workspace: 'acme' } });
		expect(writes(acmeCalls)).toHaveLength(1);
	});

	test('the project identifier is case-insensitive', async () => {
		const { deps, acmeCalls } = setup();
		const result = await createItem(deps, { workspace: 'acme', project: ' web ', title: 'T' });
		expect(result).toMatchObject({ ok: true, data: { key: 'WEB-1001' } });
		expect(writes(acmeCalls)[0]?.args[0]).toBe(PROJECT_WEB);
	});

	test('bad input is refused before any API call', async () => {
		const { deps, acmeCalls, betaCalls } = setup();
		const base = { workspace: 'acme', project: 'WEB', title: 'T' };
		const cases: [Parameters<typeof createItem>[1], string][] = [
			[{ ...base, workspace: undefined }, 'workspace is required: one of acme, beta'],
			[{ ...base, workspace: 'gone' }, 'unknown workspace "gone": one of acme, beta'],
			[{ ...base, project: 'XYZ' }, 'no project "XYZ" in acme: one of API, WEB'],
			[{ ...base, title: '   ' }, 'title must be 1..255 characters'],
			[{ ...base, title: 'я'.repeat(256) }, 'title must be 1..255 characters'],
			[{ ...base, description: 'x'.repeat(20_001) }, 'description is longer than 20000 characters'],
			[
				{ ...base, priority: 'asap' as never },
				'priority must be one of urgent, high, medium, low, none',
			],
			[{ ...base, due: '2026-02-30' }, 'due must be a date YYYY-MM-DD'],
			[{ ...base, due: '2026-2-3' }, 'due must be a date YYYY-MM-DD'],
		];
		for (const [args, error] of cases) {
			expect(await createItem(deps, args)).toEqual({ ok: false, error });
		}
		expect(writes(acmeCalls)).toEqual([]);
		expect(betaCalls).toEqual([]);
	});

	test('limits are counted in code points and are inclusive', async () => {
		const { deps, acmeCalls } = setup();
		const emoji = '😀';
		const result = await createItem(deps, {
			workspace: 'acme',
			project: 'WEB',
			title: emoji.repeat(255),
			description: emoji.repeat(20_000),
			due: '2028-02-29',
		});
		expect(result.ok).toBe(true);
		expect(writes(acmeCalls)).toHaveLength(1);
		expect(
			await createItem(deps, { workspace: 'acme', project: 'WEB', title: emoji.repeat(256) }),
		).toEqual({ ok: false, error: 'title must be 1..255 characters' });
	});

	test('a Plane failure on write is an error, not a throw', async () => {
		const { deps } = setup({
			errors: { createItem: new PlaneApiError(400, 'POST', '/projects/p1/work-items/') },
		});
		expect(await createItem(deps, { workspace: 'acme', project: 'WEB', title: 'T' })).toEqual({
			ok: false,
			error: 'PlaneApiError: Plane POST /projects/p1/work-items/ → 400',
		});
	});

	test('the title goes to Plane as typed: its name is plain text', async () => {
		const { deps, acmeCalls } = setup();
		await createItem(deps, { workspace: 'acme', project: 'WEB', title: '<b>x</b>' });
		const [call] = writes(acmeCalls);
		expect(call?.args[1]).toMatchObject({ name: '<b>x</b>' });
	});

	test('a create that got no response says it may have gone through', async () => {
		const { deps } = setup({
			errors: { createItem: new PlaneApiError(0, 'POST', '/projects/p1/work-items/') },
		});
		expect(await createItem(deps, { workspace: 'acme', project: 'WEB', title: 'T' })).toEqual({
			ok: false,
			error:
				'PlaneApiError: Plane POST /projects/p1/work-items/ → 0; it may have been created: check before retrying',
		});
	});

	test('a read that got no response before the create gets no hint: nothing was sent', async () => {
		const { deps, acmeCalls } = setup({
			errors: { projects: new PlaneApiError(0, 'GET', '/projects/') },
		});
		expect(await createItem(deps, { workspace: 'acme', project: 'WEB', title: 'T' })).toEqual({
			ok: false,
			error: 'PlaneApiError: Plane GET /projects/ → 0',
		});
		expect(writes(acmeCalls)).toEqual([]);
	});
});

describe('addComment', () => {
	test('addComment posts escaped HTML to the found item', async () => {
		const { deps, acmeCalls } = setup({ items: [existing] });
		const result = await addComment(deps, { key: ' web-7 ', text: '  <script>1</script>\nnext ' });
		expect(result).toEqual({
			ok: true,
			data: {
				key: 'WEB-7',
				workspace: 'acme',
				url: 'https://plane.example.com/example-ws/browse/WEB-7/',
				commentId: '00000000-0000-4000-8000-0000000000c1',
			},
		});
		expect(writes(acmeCalls)).toEqual([
			{
				method: 'createComment',
				args: [PROJECT_WEB, ITEM_ID, '<p>&lt;script&gt;1&lt;/script&gt;<br>next</p>'],
			},
		]);
	});

	test('refuses empty or oversized text without an API call', async () => {
		const { deps, acmeCalls, betaCalls } = setup({ items: [existing] });
		for (const text of ['', ' \n ', 'x'.repeat(20_001)]) {
			expect(await addComment(deps, { key: 'WEB-7', text })).toEqual({
				ok: false,
				error: 'text must be 1..20000 characters',
			});
		}
		expect(acmeCalls).toEqual([]);
		expect(betaCalls).toEqual([]);
	});

	test('text of exactly 20000 characters is accepted', async () => {
		const { deps, acmeCalls } = setup({ items: [existing] });
		expect((await addComment(deps, { key: 'WEB-7', text: 'x'.repeat(20_000) })).ok).toBe(true);
		expect(writes(acmeCalls)).toHaveLength(1);
	});

	test('an unknown item is an error and nothing is written', async () => {
		const { deps, acmeCalls } = setup({ items: [existing] });
		expect(await addComment(deps, { key: 'WEB-99', text: 'hi' })).toEqual({
			ok: false,
			error: 'no work item WEB-99 in acme, beta',
		});
		expect(writes(acmeCalls)).toEqual([]);
	});

	test('a Plane failure on write is an error, not a throw', async () => {
		const { deps } = setup({
			items: [existing],
			errors: { createComment: new PlaneApiError(403, 'POST', '/c/') },
		});
		expect(await addComment(deps, { key: 'WEB-7', text: 'hi' })).toEqual({
			ok: false,
			error: 'PlaneApiError: Plane POST /c/ → 403',
		});
	});
	test('an error that is not a PlaneApiError gets no hint', async () => {
		const { deps } = setup({
			items: [existing],
			errors: { createComment: Object.assign(new Error('boom'), { status: 0 }) },
		});
		expect(await addComment(deps, { key: 'WEB-7', text: 'hi' })).toEqual({
			ok: false,
			error: 'Error: boom',
		});
	});

	test('a comment that got no response says it may have gone through', async () => {
		const { deps } = setup({
			items: [existing],
			errors: { createComment: new PlaneApiError(0, 'POST', '/c/') },
		});
		expect(await addComment(deps, { key: 'WEB-7', text: 'hi' })).toEqual({
			ok: false,
			error: 'PlaneApiError: Plane POST /c/ → 0; it may have been created: check before retrying',
		});
	});

	test('a key found in one workspace while another failed is not guessed: workspace is required', async () => {
		const { deps, acmeCalls } = setup(
			{ items: [{ ...existing, sequenceId: 9 }] },
			{ errors: { itemByKey: new PlaneApiError(503, 'GET', '/work-items/WEB-9/') } },
		);
		expect(await addComment(deps, { key: 'WEB-9', text: 'x' })).toEqual({
			ok: false,
			error:
				'WEB-9 found in acme; beta failed: PlaneApiError: Plane GET /work-items/WEB-9/ → 503: pass workspace',
		});
		expect(writes(acmeCalls)).toEqual([]);
		const named = await addComment(deps, { key: 'WEB-9', text: 'x', workspace: 'acme' });
		expect(named.ok).toBe(true);
		expect(writes(acmeCalls)).toHaveLength(1);
	});
});
