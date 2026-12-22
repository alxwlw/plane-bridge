// Adapted from apps/plane-miro/src/server.ts.
import { planeOauthCallback, planeSetupRedirect } from '@alxwlw/plane-app';
import { readBounded } from '@alxwlw/plane-kit/body';
import type { Log } from '@alxwlw/plane-kit/log';

import { agentKeyOk, parseAgentRun, readKeyOk } from './access.ts';
import { type Config, PLANE_SCOPES, type TenantConfig } from './config.ts';
import type { AgentRunIn } from './contract.ts';
import { buildGraph, buildSnapshot } from './graph.ts';
import { graphPage, planeBlock } from './page.ts';
import type { Store } from './store.ts';
import { createWeb, type WebAssets } from './web.ts';

export const MAX_RUN_BODY = 1024 * 1024;

export type ServerDeps = {
	config: Config;
	store: Store;
	log: Log;
	now: () => number;
	/** POST /plane/webhook. */
	webhook: (req: Request) => Promise<Response>;
	assets: WebAssets;
	/** true = a new run, false = a runId seen before. */
	acceptRun: (tenant: string, run: AgentRunIn) => Promise<boolean>;
};

const ok = () => new Response('ok', { status: 200 });

const json = (body: unknown, status: number, headers: Record<string, string> = {}): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: {
			'content-type': 'application/json; charset=utf-8',
			'x-content-type-options': 'nosniff',
			...headers,
		},
	});
const unauthorized = () => json({ error: 'unauthorized' }, 401);
const badRequest = (detail: string) => json({ error: 'bad_request', detail }, 400);

const TENANT_ROUTE =
	/^\/t\/([a-z][a-z0-9]{0,15})\/(graph|graph\.json|plane-block\.html|snapshot\.json|agent-runs)$/;

const text = (body: string, status: number): Response =>
	new Response(body, {
		status,
		headers: { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' },
	});

/** The routes of the service. */
export function createHandler(deps: ServerDeps): (req: Request) => Promise<Response> {
	const { config, store, now } = deps;
	// Logging is best-effort: a throwing sink (EPIPE on stdout) must not turn a request into a failure.
	const log: Log = (entry) => {
		try {
			deps.log(entry);
		} catch {
			// nothing else to do with a broken log
		}
	};
	/** GET /plane/setup?tenant=<id> → 302 to the Plane consent screen; unknown tenant → 404. */
	function setup(url: URL): Response {
		const tenant = config.tenants.get(url.searchParams.get('tenant') ?? '');
		if (tenant === undefined) return text('not found', 404);
		return planeSetupRedirect({
			planeUrl: config.planeUrl,
			publicUrl: config.publicUrl,
			clientId: tenant.clientId,
			scopes: PLANE_SCOPES,
		});
	}

	const web = createWeb(deps.assets);

	/** Only failures are logged, by route and tenant: never the query string nor headers (they carry keys). */
	async function guarded(
		route: string,
		tenant: string,
		run: () => Promise<Response> | Response,
	): Promise<Response> {
		try {
			return await run();
		} catch {
			log({ event: 'http.failed', level: 'error', route, tenant, reason: 'internal' });
			return text('internal error', 500);
		}
	}

	function graph(tenant: TenantConfig, name: string): Response {
		const k = encodeURIComponent(tenant.readKey);
		const dataPath = `/t/${tenant.id}/graph.json?k=${k}`;
		const nowDate = new Date(now());
		if (name === 'graph.json') {
			const body = buildGraph(store.copy(tenant.id), {
				webUrl: config.planeWebUrl,
				workspaceSlug: tenant.workspaceSlug,
				areaPrefix: tenant.areaPrefix,
				locale: tenant.locale,
				lastRun: store.lastRun(tenant.id),
				now: nowDate,
			});
			return json(body, 200, { 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
		}
		const html = (body: string, extra: Record<string, string> = {}) =>
			new Response(body, {
				status: 200,
				headers: {
					'content-type': 'text/html; charset=utf-8',
					'cache-control': 'no-store',
					'referrer-policy': 'no-referrer',
					'x-content-type-options': 'nosniff',
					...extra,
				},
			});
		if (name === 'graph')
			return html(
				graphPage({ scriptUrl: '/assets/graph.js', dataUrl: dataPath, locale: tenant.locale }),
			);
		return html(
			planeBlock({
				scriptUrl: `${config.publicUrl}/assets/graph.js`,
				dataUrl: `${config.publicUrl}${dataPath}`,
			}),
			{ 'content-disposition': 'attachment; filename="plane-graph.html"' },
		);
	}

	function snapshot(tenant: TenantConfig): Response {
		const body = buildSnapshot(store.copy(tenant.id), {
			workspaceSlug: tenant.workspaceSlug,
			lastRun: store.lastRun(tenant.id),
			rejected: store.rejected(tenant.id),
			now: new Date(now()),
		});
		return json(body, 200, { 'cache-control': 'no-store' });
	}

	async function agentRun(tenant: TenantConfig, req: Request): Promise<Response> {
		const bytes = await readBounded(req, MAX_RUN_BODY);
		if (bytes === null) return badRequest('body');
		let body: unknown;
		try {
			body = JSON.parse(new TextDecoder().decode(bytes));
		} catch {
			return badRequest('body');
		}
		const run = parseAgentRun(body);
		if ('error' in run) return badRequest(run.error);
		return json({ ok: true }, (await deps.acceptRun(tenant.id, run)) ? 201 : 200);
	}

	/** /t/<tenant>/<name>: unknown tenant → 404, wrong method → 405, wrong or missing key → 401. */
	function tenantRoute(
		tenantId: string,
		name: string,
		req: Request,
		url: URL,
	): Promise<Response> | Response {
		const tenant = config.tenants.get(tenantId);
		if (tenant === undefined) return text('not found', 404);
		const post = name === 'agent-runs';
		if (req.method !== (post ? 'POST' : 'GET')) return text('method not allowed', 405);
		const agent = post || name === 'snapshot.json';
		if (!(agent ? agentKeyOk(tenant, req) : readKeyOk(tenant, url))) return unauthorized();
		return guarded(name, tenant.id, () =>
			post ? agentRun(tenant, req) : agent ? snapshot(tenant) : graph(tenant, name),
		);
	}

	return async (req) => {
		const url = new URL(req.url);
		const path = url.pathname;
		if (path === '/healthz') return ok();
		const asset = web(url);
		if (asset !== null) {
			if (req.method !== 'GET') return text('method not allowed', 405);
			return asset;
		}
		const route = TENANT_ROUTE.exec(path);
		if (route !== null) {
			const res = await tenantRoute(route[1] as string, route[2] as string, req, url);
			// A Plane block (Origin null) must see 401/404 of graph.json, not a CORS error.
			if (route[2] === 'graph.json') {
				res.headers.set('access-control-allow-origin', '*');
				res.headers.set('cache-control', 'no-store');
			}
			return res;
		}
		if (path === '/plane/setup' || path === '/plane/oauth/callback') {
			if (req.method !== 'GET') return text('method not allowed', 405);
			return path === '/plane/setup' ? setup(url) : planeOauthCallback(url, log);
		}
		if (path !== '/plane/webhook') return text('not found', 404);
		if (req.method !== 'POST') return text('method not allowed', 405);
		return deps.webhook(req);
	};
}
