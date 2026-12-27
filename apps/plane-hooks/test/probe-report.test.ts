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
	access?: number;
	archived_at: string | null;
};
type Asked = {
	method: string;
	path: string;
	client?: string;
	query: Record<string, string>;
	body?: Record<string, unknown>;
};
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
			return scope.startsWith('client-two')
				? { status: 404 }
				: { status: 200, body: { id: 'col-1', name: 'Jane', access: 1, owned_by_id: 'u1' } };
		if (path === '/collections/col-1/members/')
			return { status: 200, body: [{ id: 'm', member: 'u1' }] };
		if (path === '/pages/' && method === 'GET') {
			const results = [...pages.values()].map((page) => {
				const { external_id: _mark, description_html: _html, ...shown } = page;
				return shown;
			});
			// The list is that of the workspace: others come first.
			const others = ['o1', 'o2'].map((id) => ({ id, collection_id: 'else', name: 'Jane' }));
			return { status: 200, body: { results: [...others, ...results] } };
		}
		if (path === '/pages/') {
			const id = `page-${++next}`;
			const made = {
				access: 1,
				...(body as Omit<Page, 'id' | 'archived_at'>),
				id,
				archived_at: null,
			};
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
		return scope.startsWith('client-two') ? { status: 404 } : { status: 200, body: page };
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
			query: Object.fromEntries(url.searchParams),
			...(form
				? {
						body: {
							scope: form.get('scope'),
							secret: basic.split(':')[1],
							installation: form.get('app_installation_id'),
						},
					}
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
	test('every missing variable is named, one alone too, and nothing is asked', async () => {
		const none = await probe(
			plane(),
			Object.fromEntries(Object.keys(env).map((name) => [name, undefined])),
		);
		expect(none.code).toBe(2);
		expect(none.lines).toEqual([`missing env: ${Object.keys(env).join(', ')}`]);
		const one = await probe(plane(), { PLANE_HOOKS_PROBE_COLLECTION: '' });
		expect([one.code, one.lines]).toEqual([2, ['missing env: PLANE_HOOKS_PROBE_COLLECTION']]);
		expect([...none.asked, ...one.asked]).toEqual([]);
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
		expect(got.lines.slice(9)).toEqual([
			'✓ bot id — 200, app_bot: yes',
			'✓ projects — 200, 2 listed, not a member of: 1',
			'✓ items fields — list 200: last_activity_at yes, created_via yes; archived 200: last_activity_at yes, created_via yes',
			'✓ history — 200, 1 records, with created_via: 1, fields: created_via,verb',
			'✓ comments — 200, 0 records, with created_via: 0, fields: none',
			'✓ members — 200, 2 members, bots: 1, is_bot: yes',
			'✓ collection — 200, access: 1, owned_by_id is our bot: no',
			'✓ collection members — 200, 1 members, fields: id,member',
			'✓ create page — 201, id: page-1, is_locked: true, access: 1',
			'✓ same external_id again — 201, id: page-2',
			'✓ find page — found: yes; fields: access,archived_at,collection_id,external_source,id,is_locked,name',
			'✓ find archived page — archive 204, found: yes, archived: yes',
			'✓ other bot reads the page — page 404, collection 404, our bot reads it: 200',
			'✓ page with 700 links — 201, read 200: 45993 of 45993 characters, links 700 of 700',
			'✓ cleanup — 3 of 3 pages deleted',
		]);
		expect(got.lines.slice(0, 9)).toEqual([
			...SCOPES.map((scope) => `✓ token ${scope} — 200`),
			'✓ token — 200 with all 8 scopes',
		]);
		const requests = got.asked.filter((a) => a.path !== '/auth/o/token/');
		expect(requests.map((a) => [a.method, a.path])).toEqual([
			['GET', '/auth/o/app-installation/'],
			['GET', '/projects/'],
			['GET', '/projects/p1/work-items/'],
			['GET', '/projects/p1/archived-work-items/'],
			['GET', '/projects/p1/work-items/w1/activities/'],
			['GET', '/projects/p1/work-items/w1/comments/'],
			['GET', '/members/'],
			['GET', '/collections/col-1/'],
			['GET', '/collections/col-1/members/'],
			['POST', '/pages/'],
			['POST', '/pages/'],
			['GET', '/pages/'],
			['GET', '/pages/'],
			['GET', '/pages/page-1/'],
			['GET', '/pages/page-1/'],
			['GET', '/collections/col-1/'],
			['POST', '/pages/page-1/archive/'],
			['GET', '/pages/'],
			['GET', '/pages/'],
			['POST', '/pages/'],
			['GET', '/pages/page-3/'],
			['POST', '/pages/page-1/archive/'],
			['DELETE', '/pages/page-1/'],
			['POST', '/pages/page-2/archive/'],
			['DELETE', '/pages/page-2/'],
			['POST', '/pages/page-3/archive/'],
			['DELETE', '/pages/page-3/'],
		]);
		expect(requests[0]?.query).toEqual({ id: 'inst-one' });
		const fields = { fields: 'id,last_activity_at,created_via', per_page: '1' };
		expect([requests[2]?.query, requests[3]?.query]).toEqual([fields, fields]);
		const posted = requests
			.filter((a) => a.path === '/pages/' && a.method === 'POST')
			.map((a) => a.body!);
		const [title, external] = [String(posted[0]?.name), String(posted[0]?.external_id)];
		const stamp = title.replace('Report probe ', '');
		expect(new Date(stamp).toISOString()).toBe(stamp);
		expect(external).toBe(`report-probe:${stamp}`);
		const sent = {
			collection_id: 'col-1',
			is_locked: true,
			external_source: 'plane-hooks',
		};
		const sample =
			'<h2>Totals</h2><table><tbody><tr><th>Project</th><th>Closed</th></tr><tr><td>PRB</td><td>2</td></tr></tbody></table><h3>Closed</h3><ul><li><a href="https://example.com/browse/PRB-1/">PRB-1</a></li></ul>';
		expect(posted.slice(0, 2)).toEqual(
			Array.from({ length: 2 }, () => ({
				...sent,
				name: title,
				external_id: external,
				description_html: sample,
			})),
		);
		expect(posted[2]).toMatchObject({
			...sent,
			name: `${title} links`,
			external_id: `${external}:links`,
		});
		expect(posted).toHaveLength(3);
		expect(String(posted[2]?.description_html).slice(0, 70)).toBe(
			'<ul><li><a href="https://example.com/browse/PRB-1/">PRB-1</a></li><li>',
		);
		const text = got.lines.join('\n');
		expect(PRIVATE.filter((word) => text.includes(word))).toEqual([]);
		const tokens = got.asked.filter((a) => a.path === '/auth/o/token/');
		expect(
			new Set(tokens.map((a) => [a.client, a.body?.secret, a.body?.installation].join(' '))),
		).toEqual(new Set(['client-one secret-one inst-one', 'client-two secret-two inst-two']));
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
			'collection — 200, access: 0, owned_by_id: none',
			'other bot reads the page — page 200, collection 200, our bot reads it: 200',
		]);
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
		expect(lost.line('cleanup')).toBe('✗ cleanup — 0 of 0 pages deleted, 3 may be left');
	});

	const page =
		(path: string, method = 'GET') =>
		(a: Asked) =>
			a.path === path && a.method === method;
	const reply = (status: number, body?: unknown) => ({ status, body });
	const listed = (...results: unknown[]) => reply(200, { results });
	const PROJECTS = '/projects/';
	const LIST = '/projects/p1/work-items/';
	const ARCHIVED = '/projects/p1/archived-work-items/';
	const whole = { id: 'w1', last_activity_at: null, created_via: null };
	const HISTORY = '/projects/p1/work-items/w1/activities/';
	const CASES: Array<[string, (a: Asked) => boolean, Reply, string]> = [
		[
			'no app_bot',
			page('/auth/o/app-installation/'),
			reply(200, [{}]),
			'bot id — 200, app_bot: no',
		],
		[
			'the installation refused',
			page('/auth/o/app-installation/'),
			reply(403, { app_bot: 'b' }),
			'bot id — 403, app_bot: yes',
		],
		[
			'two projects without the bot',
			page(PROJECTS),
			listed({ id: 'p1' }, { id: 'a', is_member: false }, { id: 'b', is_member: false }),
			'✓projects — 200, 3 listed, not a member of: 2',
		],
		[
			'one project',
			page(PROJECTS),
			listed({ id: 'p1', is_member: true }),
			'✓projects — 200, 1 listed, not a member of: 0',
		],
		['no list of projects', page(PROJECTS), reply(200, 'x'), 'projects — Error'],
		[
			'no project',
			page(PROJECTS),
			listed(),
			'projects — 200, 0 listed, not a member of: no is_member field',
		],
		[
			'a list without a field',
			page(LIST),
			listed({ id: 'w1', created_via: null }),
			'items fields — list 200: last_activity_at no, created_via yes; archived 200: last_activity_at yes, created_via yes',
		],
		[
			'an empty archive',
			page(ARCHIVED),
			listed(),
			'items fields — list 200: last_activity_at yes, created_via yes; archived: no row in any project',
		],
		[
			'a refused archive',
			page(ARCHIVED),
			reply(403),
			'items fields — list 200: last_activity_at yes, created_via yes; archived 403',
		],
		[
			'history refused',
			page(HISTORY),
			reply(403),
			'history — 403, 0 records, with created_via: 0, fields: none',
		],
		[
			'history unmarked',
			page(HISTORY),
			listed({ verb: 'x' }, null, { created_via: null }),
			'✓history — 200, 2 records, with created_via: 1, fields: verb',
		],
		[
			'no members',
			page('/members/'),
			reply(200, []),
			'members — 200, 0 members, bots: 0, is_bot: no',
		],
		[
			'one unmarked member',
			page('/members/'),
			reply(200, [{ is_bot: false }, {}]),
			'members — 200, 2 members, bots: 0, is_bot: no',
		],
		[
			'members refused',
			page('/members/'),
			reply(403, [{ is_bot: true }]),
			'members — 403, 1 members, bots: 1, is_bot: yes',
		],
		[
			'a collection without access',
			page('/collections/col-1/'),
			reply(200, { owned_by_id: 'u' }),
			'collection — 200, access: none, owned_by_id is our bot: no',
		],
		[
			'a collection refused',
			page('/collections/col-1/'),
			reply(403, { access: 1, owned_by_id: 'u' }),
			'collection — 403, access: 1, owned_by_id is our bot: no',
		],
		[
			'no collection member',
			page('/collections/col-1/members/'),
			reply(200, []),
			'collection members — 200, 0 members, fields: none',
		],
		[
			'a member without an id',
			page('/collections/col-1/members/'),
			reply(200, [{ member: 'u' }, { id: 'x' }]),
			'collection members — 200, 2 members, fields: member',
		],
		[
			'collection members refused',
			page('/collections/col-1/members/'),
			reply(403, [{ member: 'u' }]),
			'collection members — 403, 1 members, fields: member',
		],
	];
	for (const [name, when, answer, said] of CASES)
		test(`a row says what Plane did: ${name}`, async () => {
			const got = await probe(plane((a) => (when(a) ? answer : undefined)));
			// `✓`: a row that passes all the same.
			const line = said.startsWith('✓') ? `✓ ${said.slice(1)}` : `✗ ${said}`;
			expect(got.lines).toContain(line);
		});

	test('the work item is taken from a project the bot is in and that is not archived', async () => {
		const got = await probe(
			plane((a) => {
				if (a.path === PROJECTS)
					return listed(
						{ name: 'no id' },
						{ id: 7 },
						{ id: '' },
						{ id: 'gone', archived_at: '2026-12-01' },
						{ id: 'closed', is_member: false },
						{ id: 'empty' },
						{ id: 'p1' },
					);
				if (a.path.startsWith('/projects/empty/')) return listed();
				return a.path === LIST ? listed(whole) : undefined;
			}),
		);
		expect(got.failed).toEqual([]);
		const asked = got.asked.map((a) => a.path).filter((path) => /^\/projects\/.+/.test(path));
		expect([...new Set(asked.map((path) => path.split('/')[2]))]).toEqual(['empty', 'p1']);
	});

	test('without a work item the history and the comments are not asked about', async () => {
		const got = await probe(
			plane((a) => (a.path === LIST || a.path === ARCHIVED ? listed() : undefined)),
		);
		expect(got.failed.map((l) => l.slice(2))).toEqual([
			'items fields — list: no row in any project; archived: no row in any project',
			'history — no work item to ask about',
			'comments — no work item to ask about',
		]);
	});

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

	test('what the other bot, the search and the archive answer is said', async () => {
		const blind = await probe(
			plane((a) =>
				a.client === 'client-one' && a.path === '/pages/page-1/' && a.method === 'GET'
					? reply(403)
					: undefined,
			),
		);
		expect(blind.line('other bot reads the page')).toBe(
			'✗ other bot reads the page — page 404, collection 404, our bot reads it: 403',
		);
		const dropped = await probe(
			plane((a) => (a.client === 'client-two' && a.method === 'GET' ? 'lost' : undefined)),
		);
		expect(dropped.line('other bot reads the page')).toBe(
			'✗ other bot reads the page — no answer (ECONNRESET)',
		);
		const unlisted = await probe(
			plane((a) => (a.path === '/pages/' && a.method === 'GET' ? listed() : undefined)),
		);
		expect(unlisted.line('find page')).toBe('✗ find page — found: no; fields: none');
		expect(unlisted.line('find archived page')).toContain('found: no, archived: no');
		const kept = await probe(
			plane((a) => (a.path === '/pages/page-1/archive/' ? reply(403) : undefined)),
		);
		expect(kept.line('find archived page')).toContain(
			'✗ find archived page — archive 403, found: yes, archived: no',
		);
	});

	test('with every token refused each row says so, and a text that is not Plane’s is named by its kind', async () => {
		const got = await probe(plane((a) => (a.path === '/auth/o/token/' ? reply(401) : undefined)));
		expect(got.line('token')).toBe('✗ token — 401 with all 8 scopes, going on with 0 scopes');
		expect(got.line('bot id')).toBe('✗ bot id — token 401');
		expect(got.code).toBe(1);
		const said: string[] = [];
		const broken = await run(env, {
			fetch: (input, init) =>
				input.endsWith('/members/') || input.includes('/members/?')
					? Promise.resolve(new Response('Jane', { status: 200 }))
					: plane().fetch(input, init),
			print: (line) => said.push(line),
		});
		expect(broken).toBe(1);
		expect(said).toContain('✗ members — Error');
		expect(said.join()).not.toContain('Jane');
	});

	test('a page refused at its removal by the status 300 is left, and so is one whose removal gets no answer', async () => {
		const moved = await probe(
			plane((a) => (a.method === 'DELETE' && a.path === '/pages/page-1/' ? reply(400) : undefined)),
		);
		expect(moved.lines).toContain('LEFT: page page-1 (DELETE 400)');
		const lost = await probe(
			plane((a) => (a.method === 'DELETE' && a.path === '/pages/page-1/' ? 'lost' : undefined)),
		);
		expect(lost.lines).toContain('LEFT: page page-1 (no answer (ECONNRESET))');
		expect(lost.line('cleanup')).toContain('2 of 3');
	});

	test('a bot outside the collection is told 404 for the page and for the collection', async () => {
		for (const [path, status, said] of [
			['/pages/page-1/', 403, 'page 403, collection 404'],
			['/pages/page-1/', 200, 'page 200, collection 404'],
			['/collections/col-1/', 403, 'page 404, collection 403'],
			['/collections/col-1/', 200, 'page 404, collection 200'],
		] as const) {
			const got = await probe(
				plane((a) => (a.client === 'client-two' && a.path === path ? { status } : undefined)),
			);
			expect(got.failed.map((l) => l.slice(2))).toEqual([
				`other bot reads the page — ${said}, our bot reads it: 200`,
			]);
		}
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

	test('a status Plane should not answer is named', async () => {
		const got = await probe(plane((a) => (a.path === '/members/' ? { status: 302 } : undefined)));
		expect(got.line('members')).toBe('✗ members — no answer (status 302)');
	});

	test('with the whole token given, a scope refused alone is still asked for', async () => {
		const got = await probe(
			plane((a) =>
				a.path === '/auth/o/token/' && a.body?.scope === 'wiki.pages:write'
					? { status: 400 }
					: undefined,
			),
		);
		const tokens = got.asked.filter(
			(a) => a.path === '/auth/o/token/' && a.client === 'client-one',
		);
		expect(tokens.at(-1)?.body?.scope).toBe(SCOPES.join(' '));
	});

	test('without the list of projects no work item is looked for', async () => {
		const got = await probe(plane((a) => (a.path === '/projects/' ? 'lost' : undefined)));
		expect(got.line('items fields')).toBe(
			'✗ items fields — list: no row in any project; archived: no row in any project',
		);
	});

	test('a repeated external_id passes as a second page, and anything else fails', async () => {
		for (const [status, body, said] of [
			[409, { id: 'page-1' }, '409, id: the first'],
			[200, { id: 'other' }, '200, id: other'],
			[201, { id: 'page-1' }, '201, id: the first'],
			[201, {}, '201, id: none'],
		] as const) {
			let n = 0;
			const got = await probe(
				plane((a) =>
					a.path === '/pages/' && a.method === 'POST' && ++n === 2 ? { status, body } : undefined,
				),
			);
			expect(got.line('same external_id again')).toBe(`✗ same external_id again — ${said}`);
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
