#!/usr/bin/env bun
// Contract probe for the Plane App API calls plane-discord relies on (design §10).
// It needs real credentials, so the owner runs it. Prints «✓/✗ row — detail» lines; never a
// secret, a whole token, or the text of a comment or description (comment-get writes to a file).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { workItemUrl } from '@alxwlw/plane-kit/links';

export const DEFAULT_SCOPES = [
	'projects:read',
	'projects.work_items:read',
	'projects.work_items:write',
	'projects.work_items.comments:read',
	'projects.work_items.comments:write',
	'projects.states:read',
	'projects.members:read',
	'projects.modules:read',
	'workspaces.members:read',
	'agents.runs:read',
	'agents.runs:write',
	'agents.run_activities:read',
	'agents.run_activities:write',
];

/** What the `intake` subcommand asks for beside them. */
export const INTAKE_SCOPES = ['projects.intakes:read', 'projects.intakes:write'];

export const USAGE = `usage: bun scripts/probe-plane-app.ts [--keep]
       bun scripts/probe-plane-app.ts intake
       bun scripts/probe-plane-app.ts run-reply <runId>
       bun scripts/probe-plane-app.ts comment-get <projectId> <workItemId> <commentId> <outFile>
       bun scripts/probe-plane-app.ts --verify <captureDir> <SECRET_ENV_NAME>...
       bun scripts/probe-plane-app.ts --help

env (probe rows, intake, run-reply, comment-get):
  PROBE_PLANE_URL, PROBE_WORKSPACE (slug)
  PROBE_PLANE_WEB_URL                    optional, the address work-item links use; default PROBE_PLANE_URL
  PROBE_PROJECT_ID                       project for the throwaway work item (rows, intake)
  PROBE_CLIENT_ID, PROBE_CLIENT_SECRET, PROBE_INSTALLATION_ID   (the app is the only mode)
  PROBE_SCOPES                           optional, space-separated; default is the plan's 13 scopes,
                                         for intake also projects.intakes:read and projects.intakes:write
rows: token, installation, bot-write, browse-url, modules, webhook-status, rate, cleanup
rows of intake: token, create, read, comment, decline, after decline, cleanup. It files one request into the Intake of
  the project, declines it and deletes it; the token is asked with the scopes, and each must be granted.
--keep keeps the throwaway work item.
--verify reads <n>-<sha8>.json + .bin pairs written by scripts/capture.ts and prints, per pair,
  the x-plane-event, the family (v1 | v2 | agent_run | unknown) and which of the named env
  variables (each holds a candidate signing secret) reproduces the HMAC-SHA256 signature.
exit codes: 0 all rows match, 1 a row failed, 2 missing env or arguments.`;

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

// ---------------------------------------------------------------- token

export type TokenAttempt = {
	variant: 'without scope' | 'with scope';
	status: number;
	error?: string;
};
export type TokenResult = {
	attempts: TokenAttempt[];
	token?: string;
	variant?: TokenAttempt['variant'];
	expiresIn?: unknown;
	/** The scopes the answer says it granted. */
	scope?: string;
};

/** The `error` field of an OAuth error body, nothing else from it. */
function errorField(body: unknown): string | undefined {
	if (body !== null && typeof body === 'object' && 'error' in body) {
		const e = (body as { error: unknown }).error;
		if (typeof e === 'string') return e.slice(0, 80);
	}
	return undefined;
}

async function parseBody(res: Response): Promise<unknown> {
	const text = await res.text();
	try {
		return text ? JSON.parse(text) : null;
	} catch {
		return text;
	}
}

/**
 * Plane v3.3.0 authorize-app rejects a request without `scope` (invalid_scope), so the token
 * request is tried without `scope` first and, when refused, with the scope list.
 */
