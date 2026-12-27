#!/usr/bin/env bun
// One-off probe of what the weekly report asks of Plane, on a temporary Plane App and a collection made for it. It needs
// real credentials, so it is run by hand. It prints «✓/✗ row — detail» lines with statuses, counts, ids of the pages it
// made and names of fields, never a title, a name or a text of Plane. It removes the pages it made and nothing else.
import { botTokenAuth, type Fetch, type PlaneAuth, PlaneAuthError } from '@alxwlw/plane-app';
import {
	path,
	PlaneApiError,
	type PlaneHttp,
	planeHttp,
	type PlanePath,
} from '@alxwlw/plane-app/http';
import { SlidingWindow } from '@alxwlw/plane-kit/rate';
import { isRecord } from '@alxwlw/plane-kit/record';

import { REPORT_SCOPES, ReportClient } from '../src/report/client.ts';

export const USAGE = `usage: bun scripts/probe-report.ts

env:
  PLANE_HOOKS_PLANE_URL                      Plane base URL, e.g. https://plane.example.com
  PLANE_HOOKS_WORKSPACE                      slug of the workspace
  PLANE_HOOKS_PROBE_CLIENT_ID                a temporary Plane App with the scopes of the report
  PLANE_HOOKS_PROBE_CLIENT_SECRET
  PLANE_HOOKS_PROBE_INSTALLATION_ID
  PLANE_HOOKS_PROBE_COLLECTION               id of a private collection its bot can edit
  PLANE_HOOKS_PROBE_OTHER_CLIENT_ID          a second temporary app, whose bot is not in the collection
  PLANE_HOOKS_PROBE_OTHER_CLIENT_SECRET
  PLANE_HOOKS_PROBE_OTHER_INSTALLATION_ID

exit codes: 0 every row passed, 1 a row failed, 2 missing env.`;

const NAMES = [
	'PLANE_HOOKS_PLANE_URL',
	'PLANE_HOOKS_WORKSPACE',
	'PLANE_HOOKS_PROBE_CLIENT_ID',
	'PLANE_HOOKS_PROBE_CLIENT_SECRET',
	'PLANE_HOOKS_PROBE_INSTALLATION_ID',
	'PLANE_HOOKS_PROBE_COLLECTION',
	'PLANE_HOOKS_PROBE_OTHER_CLIENT_ID',
	'PLANE_HOOKS_PROBE_OTHER_CLIENT_SECRET',
	'PLANE_HOOKS_PROBE_OTHER_INSTALLATION_ID',
] as const;
type Env = Record<(typeof NAMES)[number], string>;

export type Deps = { fetch: Fetch; print: (line: string) => void };

const LINKS = 700;
const ITEM_FIELDS = ['last_activity_at', 'created_via'];
/** Every refusal is read, not thrown. */
const REFUSALS = Array.from({ length: 200 }, (_, i) => 400 + i);

type Answer = { status: number; body: unknown };
type Call = (
	method: string,
	route: PlanePath,
	opts?: { query?: Record<string, string>; body?: unknown; base?: 'origin' },
) => Promise<Answer>;

const rowsOf = (body: unknown): Record<string, unknown>[] => {
	const rows = isRecord(body) ? body.results : body;
	return Array.isArray(rows) ? rows.filter(isRecord) : [];
};
const fieldOf = (body: unknown, name: string): unknown => (isRecord(body) ? body[name] : undefined);
const idIn = (body: unknown): string | null => {
	const id = fieldOf(body, 'id');
	return typeof id === 'string' && id !== '' ? id : null;
};
const yes = (value: boolean) => (value ? 'yes' : 'no');
const keys = (row: unknown) => (isRecord(row) ? Object.keys(row).toSorted().join(',') : 'none');
/** The message of an error may hold a text of Plane: only its kind is printed. */
const failure = (error: unknown): string => {
	if (error instanceof PlaneApiError) return `no answer (${error.reason ?? error.status})`;
	if (error instanceof PlaneAuthError) return `token ${error.status}`;
	return error instanceof Error ? error.name : 'error';
};

