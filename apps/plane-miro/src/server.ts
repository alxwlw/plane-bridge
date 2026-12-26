// Adapted from apps/plane-discord/src/server.ts.
import { planeOauthCallback, planeSetupRedirect } from '@alxwlw/plane-app';
import type { Log } from '@alxwlw/plane-kit/log';

import { type Config, PLANE_SCOPES } from './config.ts';

export type ServerDeps = {
	/** POST /plane/webhook. */
	webhook: (req: Request) => Promise<Response>;
	/** GET /plane/setup and /plane/oauth/callback. */
	config: Config;
	/** GET /miro/setup and /miro/oauth/callback. */
	miroOauth: (req: Request, url: URL) => Promise<Response>;
	/** /miro/api/* (the front's API). */
	api: (req: Request, url: URL) => Promise<Response>;
	/** Pages for Miro: /miro/app, /miro/panel, /miro/card, /miro/assets/*; null → 404. */
	web: (url: URL) => Response | null;
	log: Log;
};

/** The routes of the service. */
export function createHandler(deps: ServerDeps): (req: Request) => Promise<Response> {
	const { log } = deps;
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
		if (path === '/plane/setup' || path === '/plane/oauth/callback') {
			if (req.method !== 'GET') return new Response('method not allowed', { status: 405 });
			if (path === '/plane/oauth/callback') return planeOauthCallback(url, log);
			const { planeUrl, publicUrl, tenants } = deps.config;
			return planeSetupRedirect(url, { planeUrl, publicUrl, tenants, scopes: PLANE_SCOPES });
		}
		if (path === '/miro/setup' || path === '/miro/oauth/callback')
			return guarded('miro_oauth', () => deps.miroOauth(req, url));
		if (path.startsWith('/miro/api/')) return guarded('api', () => deps.api(req, url));
		if (
			path === '/miro/app' ||
			path === '/miro/panel' ||
			path === '/miro/card' ||
			path.startsWith('/miro/assets/')
		) {
			if (req.method !== 'GET') return new Response('method not allowed', { status: 405 });
			return guarded('web', () => deps.web(url));
		}
		if (path !== '/plane/webhook') return new Response('not found', { status: 404 });
		if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
		return deps.webhook(req);
	};
}