export async function requestToken(
	fetchFn: Fetch,
	url: string,
	creds: { clientId: string; clientSecret: string; installationId: string },
	scopes: string[],
	variants: readonly TokenAttempt['variant'][] = ['without scope', 'with scope'],
): Promise<TokenResult> {
	const result: TokenResult = { attempts: [] };
	const basic = Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString('base64');
	for (const variant of variants) {
		const form = new URLSearchParams({
			grant_type: 'client_credentials',
			app_installation_id: creds.installationId,
		});
		if (variant === 'with scope') form.set('scope', scopes.join(' '));
		const res = await fetchFn(`${url}/auth/o/token/`, {
			method: 'POST',
			headers: {
				Authorization: `Basic ${basic}`,
				'Content-Type': 'application/x-www-form-urlencoded',
			},
			body: form,
			signal: AbortSignal.timeout(10_000),
		});
		const body = await parseBody(res);
		const token =
			res.ok && body !== null && typeof body === 'object'
				? (body as { access_token?: unknown }).access_token
				: undefined;
		if (typeof token === 'string' && token !== '') {
			result.attempts.push({ variant, status: res.status });
			result.token = token;
			result.variant = variant;
			result.expiresIn = (body as { expires_in?: unknown }).expires_in;
			const { scope } = body as { scope?: unknown };
			if (typeof scope === 'string') result.scope = scope;
			return result;
		}
		result.attempts.push({
			variant,
			status: res.status,
			error: errorField(body) ?? (res.ok ? 'no access_token' : undefined),
		});
	}
	return result;
}

// ---------------------------------------------------------------- verify

export type Family = 'v1' | 'v2' | 'agent_run' | 'unknown';

export function familyOf(raw: string): Family {
	let body: unknown;
	try {
		body = JSON.parse(raw);
	} catch {
		return 'unknown';
	}
	if (body === null || typeof body !== 'object') return 'unknown';
	const o = body as Record<string, unknown>;
	if (typeof o.type === 'string' && o.type.startsWith('agent_run')) return 'agent_run';
	if ('agent_run' in o) return 'agent_run';
	if (o.version === 'v2') return 'v2';
	if ('event' in o && 'action' in o) return 'v1';
	return 'unknown';
}

export type VerifyRow = {
	name: string;
	method: string;
	path: string;
	event: string;
	family: Family;
	/** Names of the env variables whose secret reproduces the signature. */
	matched: string[];
	signature: 'absent' | 'present';
};

function hmacHex(secret: string, body: Uint8Array): string {
	return createHmac('sha256', secret).update(body).digest('hex');
}

function sameHex(a: string, b: string): boolean {
	const x = Buffer.from(a);
	const y = Buffer.from(b);
	return x.length === y.length && timingSafeEqual(x, y);
}

/** One row per `<n>-<sha8>.json` that has a sibling `.bin`, ordered by n. */
export function verifyDir(dir: string, secrets: { name: string; value: string }[]): VerifyRow[] {
	const rows: { n: number; row: VerifyRow }[] = [];
	for (const file of readdirSync(dir)) {
		const m = /^(\d+)-([0-9a-f]{8})\.json$/.exec(file);
		if (!m) continue;
		const base = file.slice(0, -'.json'.length);
		if (!existsSync(join(dir, `${base}.bin`))) continue;
		const meta = JSON.parse(readFileSync(join(dir, file), 'utf8')) as {
			method?: string;
			path?: string;
			headers?: Record<string, string>;
		};
		const bytes = readFileSync(join(dir, `${base}.bin`));
		const sig = (meta.headers?.['x-plane-signature'] ?? '').replace(/^sha256=/, '').toLowerCase();
		rows.push({
			n: Number(m[1]),
			row: {
				name: base,
				method: meta.method ?? '?',
				path: meta.path ?? '?',
				event: meta.headers?.['x-plane-event'] ?? '-',
				family: familyOf(bytes.toString('utf8')),
				signature: sig === '' ? 'absent' : 'present',
				matched:
					sig === ''
						? []
						: secrets.filter((s) => sameHex(sig, hmacHex(s.value, bytes))).map((s) => s.name),
			},
		});
	}
	return rows.sort((a, b) => a.n - b.n).map((r) => r.row);
}

export function formatVerifyRow(r: VerifyRow): string {
	const sig =
		r.signature === 'absent'
			? 'no signature'
			: r.matched.length > 0
				? `signature matched: ${r.matched.join(', ')}`
				: 'signature matched no secret';
	return `${r.matched.length > 0 ? '✓' : '·'} ${r.name} ${r.method} ${r.path} event=${r.event} family=${r.family} — ${sig}`;
}

// ---------------------------------------------------------------- live rows

