import type { Log } from '@alxwlw/plane-kit/log';

import type { Config } from './config.ts';
import { oauthCallback, setupRedirect } from './plane/setup.ts';

export type ServerDeps = {
	/** POST /plane/webhook. */
	webhook: (req: Request) => Promise<Response>;
	/** POST /discord/interactions; absent → 404. Built by createInteractionHandler, which does its own signature check. */
	interactions?: (req: Request) => Promise<Response>;
	/** GET /plane/setup and /plane/oauth/callback; absent → 404. */
	config?: Config;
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
	return async (req) => {
		const path = new URL(req.url).pathname;
		if (path === '/healthz') return ok();
		if (
			deps.config !== undefined &&
			(path === '/plane/setup' || path === '/plane/oauth/callback')
		) {
			if (req.method !== 'GET') return new Response('method not allowed', { status: 405 });
			const url = new URL(req.url);
			return path === '/plane/setup' ? setupRedirect(deps.config, url) : oauthCallback(url, log);
		}
		const interactions = path === '/discord/interactions' ? deps.interactions : undefined;
		if (path !== '/plane/webhook' && interactions === undefined)
			return new Response('not found', { status: 404 });
		if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
		if (interactions !== undefined) {
			try {
				return await interactions(req);
			} catch {
				// Discord needs a verdict, not a stack; the handler logs its own failures.
				log({ event: 'ix.rejected', level: 'error', reason: 'internal' });
				return new Response('internal error', { status: 500 });
			}
		}
		return deps.webhook(req);
	};
}
