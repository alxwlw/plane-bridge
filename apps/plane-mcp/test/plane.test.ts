import { readFileSync } from 'node:fs';

import type { PlaneAuth } from '@alxwlw/plane-app';
import { planeHttp } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import { PRIORITIES, planeMcpClient } from '../src/plane.ts';

const fixture = (name: string): unknown =>
	JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));

const USER = '00000000-0000-4000-8000-000000000004';
const OTHER = '00000000-0000-4000-8000-000000000005';
const PROJECT = '00000000-0000-4000-8000-000000000011';
const ITEM = '00000000-0000-4000-8000-000000000021';

type Call = { url: string; method: string; body: unknown };
type Reply = { status?: number; body: unknown };

function setup(replies: Reply[], opts: { cacheMs?: number; now?: () => number } = {}) {
	const calls: Call[] = [];
	const auth: PlaneAuth = {
		headers: () => Promise.resolve({ Authorization: 'Bearer tok' }),
		invalidate: () => {},
	};
	const http = planeHttp({
		planeUrl: 'https://plane.example.com',
		workspace: 'example-ws',
		auth,
		limiter: { acquire: () => Promise.resolve() },
		fetch: (url, init) => {
			calls.push({
				url: String(url),
				method: init?.method ?? 'GET',
				body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
			});
			const reply = replies.shift();
			if (reply === undefined) throw new Error('no reply left');
			return Promise.resolve(
				new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 }),
			);
		},
	});
	return { calls, api: planeMcpClient(http, opts) };
}