type Reply = { status: number; body: any; headers: Headers };
type Env = Record<string, string | undefined>;

class Probe {
	failed = 0;
	auth: Record<string, string> = {};
	constructor(
		readonly url: string,
		readonly slug: string,
		readonly fetchFn: Fetch,
		readonly webUrl: string = url,
	) {}

	get base(): string {
		return `${this.url}/api/v1/workspaces/${this.slug}`;
	}

	async call(method: string, url: string, body?: unknown): Promise<Reply> {
		const res = await this.fetchFn(url, {
			method,
			headers: { ...this.auth, 'Content-Type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(10_000),
		});
		return { status: res.status, body: await parseBody(res), headers: res.headers };
	}

	row(name: string, ok: boolean, detail: string): void {
		if (!ok) this.failed++;
		console.log(`${ok ? '✓' : '✗'} ${name} — ${detail}`);
	}

	/** Runs one row; a throw becomes one ✗ line so the next row still runs. */
	async guard(name: string, run: () => Promise<void>): Promise<void> {
		try {
			await run();
		} catch (err) {
			this.row(name, false, thrown(err));
		}
	}
}

function rowsOf(body: any): any[] {
	if (Array.isArray(body)) return body;
	if (Array.isArray(body?.results)) return body.results;
	return [];
}

const shape = (body: any): string =>
	Array.isArray(body) ? 'array' : Array.isArray(body?.results) ? 'page' : typeof body;

const thrown = (err: unknown): string =>
	err instanceof Error ? `${err.name}: ${err.message}` : String(err);

const keysOf = (o: unknown): string =>
	o !== null && typeof o === 'object' ? Object.keys(o).sort().join(',') : typeof o;

const prefix = (token: string): string => `${token.slice(0, 6)}…`;

type Creds = { clientId: string; clientSecret: string; installationId: string };

function credsFromEnv(env: Env): { creds: Creds } | string[] {
	const app = ['PROBE_CLIENT_ID', 'PROBE_CLIENT_SECRET', 'PROBE_INSTALLATION_ID'];
	const missing = app.filter((n) => !env[n]);
	if (missing.length > 0) return missing;
	return {
		creds: {
			clientId: env.PROBE_CLIENT_ID as string,
			clientSecret: env.PROBE_CLIENT_SECRET as string,
			installationId: env.PROBE_INSTALLATION_ID as string,
		},
	};
}

function scopesFromEnv(env: Env, defaults: string[]): string[] {
	const given = (env.PROBE_SCOPES ?? '').split(/[\s,]+/).filter(Boolean);
	return given.length > 0 ? given : defaults;
}

/** Which of the asked scopes the token answer names; `ok` when none is missing, or it names none at all. */
function grant(asked: readonly string[], scope: string | undefined): { ok: boolean; said: string } {
	if (scope === undefined) return { ok: true, said: 'the answer names no scopes' };
	const granted = scope.split(' ');
	const missing = asked.filter((s) => !granted.includes(s));
	const said = `scopes granted ${asked.length - missing.length} of ${asked.length}`;
	return missing.length === 0
		? { ok: true, said }
		: { ok: false, said: `${said}, not granted: ${missing.join(', ')}` };
}

async function authenticate(
	p: Probe,
	c: ReturnType<typeof credsFromEnv>,
	scopes: string[],
	/** Ask with the scopes only, and hold the token to them. */
	everyScope: boolean,
): Promise<boolean> {
	if (Array.isArray(c)) return false;
	let ok = false;
	await p.guard('token', async () => {
		const r = await requestToken(
			p.fetchFn,
			p.url,
			c.creds,
			scopes,
			everyScope ? ['with scope'] : undefined,
		);
		for (const a of r.attempts) {
			console.log(`  token ${a.variant}: ${a.status}${a.error ? ` error=${a.error}` : ''}`);
		}
		ok = r.token !== undefined;
		const granted = everyScope ? grant(scopes, r.scope) : null;
		p.row(
			'token',
			ok && (granted?.ok ?? true),
			ok
				? `variant «${r.variant}» worked, prefix ${prefix(r.token as string)}, expires_in=${String(r.expiresIn)}${granted ? `, ${granted.said}` : ''}`
				: 'no variant issued a token',
		);
		if (r.token) p.auth = { Authorization: `Bearer ${r.token}` };
	});
	return ok;
}

async function liveRows(p: Probe, env: Env, creds: Creds, keep: boolean): Promise<void> {
	const projectId = env.PROBE_PROJECT_ID;
	if (!projectId) {
		p.row('env', false, 'PROBE_PROJECT_ID is not set');
		return;
	}
	const project = `${p.base}/projects/${projectId}`;
	const tag = crypto.randomUUID();
	const source = 'plane-discord-probe';
	let itemId: string | null = null;
	let botId: string | undefined;

	try {
		await p.guard('installation', async () => {
			const r = await p.call(
				'GET',
				`${p.url}/auth/o/app-installation/?${new URLSearchParams({ id: creds.installationId })}`,
			);
			const inst = Array.isArray(r.body) ? r.body[0] : r.body;
			botId = typeof inst?.app_bot === 'string' ? inst.app_bot : undefined;
			const hook = inst?.webhook;
			p.row(
				'installation',
				r.status === 200 && inst !== undefined,
				`${r.status}, workspace=${inst?.workspace ?? '—'}, slug=${inst?.workspace_detail?.slug ?? '—'}, app_bot=${botId ?? '—'}, status=${inst?.status ?? '—'}, webhook=${hook === undefined ? 'no field' : `${typeof hook}${hook !== null && typeof hook === 'object' ? ` {${keysOf(hook)}}` : ''}`}`,
			);
		});

		await p.guard('bot-write', async () => {
			const created = await p.call('POST', `${project}/work-items/`, {
				name: `plane-discord probe ${tag}`,
				priority: 'none',
				external_id: tag,
				external_source: source,
			});
			itemId = typeof created.body?.id === 'string' ? created.body.id : null;
			if (itemId === null) {
				p.row('bot-write', false, `POST /work-items/ → ${created.status}`);
				return;
			}
			const comment = await p.call('POST', `${project}/work-items/${itemId}/comments/`, {
				comment_html: '<p>plane-discord probe</p>',
				external_id: tag,
				external_source: source,
			});
			const commentId = typeof comment.body?.id === 'string' ? comment.body.id : null;
			const read =
				commentId === null
					? null
					: await p.call('GET', `${project}/work-items/${itemId}/comments/${commentId}/`);
			const actors = ['actor', 'created_by'].map((k) => {
				const v = read?.body?.[k];
				return `${k}=${v === undefined ? 'no field' : v === botId ? 'app_bot' : 'not app_bot'}`;
			});
			const members = await p.call('GET', `${project}/members/`);
			const list = rowsOf(members.body);
			const bot = list.find((m) => (m?.member?.id ?? m?.id) === botId);
			const who = bot?.member ?? bot;
			p.row(
				'bot-write',
				created.status === 201 && comment.status === 201 && read?.status === 200,
				`item ${created.status}, comment ${comment.status}, read ${read?.status ?? '—'}, ${actors.join(', ')}; ` +
					`GET /members/ ${members.status} ${shape(members.body)} (${list.length}), row keys: ${keysOf(list[0])}, ` +
					`bot in list: ${bot ? `yes, display_name=${who?.display_name ?? '—'}` : botId ? 'no' : 'app_bot unknown'}`,
			);
		});

		await p.guard('browse-url', async () => {
			const proj = await p.call('GET', `${project}/`);
			const item = itemId === null ? null : await p.call('GET', `${project}/work-items/${itemId}/`);
			const key = `${proj.body?.identifier ?? '?'}-${item?.body?.sequence_id ?? '?'}`;
			p.row(
				'browse-url',
				proj.status === 200 && item?.status === 200,
				`open and confirm: ${workItemUrl(p.webUrl, p.slug, key)}`,
			);
		});

		await p.guard('modules', async () => {
			if (itemId === null) {
				p.row('modules', false, 'no probe item');
				return;
			}
			const modules = await p.call('GET', `${project}/modules/`);
			const first = rowsOf(modules.body)[0]?.id as string | undefined;
			let added = 'no modules';
			if (first) {
				const add = await p.call('POST', `${project}/modules/${first}/module-issues/`, {
					issues: [itemId],
				});
				added = `added to module ${add.status}`;
			}
			const detail = await p.call('GET', `${project}/work-items/${itemId}/`);
			const expanded = await p.call('GET', `${project}/work-items/${itemId}/?expand=modules`);
			const viaModule = first
				? await p.call('GET', `${project}/modules/${first}/module-issues/`)
				: null;
			const listed = rowsOf(viaModule?.body).some(
				(x) => (x?.id ?? x?.issue) === itemId || x?.issue_id === itemId,
			);
			if (first) {
				await p.call('DELETE', `${project}/modules/${first}/module-issues/${itemId}/`);
			}
			p.row(
				'modules',
				modules.status === 200 && detail.status === 200,
				`${added}; GET /modules/ ${modules.status}; detail: module_ids=${Array.isArray(detail.body?.module_ids) ? `array(${detail.body.module_ids.length})` : typeof detail.body?.module_ids}; ` +
					`?expand=modules ${expanded.status}: modules=${Array.isArray(expanded.body?.modules) ? `array(${expanded.body.modules.length})` : typeof expanded.body?.modules}, module_ids=${Array.isArray(expanded.body?.module_ids) ? `array(${expanded.body.module_ids.length})` : typeof expanded.body?.module_ids}; ` +
					`GET /modules/{m}/module-issues/ ${viaModule?.status ?? '—'}, item in list: ${viaModule ? (listed ? 'yes' : 'no') : '—'}`,
			);
		});

		await p.guard('webhook-status', async () => {
			const r = await p.call('GET', `${p.base}/webhooks/`);
			const list = rowsOf(r.body);
			// Key names and is_active only: a webhook row can carry its signing secret.
			p.row(
				'webhook-status',
				r.status === 200,
				`${r.status}, ${shape(r.body)} (${list.length}), keys: ${keysOf(list[0])}, is_active: ${list.map((w) => String(w?.is_active)).join(',') || '—'}`,
			);
		});

		await p.guard('rate', async () => {
			let limited = 0;
			let firstLimited = 0;
			let last: Reply | null = null;
			const started = Date.now();
			for (let i = 1; i <= 70; i++) {
				const r = await p.call('GET', `${p.base}/projects/`);
				last = r;
				if (r.status === 429) {
					limited++;
					if (firstLimited === 0) firstLimited = i;
					const wait = r.headers.get('retry-after');
					if (wait !== null) console.log(`  rate 429 on request ${i}: Retry-After=${wait}`);
				}
			}
			const limits = [...(last?.headers ?? [])]
				.filter(([k]) => /^x-ratelimit-/i.test(k))
				.map(([k, v]) => `${k}=${v}`);
			p.row(
				'rate',
				true,
				`70 requests in ${Date.now() - started} ms, 429: ${limited}${limited ? ` (first at ${firstLimited})` : ''}, last response ${last?.status}, ${limits.join(' ') || 'no X-RateLimit-*'}`,
			);
		});
	} finally {
		if (itemId !== null && keep) {
			p.row('cleanup', true, `--keep: probe item kept, id=${itemId}`);
		} else if (itemId !== null) {
			await p.guard('cleanup', async () => {
				const del = await p.call('DELETE', `${project}/work-items/${itemId}/`);
				p.row('cleanup', del.status === 204, `DELETE → ${del.status}`);
			});
		} else {
			p.row('cleanup', true, 'nothing to delete');
		}
	}
}

// ---------------------------------------------------------------- intake rows

/** One request of its own in the Intake of the project: made, read, commented, declined and deleted. */
async function intakeRows(p: Probe, env: Env): Promise<void> {
	const projectId = env.PROBE_PROJECT_ID;
	if (!projectId) {
		p.row('env', false, 'PROBE_PROJECT_ID is not set');
		return;
	}
	const project = `${p.base}/projects/${projectId}`;
	const tag = crypto.randomUUID();
	const source = 'plane-discord-probe';
	const name = `plane-discord probe ${tag}`;
	let itemId: string | null = null;
	/** Plane said it made nothing. Without that and without an id, a request may be there. */
	let refused = false;
	let sequenceId: unknown;
	let identifier: unknown;
	const recordUrl = () => `${project}/intake-issues/${itemId}/`;
	const itemUrl = () => `${project}/work-items/${itemId}/`;
	const readRecord = async () => {
		const r = await p.call('GET', recordUrl());
		return {
			status: r.status,
			decision: r.body?.status as unknown,
			said: `record ${r.status}${r.status === 200 ? ` status=${r.body?.status}` : ''}`,
		};
	};

	/** The work item by its key; no status when the key cannot be told, and then it is not asked for. */
	const readByKey = async () => {
		identifier ??= (await p.call('GET', `${project}/`)).body?.identifier;
		const key = `${identifier ?? '?'}-${sequenceId ?? '?'}`;
		if (identifier == null || sequenceId == null)
			return { status: null, said: `by key ${key} not read` };
		const { status } = await p.call('GET', `${p.base}/work-items/${key}/`);
		return { status, said: `by key ${key} ${status}` };
	};

	try {
		await p.guard('create', async () => {
			// Said before the request: with no answer to it, this is what to look for.
			console.log(`  create: name «${name}»`);
			const r = await p.call('POST', `${project}/intake-issues/`, {
				issue: {
					name,
					description_html: '<p>plane-discord probe</p>',
					external_id: tag,
					external_source: source,
				},
			});
			itemId = typeof r.body?.issue === 'string' ? r.body.issue : null;
			if (itemId === null) {
				refused = r.status >= 400 && r.status < 500;
				p.row('create', false, `POST /intake-issues/ → ${r.status}`);
				return;
			}
			sequenceId = r.body.issue_detail?.sequence_id;
			const holders = [r.body, r.body.issue_detail];
			const external = holders.some((h) => h?.external_id === tag)
				? 'kept'
				: holders.some((h) => h !== null && typeof h === 'object' && 'external_id' in h)
					? 'dropped'
					: 'no field';
			p.row(
				'create',
				r.status === 201,
				`${r.status}, status=${r.body.status}, source=${r.body.source}, external_id: ${external}`,
			);
		});
		if (itemId === null) return;

		await p.guard('read', async () => {
			const record = await readRecord();
			const byId = await p.call('GET', itemUrl());
			const byKey = await readByKey();
			p.row(
				'read',
				record.status === 200 && byId.status === 404 && byKey.status === 200,
				`${record.said}, item by id ${byId.status}, ${byKey.said}`,
			);
		});

		await p.guard('comment', async () => {
			const r = await p.call('POST', `${itemUrl()}comments/`, {
				comment_html: '<p>plane-discord probe</p>',
				external_id: tag,
				external_source: source,
			});
			p.row('comment', r.status === 201, `POST → ${r.status}`);
		});

		await p.guard('decline', async () => {
			// A decision has a route of its own: the plain PATCH refuses `status`.
			const r = await p.call('PATCH', `${recordUrl()}status/`, { status: -1 });
			const error = errorField(r.body);
			p.row(
				'decline',
				r.status === 200,
				`PATCH → ${r.status}${r.status === 200 ? `, status=${r.body?.status}` : ''}${error ? ` error=${error}` : ''}`,
			);
		});

		await p.guard('after decline', async () => {
			const record = await readRecord();
			const byId = await p.call('GET', itemUrl());
			const byKey = await readByKey();
			p.row(
				'after decline',
				record.decision === -1 && byId.status === 404 && byKey.status === 200,
				`${record.said}, item by id ${byId.status}, ${byKey.said}`,
			);
		});
	} finally {
		if (itemId === null) {
			p.row('cleanup', refused, refused ? 'nothing to delete' : `may be left: name «${name}»`);
		} else {
			try {
				// The key has to find the item now, or its 404 after the removal shows nothing. A read that
				// fails here must not keep the request from being removed.
				const before = await readByKey().catch(() => null);
				const del = await p.call('DELETE', recordUrl());
				const record = await readRecord();
				// The record alone does not show that the work item went with it.
				const byKey = await readByKey();
				const found = before?.status === 200;
				const gone = del.status === 204 && record.status === 404 && found && byKey.status === 404;
				const unseen = found ? '' : ', the key did not find it before the removal';
				p.row(
					'cleanup',
					gone,
					`DELETE → ${del.status}, then record ${record.status}, ${byKey.said}${gone ? '' : `${unseen}, left: work item ${itemId}`}`,
				);
			} catch (err) {
				p.row('cleanup', false, `${thrown(err)}, may be left: work item ${itemId}`);
			}
		}
	}
}

// ---------------------------------------------------------------- entry point

export async function main(argv: string[], env: Env, fetchFn: Fetch = fetch): Promise<number> {
	if (argv.includes('--help') || argv.includes('-h')) {
		console.log(USAGE);
		return 0;
	}

	if (argv[0] === '--verify') {
		const [, dir, ...names] = argv;
		if (dir === undefined || names.length === 0) {
			console.error(USAGE);
			return 2;
		}
		const unset = names.filter((n) => !env[n]);
		const secrets = names.filter((n) => env[n]).map((n) => ({ name: n, value: env[n] as string }));
		if (unset.length > 0) console.log(`env not set: ${unset.join(', ')}`);
		if (secrets.length === 0) return 2;
		const rows = verifyDir(dir, secrets);
		for (const r of rows) console.log(formatVerifyRow(r));
		const signed = rows.filter((r) => r.matched.length > 0).length;
		console.log(`pairs: ${rows.length}, signature matched: ${signed}`);
		return rows.length > 0 ? 0 : 1;
	}

	const subcommand = ['run-reply', 'comment-get', 'intake'].includes(argv[0] ?? '')
		? argv[0]
		: undefined;
	const args = subcommand ? argv.slice(1) : argv.filter((a) => a !== '--keep');
	const needed = subcommand === 'comment-get' ? 4 : subcommand === 'run-reply' ? 1 : 0;
	const common = ['PROBE_PLANE_URL', 'PROBE_WORKSPACE'].filter((n) => !env[n]);
	const creds = credsFromEnv(env);
	if (common.length > 0 || Array.isArray(creds) || args.length !== needed) {
		const missing = [...common, ...(Array.isArray(creds) ? creds : [])];
		if (missing.length > 0) console.error(`missing env: ${missing.join(', ')}`);
		else console.error(USAGE);
		return 2;
	}

	const p = new Probe(
		(env.PROBE_PLANE_URL as string).replace(/\/+$/, ''),
		env.PROBE_WORKSPACE as string,
		fetchFn,
		(env.PROBE_PLANE_WEB_URL ?? '').trim().replace(/\/+$/, '') || undefined,
	);
	const intake = subcommand === 'intake';
	const scopes = scopesFromEnv(
		env,
		intake ? [...DEFAULT_SCOPES, ...INTAKE_SCOPES] : DEFAULT_SCOPES,
	);
	if (!(await authenticate(p, creds, scopes, intake))) {
		console.log('no authorization — cannot continue');
		return 1;
	}

	if (intake) {
		await intakeRows(p, env);
	} else if (subcommand === 'run-reply') {
		await p.guard('run-reply', async () => {
			const r = await p.call(
				'POST',
				`${p.base}/runs/${encodeURIComponent(args[0] as string)}/activities/`,
				{
					type: 'response',
					content: { type: 'response', body: 'plane-discord probe reply' },
				},
			);
			p.row(
				'run-reply',
				r.status >= 200 && r.status < 300,
				`${r.status}${errorField(r.body) ? ` error=${errorField(r.body)}` : ''}`,
			);
		});
	} else if (subcommand === 'comment-get') {
		const [projectId, itemId, commentId, outFile] = args as [string, string, string, string];
		await p.guard('comment-get', async () => {
			const res = await p.fetchFn(
				`${p.base}/projects/${projectId}/work-items/${itemId}/comments/${commentId}/`,
				{ headers: p.auth, signal: AbortSignal.timeout(10_000) },
			);
			const text = await res.text();
			if (res.status === 200) writeFileSync(outFile, text, { mode: 0o600 });
			p.row(
				'comment-get',
				res.status === 200,
				`${res.status}, ${text.length} bytes${res.status === 200 ? ` → ${outFile}` : ''}`,
			);
		});
	} else {
		await liveRows(p, env, creds.creds, argv.includes('--keep'));
	}
	console.log(p.failed === 0 ? 'contract confirmed' : `mismatches: ${p.failed}`);
	return p.failed === 0 ? 0 : 1;
}

if (import.meta.main) {
	process.exit(await main(process.argv.slice(2), process.env));
}
