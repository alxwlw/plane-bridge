import type { Log } from '@alxwlw/plane-kit/log';
import { createMcpHandler, hostHeaderValidationResponse } from '@modelcontextprotocol/server';

import { buildMcpServer } from './mcp.ts';
import type { ToolDeps } from './tools/common.ts';

/** The largest `/mcp` body; bigger is 413 before anything is parsed. */
export const MAX_BODY_BYTES = 1_048_576;

/** `/mcp` behind the Host check, 404 for the rest; `/healthz` is answered by the process shell before this. */
export function createHandler(opts: {
	deps: ToolDeps;
	allowedHosts: readonly string[];
	log: Log;
	/** The tool calls in flight, of all requests. */
	calls: Set<Promise<unknown>>;
}): (req: Request) => Promise<Response> {
	// Stateless: each request gets a fresh server from the factory; 2025-era clients are served too (legacy default).
	const mcp = createMcpHandler(() => buildMcpServer(opts.deps, opts.log, opts.calls), {
		maxRequestBodySize: MAX_BODY_BYTES,
	});
	const allowedHosts = [...opts.allowedHosts];
	const text = (status: number, body: string) =>
		new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

	return async (req) => {
		const { pathname } = new URL(req.url);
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
