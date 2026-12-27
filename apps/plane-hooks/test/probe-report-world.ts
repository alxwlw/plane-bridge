// The stand-in of Plane the tests of probe-report share.
import { run } from '../scripts/probe-report.ts';

export const env = {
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
export const PRIVATE = ['Secret project', 'Jane', 'Hidden task', 'secret-one', 'secret-two'];

type Page = {
	id: string;
	name: string;
	description_html: string;
	external_id: string;
	access?: number;
	archived_at: string | null;
};
export type Asked = {
	method: string;
	path: string;
	client?: string;
	query: Record<string, string>;
	body?: Record<string, unknown>;
};
export type Reply = { status: number; body?: unknown };

/** A Plane that does what the probe hopes for, unless `instead` answers. */
export function plane(instead: (asked: Asked) => Reply | 'lost' | undefined = () => undefined) {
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

export async function probe(stub = plane(), over: Record<string, string | undefined> = {}) {
	const lines: string[] = [];
	const code = await run({ ...env, ...over }, { fetch: stub.fetch, print: (l) => lines.push(l) });
	const failed = lines.filter((line) => line.startsWith('✗'));
	const line = (name: string) => lines.find((l) => l.slice(2).startsWith(`${name} — `));
	return { code, lines, failed, line, ...stub };
}

export const SCOPES = [
	'projects:read',
	'projects.states:read',
	'projects.work_items:read',
	'projects.work_items.comments:read',
	'projects.work_items.activities:read',
	'workspaces.members:read',
	'wiki.pages:read',
	'wiki.pages:write',
];
export const removed = (asked: Asked[]) =>
	asked.filter((a) => a.method === 'DELETE').map((a) => a.path);

export const reply = (status: number, body?: unknown) => ({ status, body });
