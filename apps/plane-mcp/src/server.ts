import type { Log } from '@alxwlw/plane-kit/log';
import { createMcpHandler, hostHeaderValidationResponse } from '@modelcontextprotocol/server';

import { buildMcpServer } from './mcp.ts';
import type { ToolDeps } from './tools/common.ts';

/** The largest `/mcp` body; bigger is 413 before anything is parsed. */
export const MAX_BODY_BYTES = 1_048_576;

/** `GET /healthz`, `/mcp` behind the Host check, 404 for the rest. */
export function createHandler(opts: {
	deps: ToolDeps;
	allowedHosts: readonly string[];
	log: Log;
}): (req: Request) => Promise<Response> {
	// Stateless: each request gets a fresh server from the factory; 2025-era clients are served too (legacy default).
	const mcp = createMcpHandler(() => buildMcpServer(opts.deps, opts.log), {
		maxRequestBodySize: MAX_BODY_BYTES,
	});
	const allowedHosts = [...opts.allowedHosts];
	const text = (status: number, body: string) =>
		new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

	return async (req) => {
		const { pathname } = new URL(req.url);
		if (pathname === '/healthz' && req.method === 'GET') return text(200, 'ok');
		if (pathname !== '/mcp') return text(404, 'not found');
		// DNS rebinding guard; the Host value is never logged.
		const refused = hostHeaderValidationResponse(req, allowedHosts);
		if (refused !== undefined) {
			opts.log({ event: 'mcp.host_refused' });
			return refused;
		}
		return mcp.fetch(req);
	};
}