export async function run(
	env: Record<string, string | undefined>,
	{ fetch, print }: Deps,
): Promise<number> {
	const missing = NAMES.filter((name) => !env[name]);
	if (missing.length > 0) {
		print(`missing env: ${missing.join(', ')}`);
		return 2;
	}
	const set = env as Env;
	let failed = 0;
	const row = (name: string, ok: boolean, detail: string) => {
		if (!ok) failed++;
		print(`${ok ? '✓' : '✗'} ${name} — ${detail}`);
	};
	/** Runs one row; a throw is its ✗ line, and the next row still runs. */
	const guard = async (name: string, check: () => Promise<void>) => {
		try {
			await check();
		} catch (error) {
			row(name, false, failure(error));
		}
	};

	const authOf = (other: '' | 'OTHER_', scopes: readonly string[]) =>
		botTokenAuth({
			planeUrl: set.PLANE_HOOKS_PLANE_URL,
			clientId: set[`PLANE_HOOKS_PROBE_${other}CLIENT_ID`],
			clientSecret: set[`PLANE_HOOKS_PROBE_${other}CLIENT_SECRET`],
			appInstallationId: set[`PLANE_HOOKS_PROBE_${other}INSTALLATION_ID`],
			scopes,
			fetch,
		});
	const limiter = new SlidingWindow({ max: 300, windowMs: 60_000 });
	const httpOf = (auth: PlaneAuth): PlaneHttp =>
		planeHttp({
			planeUrl: set.PLANE_HOOKS_PLANE_URL,
			workspace: set.PLANE_HOOKS_WORKSPACE,
			auth,
			fetch,
			limiter,
			// A page of hundreds of links takes Plane long.
			timeoutMs: 60_000,
		});
	const callOf =
		(http: PlaneHttp): Call =>
		(method, route, opts) =>
			http.request(method, route, { ...opts, allowed: REFUSALS });

	/** The status of a token request with `scopes`. */
	const tokenOf = async (scopes: readonly string[]): Promise<number> => {
		try {
			await authOf('', scopes).headers();
			return 200;
		} catch (error) {
			if (!(error instanceof PlaneAuthError)) throw error;
			return error.status;
		}
	};
	const granted: string[] = [];
	for (const scope of REPORT_SCOPES)
		await guard(`token ${scope}`, async () => {
			const status = await tokenOf([scope]);
			if (status === 200) granted.push(scope);
			row(`token ${scope}`, status === 200, String(status));
		});
	let scopes: readonly string[] = REPORT_SCOPES;
	await guard('token', async () => {
		const status = await tokenOf(REPORT_SCOPES);
		if (status !== 200) scopes = granted;
		const then = status === 200 ? '' : `, going on with ${granted.length} scopes`;
		row('token', status === 200, `${status} with all ${REPORT_SCOPES.length} scopes${then}`);
	});

	const http = httpOf(authOf('', scopes));
	const call = callOf(http);
	const client = new ReportClient(http, set.PLANE_HOOKS_PROBE_INSTALLATION_ID);
	const collection = set.PLANE_HOOKS_PROBE_COLLECTION;
	/** The pages this run made: nothing else is removed. */
	const made: string[] = [];
	const stamp = new Date().toISOString();
	const title = `Report probe ${stamp}`;
	const externalId = `report-probe:${stamp}`;

	const create = async (name: string, external: string, html: string): Promise<Answer> => {
		let answer: Answer;
		try {
			answer = await call('POST', path`/pages/`, {
				body: {
					name,
					description_html: html,
					collection_id: collection,
					is_locked: true,
					external_source: 'plane-hooks',
					external_id: external,
				},
			});
		} catch (error) {
			print('a page may be left: look in the collection for «Report probe» and remove it by hand');
			throw error;
		}
		const id = idIn(answer.body);
		if (answer.status < 300 && id !== null) made.push(id);
		return answer;
	};
	const sample = [
		'<h2>Totals</h2>',
		'<table><tbody><tr><th>Project</th><th>Closed</th></tr><tr><td>PRB</td><td>2</td></tr></tbody></table>',
		'<h3>Closed</h3>',
		'<ul><li><a href="https://example.com/browse/PRB-1/">PRB-1</a></li></ul>',
	].join('');

	try {
		await guard('bot id', async () => {
			const { status, body } = await call('GET', path`/auth/o/app-installation/`, {
				query: { id: set.PLANE_HOOKS_PROBE_INSTALLATION_ID },
				base: 'origin',
			});
			const answered = Array.isArray(body) ? body[0] : body;
			const bot = typeof fieldOf(answered, 'app_bot') === 'string';
			row('bot id', status === 200 && bot, `${status}, app_bot: ${yes(bot)}`);
		});

		let projects: Record<string, unknown>[] = [];
		await guard('projects', async () => {
			projects = await http.listAll(path`/projects/`);
			const member = projects.filter((p) => p.is_member === false).length;
			const known = projects.some((p) => 'is_member' in p);
			row(
				'projects',
				projects.length > 0,
				`200, ${projects.length} listed, not a member of: ${known ? member : 'no is_member field'}`,
			);
		});

		/** The work item whose history and comments are read. */
		let picked: { project: string; item: string } | undefined;
		await guard('items fields', async () => {
			const said: string[] = [];
			let ok = true;
			for (const [list, route] of [
				['list', 'work-items'],
				['archived', 'archived-work-items'],
			] as const) {
				let found = `${list}: no row in any project`;
				let whole = false;
				for (const project of projects) {
					const id = idIn(project);
					if (id === null || project.is_member === false || project.archived_at) continue;
					const at =
						route === 'work-items'
							? path`/projects/${id}/work-items/`
							: path`/projects/${id}/archived-work-items/`;
					const { status, body } = await call('GET', at, {
						query: { fields: `id,${ITEM_FIELDS.join(',')}`, per_page: '1' },
					});
					const [first] = rowsOf(body);
					if (status !== 200) found = `${list} ${status}`;
					if (first === undefined) continue;
					const has = ITEM_FIELDS.map((name) => `${name} ${yes(name in first)}`);
					found = `${list} ${status}: ${has.join(', ')}`;
					whole = ITEM_FIELDS.every((name) => name in first);
					const item = idIn(first);
					if (item !== null) picked ??= { project: id, item };
					break;
				}
				ok &&= whole;
				said.push(found);
			}
			row('items fields', ok, said.join('; '));
		});

		for (const [name, route] of [
			['history', 'activities'],
			['comments', 'comments'],
		] as const)
			await guard(name, async () => {
				if (picked === undefined) return row(name, false, 'no work item to ask about');
				const { project, item } = picked;
				const at =
					route === 'activities'
						? path`/projects/${project}/work-items/${item}/activities/`
						: path`/projects/${project}/work-items/${item}/comments/`;
				const { status, body } = await call('GET', at);
				const rows = rowsOf(body);
				const marked = rows.filter((r) => 'created_via' in r).length;
				row(
					name,
					status === 200,
					`${status}, ${rows.length} records, with created_via: ${marked}, fields: ${keys(rows[0])}`,
				);
			});

		await guard('members', async () => {
			const { status, body } = await call('GET', path`/members/`);
			const rows = rowsOf(body);
			const bots = rows.filter((m) => m.is_bot === true).length;
			const marked = rows.length > 0 && rows.every((m) => 'is_bot' in m);
			row(
				'members',
				status === 200 && marked,
				`${status}, ${rows.length} members, bots: ${bots}, is_bot: ${yes(marked)}`,
			);
		});

		await guard('collection', async () => {
			const { status, body } = await call('GET', path`/collections/${collection}/`);
			const access = fieldOf(body, 'access');
			const closed = typeof access === 'number' && access !== 0;
			row(
				'collection',
				status === 200 && closed,
				`${status}, access: ${typeof access === 'number' ? access : 'none'}`,
			);
		});

		await guard('collection members', async () => {
			const { status, body } = await call('GET', path`/collections/${collection}/members/`);
			const rows = rowsOf(body);
			const named = rows.length > 0 && rows.every((m) => typeof m.member === 'string');
			row(
				'collection members',
				status === 200 && named,
				`${status}, ${rows.length} members, fields: ${keys(rows[0])}`,
			);
		});

		let first: string | null = null;
		await guard('create page', async () => {
			const { status, body } = await create(title, externalId, sample);
			first = status < 300 ? idIn(body) : null;
			const locked = fieldOf(body, 'is_locked');
			row(
				'create page',
				status === 201 && locked === true,
				`${status}, id: ${first ?? 'none'}, is_locked: ${String(locked)}`,
			);
		});

		await guard('same external_id again', async () => {
			const { status, body } = await create(title, externalId, sample);
			const id = idIn(body);
			const which = id === null ? 'none' : id === first ? 'the first' : id;
			row('same external_id again', status === 409 && id === first, `${status}, id: ${which}`);
		});

		/** Whether the client finds the first page, and how a row of the list looks. */
		const look = async () => {
			const found = await client.findPages(collection, externalId, title);
			const { body } = await call('GET', path`/collections/${collection}/pages/`);
			const [one] = rowsOf(body);
			const page = fieldOf(one, 'page');
			return {
				mine: found.find((p) => p.id === first),
				shape: `row: ${keys(one)}, page: ${keys(page)}`,
			};
		};

		await guard('find page', async () => {
			if (first === null) return row('find page', false, 'no page');
			const { mine, shape } = await look();
			row('find page', mine !== undefined, `found: ${yes(mine !== undefined)}; ${shape}`);
		});

		// Read while the page is open: an archived one may be refused to anybody. Said after the rows of the search.
		let other: { ok: boolean; detail: string } = { ok: false, detail: 'no page' };
		if (first !== null)
			try {
				const at = path`/pages/${first}/`;
				const own = await call('GET', at);
				const theirs = await callOf(httpOf(authOf('OTHER_', ['wiki.pages:read'])))('GET', at);
				other = {
					ok: own.status === 200 && (theirs.status === 403 || theirs.status === 404),
					detail: `${theirs.status}, our bot reads it: ${own.status}`,
				};
			} catch (error) {
				other = { ok: false, detail: failure(error) };
			}

		await guard('find archived page', async () => {
			if (first === null) return row('find archived page', false, 'no page');
			const archive = await call('POST', path`/pages/${first}/archive/`);
			const { mine } = await look();
			// Whether an archived page still holds its external_id.
			const again = await create(title, externalId, sample);
			row(
				'find archived page',
				mine?.archived === true,
				`archive ${archive.status}, found: ${yes(mine !== undefined)}, archived: ${yes(mine?.archived === true)}, its external_id again: ${again.status}`,
			);
		});

		row('other bot reads the page', other.ok, other.detail);

		await guard('page with 700 links', async () => {
			const links = Array.from(
				{ length: LINKS },
				(_, i) => `<li><a href="https://example.com/browse/PRB-${i + 1}/">PRB-${i + 1}</a></li>`,
			);
			const html = `<ul>${links.join('')}</ul>`;
			const posted = await create(`${title} links`, `${externalId}:links`, html);
			const id = idIn(posted.body);
			if (posted.status >= 300 || id === null)
				return row('page with 700 links', false, String(posted.status));
			const { status, body } = await call('GET', path`/pages/${id}/`);
			const read = fieldOf(body, 'description_html');
			const text = typeof read === 'string' ? read : '';
			const kept = new Set(text.match(/\/browse\/PRB-\d+\//g)).size;
			row(
				'page with 700 links',
				kept === LINKS,
				`${posted.status}, read ${status}: ${text.length} of ${html.length} characters, links ${kept} of ${LINKS}`,
			);
		});
	} finally {
		let deleted = 0;
		for (const id of made)
			try {
				// Plane deletes an archived page only; one archived already may refuse to be archived again.
				await call('POST', path`/pages/${id}/archive/`);
				const { status } = await call('DELETE', path`/pages/${id}/`);
				if (status >= 300) print(`LEFT: page ${id} (DELETE ${status})`);
				else deleted++;
			} catch (error) {
				print(`LEFT: page ${id} (${failure(error)})`);
			}
		row('cleanup', deleted === made.length, `${deleted} of ${made.length} pages deleted`);
	}
	return failed === 0 ? 0 : 1;
}

if (import.meta.main)
	process.exit(
		await run(process.env, {
			fetch: (input, init) => fetch(input, init),
			print: (line) => console.log(line),
		}),
	);
