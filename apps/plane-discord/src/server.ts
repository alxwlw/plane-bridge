import { planeOauthCallback, planeSetupRedirect } from '@alxwlw/plane-app';
import type { Log } from '@alxwlw/plane-kit/log';

import { type Config, scopesOf } from './config.ts';

export type ServerDeps = {
	/** POST /plane/webhook. */
	webhook: (req: Request) => Promise<Response>;
	/** POST /discord/interactions. Built by createInteractionHandler, which does its own signature check. */
	interactions: (req: Request) => Promise<Response>;
	/** GET /plane/setup and /plane/oauth/callback. */
	config: Config;
	log: Log;
};

/** The routes of the service; `/healthz` is answered by the process shell. */
export function createHandler(deps: ServerDeps): (req: Request) => Promise<Response> {
	const { log } = deps;
	return async (req) => {
		const path = new URL(req.url).pathname;
		if (path === '/plane/setup' || path === '/plane/oauth/callback') {
			if (req.method !== 'GET') return new Response('method not allowed', { status: 405 });
			const url = new URL(req.url);
			if (path === '/plane/oauth/callback') return planeOauthCallback(url, log);
			const { planeUrl, publicUrl, tenants } = deps.config;
			// The consent asks for the scopes of the tenant the query names; an unknown one is the 404 of the redirect.
			const tenant = tenants.find((t) => t.id === url.searchParams.get('tenant'));
			const scopes = tenant === undefined ? [] : scopesOf(tenant);
			return planeSetupRedirect(url, { planeUrl, publicUrl, tenants, scopes });
		}
		if (path !== '/plane/webhook' && path !== '/discord/interactions')
			return new Response('not found', { status: 404 });
		if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
		if (path === '/discord/interactions') {
			try {
				return await deps.interactions(req);
			} catch {
				// Discord needs a verdict, not a stack; the handler logs its own failures.
				log({ event: 'ix.rejected', level: 'error', reason: 'internal' });
				return new Response('internal error', { status: 500 });
			}
		}
		return deps.webhook(req);
	};
}