describe('planeMcpClient', () => {
	test('openItemsOf sends the PQL, expand and fields, and reads both pages', async () => {
		const { calls, api } = setup([
			{ body: fixture('my-items-page-1') },
			{ body: fixture('my-items-page-2') },
		]);
		const rows = await api.openItemsOf(USER);
		const first = new URL(calls[0]?.url ?? '');
		expect(first.pathname).toBe('/api/v1/workspaces/example-ws/work-items/');
		expect(first.search).toContain(
			`pql=assignee+%3D+%22${USER}%22+AND+stateGroup+IN+openStates%28%29`,
		);
		expect(first.searchParams.get('expand')).toBe('state,project');
		expect(first.searchParams.get('fields')).toBe(
			'id,name,sequence_id,project,state,priority,target_date',
		);
		expect(new URL(calls[1]?.url ?? '').searchParams.get('cursor')).toBe('20:1:0');
		expect(rows).toHaveLength(3);
		expect(rows[0]).toEqual({
			id: '00000000-0000-4000-8000-000000000021',
			projectId: PROJECT,
			projectIdentifier: 'WEB',
			sequenceId: 31,
			name: 'Fix the landing page',
			stateName: 'Todo',
			stateGroup: 'unstarted',
			priority: 'high',
			targetDate: '2026-12-10',
		});
		expect(rows[2]?.sequenceId).toBe(32);
	});

	test('openItemsOf refuses a user id that is not a UUID', async () => {
		const { calls, api } = setup([]);
		await expect(api.openItemsOf('x" OR true')).rejects.toThrow('not a UUID');
		expect(calls).toEqual([]);
	});

	test('itemByKey maps the card and returns null on 404', async () => {
		const { calls, api } = setup([{ body: fixture('work-item') }, { status: 404, body: {} }]);
		const card = await api.itemByKey('WEB-31');
		expect(new URL(calls[0]?.url ?? '').pathname).toBe(
			'/api/v1/workspaces/example-ws/work-items/WEB-31/',
		);
		expect(new URL(calls[0]?.url ?? '').searchParams.get('expand')).toBe('state,project');
		expect(card).toEqual({
			id: ITEM,
			projectId: PROJECT,
			projectIdentifier: 'WEB',
			sequenceId: 31,
			name: 'Fix the landing page',
			stateName: 'Todo',
			stateGroup: 'unstarted',
			priority: 'high',
			targetDate: '2026-12-10',
			assignees: ['00000000-0000-4000-8000-000000000004', '00000000-0000-4000-8000-000000000005'],
			descriptionHtml: '<p>The hero image is <b>stretched</b>.</p>',
		});
		expect(await api.itemByKey('WEB-999')).toBeNull();
	});

	test('projects drops archived ones and is cached', async () => {
		let t = 1_000;
		const { calls, api } = setup([{ body: fixture('projects') }, { body: fixture('projects') }], {
			cacheMs: 5_000,
			now: () => t,
		});
		const first = await api.projects();
		expect(first.map((p) => p.identifier)).toEqual(['WEB', 'API']);
		expect(first[1]).toEqual({
			id: '00000000-0000-4000-8000-000000000012',
			identifier: 'API',
			name: 'Public API',
		});
		await api.projects();
		expect(calls).toHaveLength(1);
		t += 5_000;
		await api.projects();
		expect(calls).toHaveLength(2);
	});

	test('members maps display names and is cached', async () => {
		const { calls, api } = setup([{ body: fixture('members') }]);
		expect(await api.members()).toEqual([
			{ id: '00000000-0000-4000-8000-000000000004', displayName: 'alice' },
			{ id: '00000000-0000-4000-8000-000000000005', displayName: 'bob' },
		]);
		await api.members();
		expect(calls).toHaveLength(1);
	});

	test('comments reads the list and keeps a null actor', async () => {
		const { calls, api } = setup([{ body: fixture('comments') }]);
		const rows = await api.comments(PROJECT, ITEM);
		expect(new URL(calls[0]?.url ?? '').pathname).toBe(
			`/api/v1/workspaces/example-ws/projects/${PROJECT}/work-items/${ITEM}/comments/`,
		);
		expect(rows).toEqual([
			{
				id: '00000000-0000-4000-8000-000000000041',
				html: '<p>Looks stretched on mobile.</p>',
				actorId: '00000000-0000-4000-8000-000000000005',
				createdAt: '2026-12-01T10:00:00Z',
			},
			{
				id: '00000000-0000-4000-8000-000000000042',
				html: '<p>Imported note.</p>',
				actorId: null,
				createdAt: '2026-12-01T11:00:00Z',
			},
		]);
	});

	test('createItem sends target_date only when set', async () => {
		const { calls, api } = setup([
			{ status: 201, body: fixture('created-item') },
			{ status: 201, body: fixture('created-item') },
		]);
		const item = {
			name: 'Check the footer',
			descriptionHtml: '<p>x</p>',
			priority: 'medium' as const,
			assignees: [USER],
		};
		const made = await api.createItem(PROJECT, { ...item, targetDate: null });
		expect(made).toEqual({ id: '00000000-0000-4000-8000-000000000024', sequenceId: 33 });
		expect(calls[0]?.method).toBe('POST');
		expect(new URL(calls[0]?.url ?? '').pathname).toBe(
			`/api/v1/workspaces/example-ws/projects/${PROJECT}/work-items/`,
		);
		expect(calls[0]?.body).toEqual({
			name: 'Check the footer',
			description_html: '<p>x</p>',
			priority: 'medium',
			assignees: [USER],
		});
		await api.createItem(PROJECT, { ...item, targetDate: '2026-12-24' });
		expect(calls[1]?.body).toEqual({
			name: 'Check the footer',
			description_html: '<p>x</p>',
			priority: 'medium',
			assignees: [USER],
			target_date: '2026-12-24',
		});
	});

	test('createComment posts comment_html and returns the id', async () => {
		const { calls, api } = setup([{ status: 201, body: fixture('created-comment') }]);
		expect(await api.createComment(PROJECT, ITEM, '<p>Done.</p>')).toEqual({
			id: '00000000-0000-4000-8000-000000000043',
		});
		expect(calls[0]?.method).toBe('POST');
		expect(new URL(calls[0]?.url ?? '').pathname).toBe(
			`/api/v1/workspaces/example-ws/projects/${PROJECT}/work-items/${ITEM}/comments/`,
		);
		expect(calls[0]?.body).toEqual({ comment_html: '<p>Done.</p>' });
	});

	test('a response without sequence_id throws', async () => {
		const { api } = setup([{ status: 201, body: { id: '00000000-0000-4000-8000-000000000024' } }]);
		await expect(
			api.createItem(PROJECT, {
				name: 'n',
				descriptionHtml: '',
				priority: 'none',
				targetDate: null,
				assignees: [],
			}),
		).rejects.toThrow('Plane response: no number field "sequence_id"');
	});

	test('PRIORITIES lists the five levels in order', () => {
		expect(PRIORITIES).toEqual(['urgent', 'high', 'medium', 'low', 'none']);
	});

	test('a card with odd fields falls back and rejects a malformed shape', async () => {
		const odd = {
			...(fixture('work-item') as Record<string, unknown>),
			priority: null,
			// Older answers list ids as strings, Plane v4.1.0 as member objects: both count, anything else is dropped.
			assignees: [USER, 7, null, { id: OTHER }, { display_name: 'no id' }, { id: '' }, { id: 7 }],
		};
		const { api } = setup([
			{ body: odd },
			{ body: [] },
			{ body: { ...odd, project: 'WEB' } },
			{ body: { ...odd, sequence_id: '31' } },
			{ body: { ...odd, sequence_id: null } },
		]);
		const card = await api.itemByKey('WEB-31');
		expect(card?.priority).toBe('none');
		expect(card?.assignees).toEqual([USER, OTHER]);
		await expect(api.itemByKey('WEB-31')).rejects.toThrow('work item is not an object');
		await expect(api.itemByKey('WEB-31')).rejects.toThrow('no object field "project"');
		await expect(api.itemByKey('WEB-31')).rejects.toThrow('no number field "sequence_id"');
		await expect(api.itemByKey('WEB-31')).rejects.toThrow('no number field "sequence_id"');
	});

	test('a comment without html reads as an empty string', async () => {
		const row = { id: ITEM, created_at: '2026-12-01T10:00:00Z', actor: null };
		const { api } = setup([{ body: [row] }]);
		expect((await api.comments(PROJECT, ITEM))[0]?.html).toBe('');
	});

	test('the default cache lasts ten minutes', async () => {
		let t = 0;
		const { calls, api } = setup([{ body: fixture('members') }, { body: fixture('members') }], {
			now: () => t,
		});
		await api.members();
		t = 599_999;
		await api.members();
		expect(calls).toHaveLength(1);
		t = 600_000;
		await api.members();
		expect(calls).toHaveLength(2);
	});

	test('id segments are percent-encoded in every path', async () => {
		const { calls, api } = setup([
			{ body: fixture('work-item') },
			{ body: [] },
			{ status: 201, body: fixture('created-item') },
			{ status: 201, body: fixture('created-comment') },
		]);
		await api.itemByKey('WEB-3/x?y');
		await api.comments('p/1', 'a/b');
		await api.createItem('p?2', {
			name: 'n',
			descriptionHtml: '',
			priority: 'none',
			targetDate: null,
			assignees: [],
		});
		await api.createComment('p#3', 'i/4', '<p>x</p>');
		const paths = calls.map((c) => c.url.split('?')[0]?.replace(/^.*\/example-ws/, ''));
		expect(paths).toEqual([
			'/work-items/WEB-3%2Fx%3Fy/',
			'/projects/p%2F1/work-items/a%2Fb/comments/',
			'/projects/p%3F2/work-items/',
			'/projects/p%233/work-items/i%2F4/comments/',
		]);
	});
});
