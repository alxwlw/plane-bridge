import { describe, expect, test } from 'bun:test';

import { run } from '../scripts/probe-report.ts';

const env = {
	PLANE_HOOKS_PLANE_URL: 'https://plane.example.com',
	PLANE_HOOKS_WORKSPACE: 'example-ws',
	PLANE_HOOKS_PROBE_CLIENT_ID: 'client-one',
	PLANE_HOOKS_PROBE_CLIENT_SECRET: 'secret-one',
	PLANE_HOOKS_PROBE_INSTALLATION_ID: 'inst-one',
	PLANE_HOOKS_PROBE_COLLECTION: 'col-1',
	PLANE_HOOKS_PROBE_OTHER_CLIENT_ID: 'client-two',
	PLANE_HOOKS_PROBE_OTHER_CLIENT_SECRET: 'secret-two',
	PLANE_HOOKS_PROBE_OTHER_INSTALLATION_ID: 'inst-two',
};

/** Texts of the stub that are in no line of the probe. */
const PRIVATE = ['Secret project', 'Jane', 'Hidden task', 'secret-one', 'secret-two'];

type Page = {
	id: string;
	name: string;
	description_html: string;
	external_id: string;
	archived_at: string | null;
};
type Asked = { method: string; path: string; client?: string; body?: Record<string, unknown> };
type Reply = { status: number; body?: unknown };

/** A Plane that does what the probe hopes for, unless `instead` answers. */
function plane(instead: (asked: Asked) => Reply | 'lost' | undefined = () => undefined) {
	const asked: Asked[] = [];
	const pages = new Map<string, Page>();
	let next = 0;
	const answer = ({ method, path, client, body }: Asked, scope: string): Reply => {
		if (path === '/auth/o/token/')
			return { status: 200, body: { access_token: `${client} ${scope}`, expires_in: 36000 } };
		if (path === '/auth/o/app-installation/') return { status: 200, body: [{ app_bot: 'bot-1' }] };
		if (path === '/projects/')
			return {
				status: 200,
				body: {
					results: [
						{ id: 'p0', name: 'Secret project', is_member: false },
						{ id: 'p1', name: 'Secret project', is_member: true },
					],
				},
			};
		const item = { id: 'w1', name: 'Hidden task', last_activity_at: null, created_via: null };
		if (path === '/projects/p1/work-items/') return { status: 200, body: { results: [item] } };
		if (path === '/projects/p1/archived-work-items/')
			return { status: 200, body: { results: [{ ...item, id: 'w2' }] } };
		if (path === '/projects/p1/work-items/w1/activities/')
			return { status: 200, body: { results: [{ verb: 'created', created_via: null }] } };
		if (path === '/projects/p1/work-items/w1/comments/')
			return { status: 200, body: { results: [] } };
		if (path === '/members/')
			return {
				status: 200,
				body: [
					{ display_name: 'Jane', is_bot: false },
					{ display_name: 'Jane', is_bot: true },
				],
			};
		if (path === '/collections/col-1/')
			return { status: 200, body: { id: 'col-1', name: 'Jane', access: 1 } };
		if (path === '/collections/col-1/members/')
			return { status: 200, body: [{ id: 'm', member: 'u1' }] };
		if (path === '/collections/col-1/pages/')
			return {
				status: 200,
				body: { results: [...pages.values()].map((page) => ({ page_collection_id: 'x', page })) },
			};
		if (path === '/pages/') {
			const taken = [...pages.values()].find(
				(p) => p.external_id === body?.external_id && p.archived_at === null,
			);
			if (taken) return { status: 409, body: { id: taken.id } };
			const id = `page-${++next}`;
			const made = { ...(body as Omit<Page, 'id' | 'archived_at'>), id, archived_at: null };
			pages.set(id, made);
			return { status: 201, body: made };
		}
		const [, id = '', archive] = /^\/pages\/([^/]+)\/(archive\/)?$/.exec(path) ?? [];
		const page = pages.get(id);
		if (page === undefined) return { status: 404 };
		if (archive) {
			page.archived_at = '2027-01-04T00:00:00Z';
			return { status: 204 };
		}
		if (method === 'DELETE') {
			pages.delete(id);
			return { status: 204 };
		}
		return scope.startsWith('client-two') ? { status: 403 } : { status: 200, body: page };
	};
	const fetch = async (input: string, init: RequestInit): Promise<Response> => {
		const url = new URL(input);
		const headers = init.headers as Record<string, string>;
		const form =
			url.pathname === '/auth/o/token/' ? new URLSearchParams(init.body as string) : null;
		const basic = form ? Buffer.from(headers.Authorization!.slice(6), 'base64').toString() : '';
		const bearer = headers.Authorization?.replace('Bearer ', '') ?? '';
		const one: Asked = {
			method: init.method ?? 'GET',
			path: url.pathname.replace('/api/v1/workspaces/example-ws', ''),
			client: form ? basic.split(':')[0] : bearer.split(' ')[0],
			...(form
				? { body: { scope: form.get('scope') } }
				: typeof init.body === 'string'
					? { body: JSON.parse(init.body) as Record<string, unknown> }
					: {}),
		};
		asked.push(one);
		const scope = form ? (form.get('scope') ?? '') : bearer;
		const reply = instead(one) ?? answer(one, scope);
		if (reply === 'lost')
			throw Object.assign(new Error('Jane closed the connection'), { code: 'ECONNRESET' });
		const empty = reply.body === undefined || reply.status === 204;
		return new Response(empty ? null : JSON.stringify(reply.body), { status: reply.status });
	};
	return { asked, pages, fetch };
}

