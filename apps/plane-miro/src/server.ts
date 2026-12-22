// Adapted from apps/plane-discord/src/server.ts.
import type { Log } from '@alxwlw/plane-kit/log';

import type { Config } from './config.ts';
import { oauthCallback, setupRedirect } from './plane/setup.ts';

export type ServerDeps = {
	/** POST /plane/webhook. */
	webhook: (req: Request) => Promise<Response>;
	/** GET /plane/setup and /plane/oauth/callback; absent → 404. */
	config?: Config;
	/** GET /miro/setup and /miro/oauth/callback; absent → 404. */
	miroOauth?: (req: Request, url: URL) => Promise<Response>;
	/** /miro/api/* (the front's API); absent → 404. */
	api?: (req: Request, url: URL) => Promise<Response>;
	/** Pages for Miro: /miro/app, /miro/panel, /miro/card, /miro/assets/*; null → 404. */
	web?: (url: URL) => Response | null;
	log: Log;
};

const ok = () => new Response('ok', { status: 200 });

/** The routes of the service. */
export function createHandler(deps: ServerDeps): (req: Request) => Promise<Response> {
	// Logging is best-effort: a throwing sink (EPIPE on stdout) must not turn a request into a failure.
	const log: Log = (entry) => {
		try {
			deps.log(entry);
		} catch {
			// nothing else to do with a broken log
		}
	};

	// A hook that throws is a 500 with no error text (it may quote a token or a request body).
	async function guarded(
		route: string,
		run: () => Promise<Response> | Response | null,
	): Promise<Response> {
		try {
			return (await run()) ?? new Response('not found', { status: 404 });
		} catch {
			log({ event: 'http.failed', level: 'error', route, reason: 'internal' });
			return new Response('internal error', { status: 500 });
		}
	}

	return async (req) => {
		const url = new URL(req.url);
		const path = url.pathname;
		if (path === '/healthz') return ok();
		if (
			deps.config !== undefined &&
			(path === '/plane/setup' || path === '/plane/oauth/callback')
		) {
			if (req.method !== 'GET') return new Response('method not allowed', { status: 405 });
			return path === '/plane/setup' ? setupRedirect(deps.config, url) : oauthCallback(url, log);
		}
		const { miroOauth, api, web } = deps;
		if (miroOauth !== undefined && (path === '/miro/setup' || path === '/miro/oauth/callback'))
			return guarded('miro_oauth', () => miroOauth(req, url));
		if (api !== undefined && path.startsWith('/miro/api/'))
			return guarded('api', () => api(req, url));
		if (
			web !== undefined &&
			(path === '/miro/app' ||
				path === '/miro/panel' ||
				path === '/miro/card' ||
				path.startsWith('/miro/assets/'))
		) {
			if (req.method !== 'GET') return new Response('method not allowed', { status: 405 });
			return guarded('web', () => web(url));
		}
		if (path !== '/plane/webhook') return new Response('not found', { status: 404 });
		if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
		return deps.webhook(req);
	};
}
