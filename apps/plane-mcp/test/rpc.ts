/** A JSON-RPC answer as the tests read it; `message` is null for an empty body. */
export type RpcAnswer = {
	status: number;
	contentType: string | null;
	message: {
		result?: Record<string, unknown>;
		error?: { code: number; message: string };
	} | null;
};

export type Target = ((req: Request) => Promise<Response>) | { port: number };

/** What a 2025-era client sends with every POST. */
export const MCP_HEADERS: Readonly<Record<string, string>> = {
	'Content-Type': 'application/json',
	Accept: 'application/json, text/event-stream',
	'MCP-Protocol-Version': '2025-06-18',
};

/** POSTs `body` (an object is JSON-encoded) to `/mcp` of a handler or a port, with `Host: plane-mcp` unless `headers` says otherwise. */
export async function post(
	target: Target,
	body: unknown,
	headers: Record<string, string | null> = {},
): Promise<RpcAnswer> {
	const merged: Record<string, string> = { ...MCP_HEADERS, Host: 'plane-mcp' };
	for (const [name, value] of Object.entries(headers)) {
		if (value === null) delete merged[name];
		else merged[name] = value;
	}
	const init = {
		method: 'POST',
		headers: merged,
		body: typeof body === 'string' ? body : JSON.stringify(body),
	};
	const res =
		typeof target === 'function'
			? await target(new Request('http://plane-mcp/mcp', init))
			: await fetch(`http://127.0.0.1:${target.port}/mcp`, init);
	return {
		status: res.status,
		contentType: res.headers.get('content-type'),
		message: parse(await res.text()),
	};
}

/** A JSON body, or the first `data:` line of an SSE stream. */
function parse(text: string): RpcAnswer['message'] {
	const data = text.split('\n').find((line) => line.startsWith('data:'));
	const json = data === undefined ? text : data.slice('data:'.length);
	return json.trim() === '' ? null : (JSON.parse(json) as RpcAnswer['message']);
}

let nextId = 1;

export function rpc(
	target: Target,
	method: string,
	params?: unknown,
	headers?: Record<string, string | null>,
): Promise<RpcAnswer> {
	return post(
		target,
		{ jsonrpc: '2.0', id: nextId++, method, ...(params === undefined ? {} : { params }) },
		headers,
	);
}

export type ToolAnswer = { status: number; isError: boolean; text: string };

/** `tools/call`: the text of the first content block and the `isError` flag (false when absent). */
export async function callTool(
	target: Target,
	name: string,
	args: Record<string, unknown> = {},
	headers?: Record<string, string | null>,
): Promise<ToolAnswer> {
	const answer = await rpc(target, 'tools/call', { name, arguments: args }, headers);
	const result = answer.message?.result;
	if (result === undefined) throw new Error(`no result: ${JSON.stringify(answer)}`);
	const content = result.content as { type: string; text: string }[];
	return { status: answer.status, isError: result.isError === true, text: content[0]?.text ?? '' };
}