async function probe(stub = plane(), over: Record<string, string | undefined> = {}) {
	const lines: string[] = [];
	const code = await run({ ...env, ...over }, { fetch: stub.fetch, print: (l) => lines.push(l) });
	const failed = lines.filter((line) => line.startsWith('✗'));
	const line = (name: string) => lines.find((l) => l.slice(2).startsWith(`${name} — `));
	return { code, lines, failed, line, ...stub };
}

const SCOPES = [
	'projects:read',
	'projects.states:read',
	'projects.work_items:read',
	'projects.work_items.comments:read',
	'projects.work_items.activities:read',
	'workspaces.members:read',
	'wiki.pages:read',
	'wiki.pages:write',
];
const removed = (asked: Asked[]) => asked.filter((a) => a.method === 'DELETE').map((a) => a.path);

describe('probe-report', () => {
	test('a missing variable is named, and nothing is asked', async () => {
		const got = await probe(plane(), {
			PLANE_HOOKS_WORKSPACE: '',
			PLANE_HOOKS_PROBE_COLLECTION: undefined,
		});
		expect(got.code).toBe(2);
		expect(got.lines).toEqual(['missing env: PLANE_HOOKS_WORKSPACE, PLANE_HOOKS_PROBE_COLLECTION']);
		expect(got.asked).toEqual([]);
	});

	test('every row passes, no text of Plane is printed, and the pages made are removed', async () => {
		const got = await probe();
		expect(got.failed).toEqual([]);
		expect(got.code).toBe(0);
		expect(got.lines.map((l) => l.slice(2).split(' — ')[0])).toEqual([
			...SCOPES.map((scope) => `token ${scope}`),
			'token',
			'bot id',
			'projects',
			'items fields',
			'history',
			'comments',
			'members',
			'collection',
			'collection members',
			'create page',
			'same external_id again',
			'find page',
			'find archived page',
			'other bot reads the page',
			'page with 700 links',
			'cleanup',
		]);
		expect(got.line('projects')).toContain('2 listed, not a member of: 1');
		expect(got.line('items fields')).toContain(
			'list 200: last_activity_at yes, created_via yes; archived 200: last_activity_at yes, created_via yes',
		);
		expect(got.line('members')).toContain('2 members, bots: 1, is_bot: yes');
		expect(got.line('collection')).toContain('access: 1');
		expect(got.line('create page')).toContain('201, id: page-1, is_locked: true');
		expect(got.line('same external_id again')).toContain('409, id: the first');
		expect(got.line('find archived page')).toContain(
			'archive 204, found: yes, archived: yes, its external_id again: 201',
		);
		expect(got.line('other bot reads the page')).toContain('403, our bot reads it: 200');
		expect(got.line('page with 700 links')).toContain('links 700 of 700');
		expect(got.line('cleanup')).toContain('3 of 3 pages deleted');
		expect(removed(got.asked)).toEqual(['/pages/page-1/', '/pages/page-2/', '/pages/page-3/']);
		expect(got.pages.size).toBe(0);
		const text = got.lines.join('\n');
		expect(PRIVATE.filter((word) => text.includes(word))).toEqual([]);
		const tokens = got.asked.filter((a) => a.path === '/auth/o/token/');
		expect(tokens.map((a) => [a.client, a.body?.scope])).toEqual([
			...SCOPES.map((scope) => ['client-one', scope]),
			['client-one', SCOPES.join(' ')],
			['client-one', SCOPES.join(' ')],
			['client-two', 'wiki.pages:read'],
		]);
	});

	test('a refused scope is named, and the rest go on without it', async () => {
		const got = await probe(
			plane((a) =>
				a.path === '/auth/o/token/' && String(a.body?.scope).includes('activities')
					? { status: 400, body: { error: 'invalid_scope' } }
					: undefined,
			),
		);
		expect(got.failed.map((l) => l.slice(2))).toEqual([
			'token projects.work_items.activities:read — 400',
			'token — 400 with all 8 scopes, going on with 7 scopes',
		]);
		expect(got.code).toBe(1);
		expect(got.line('cleanup')).toContain('3 of 3');
		const last = got.asked
			.filter((a) => a.path === '/auth/o/token/' && a.client === 'client-one')
			.at(-1);
		expect(last?.body?.scope).toBe(SCOPES.filter((s) => !s.includes('activities')).join(' '));
	});

	test('a row without an answer fails alone, and the pages are still removed', async () => {
		const got = await probe(plane((a) => (a.path === '/members/' ? 'lost' : undefined)));
		expect(got.failed).toEqual(['✗ members — no answer (ECONNRESET)']);
		expect(got.line('page with 700 links')?.startsWith('✓')).toBe(true);
		expect(got.pages.size).toBe(0);
		expect(got.code).toBe(1);
	});

	test('what Plane should refuse and does not is a failed row', async () => {
		const got = await probe(
			plane((a) => {
				if (a.client === 'client-two' && a.method === 'GET') return { status: 200, body: {} };
				if (a.path === '/collections/col-1/' && a.method === 'GET')
					return { status: 200, body: { access: 0 } };
				return undefined;
			}),
		);
		expect(got.failed.map((l) => l.slice(2))).toEqual([
			'collection — 200, access: 0',
			'other bot reads the page — 200, our bot reads it: 200',
		]);
	});

	test('a second page for one external_id is said, and removed too', async () => {
		let n = 0;
		const stub: ReturnType<typeof plane> = plane((a) => {
			if (a.path !== '/pages/' || ++n !== 2) return undefined;
			const twin = {
				id: 'twin',
				name: '',
				description_html: '',
				external_id: '',
				archived_at: null,
			};
			stub.pages.set('twin', twin);
			return { status: 201, body: twin };
		});
		const got = await probe(stub);
		expect(got.failed.map((l) => l.slice(2))).toEqual(['same external_id again — 201, id: twin']);
		expect(removed(got.asked)).toContain('/pages/twin/');
	});

	test('a page cut short, a refused removal and a lost creation are said', async () => {
		const cut = await probe(
			plane((a) =>
				a.method === 'GET' && a.path === '/pages/page-3/'
					? {
							status: 200,
							body: { description_html: '<a href="https://example.com/browse/PRB-1/">' },
						}
					: undefined,
			),
		);
		expect(cut.failed).toHaveLength(1);
		expect(cut.line('page with 700 links')).toContain('links 1 of 700');

		const kept = await probe(
			plane((a) =>
				a.method === 'DELETE' && a.path === '/pages/page-2/' ? { status: 403 } : undefined,
			),
		);
		expect(kept.lines).toContain('LEFT: page page-2 (DELETE 403)');
		expect(kept.line('cleanup')).toContain('2 of 3 pages deleted');
		expect(kept.code).toBe(1);

		const lost = await probe(plane((a) => (a.path === '/pages/' ? 'lost' : undefined)));
		expect(lost.lines).toContain(
			'a page may be left: look in the collection for «Report probe» and remove it by hand',
		);
		expect(lost.line('create page')).toBe('✗ create page — no answer (ECONNRESET)');
		expect(lost.line('cleanup')).toContain('0 of 0');
	});
});
