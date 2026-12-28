import { AsyncLocalStorage } from 'node:async_hooks';

import { failure, type Log } from '@alxwlw/plane-kit/log';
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
	/** The first error of the request being served. */
	const failed = new AsyncLocalStorage<{ error?: Error }>();
	// Stateless: each request gets a fresh server from the factory; 2025-era clients are served too (legacy default).
	const mcp = createMcpHandler(() => buildMcpServer(opts.deps, opts.log, opts.calls), {
		maxRequestBodySize: MAX_BODY_BYTES,
		// Called for a request the client got wrong too: which of the two it was, the status of the answer says.
		onerror: (error) => {
			const request = failed.getStore();
			if (request) request.error ??= error;
		},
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
		const request: { error?: Error } = {};
		const res = await failed.run(request, () => mcp.fetch(req));
		// The answer is a bare 5xx: without this line nobody learns why.
		if (res.status >= 500)
			opts.log({ event: 'mcp.failed', level: 'error', ...failure(request.error) });
		return res;
	};
}
