import { join } from 'node:path';

import type { Fetch } from '@alxwlw/plane-app';
import type { LogEntry } from '@alxwlw/plane-kit/log';
import type { Service } from '@alxwlw/plane-kit/service';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { IDLE_TIMEOUT_S, startService } from '../src/index.ts';
import { callTool, MCP_HEADERS } from './rpc.ts';

const APP = join(import.meta.dir, '..');
const ENTRY = join(APP, 'src', 'main.ts');
const EXAMPLE_TENANTS = join(APP, 'tenants.example.json');

const ACME_INSTALL = '00000000-0000-4000-8000-000000000002';
const ACME_OWNER = '00000000-0000-4000-8000-000000000004';
const BETA_INSTALL = '00000000-0000-4000-8000-000000000006';
const BETA_OWNER = '00000000-0000-4000-8000-000000000008';
const PROJECT = '00000000-0000-4000-8000-000000000011';
const ITEM = '00000000-0000-4000-8000-000000000021';
const SCOPES =
	'projects:read projects.states:read workspaces.members:read projects.work_items:read ' +
	'projects.work_items:write projects.work_items.comments:read projects.work_items.comments:write';

const tenant = (
	id: string,
	workspace: string,
	clientId: string,
	install: string,
	owner: string,
) => ({
	id,
	workspace,
	plane: { clientId, appInstallationId: install },
	ownerId: owner,
});
const ACME = tenant('acme', 'example-ws', 'client-acme', ACME_INSTALL, ACME_OWNER);
const BETA = tenant('beta', 'beta-ws', 'client-beta', BETA_INSTALL, BETA_OWNER);
const tenantsFile = (...tenants: object[]) => JSON.stringify({ tenants });

const ENV: Record<string, string> = {
	PLANE_MCP_PLANE_URL: 'https://plane.example.com',
	PLANE_MCP_PLANE_WEB_URL: 'https://web.example.com',
	PLANE_MCP_ALLOWED_HOSTS: 'plane-mcp',
	PLANE_MCP_CONFIG: '/etc/plane-mcp/tenants.json',
	PLANE_MCP_ACME_PLANE_SECRET: 'secret-acme',
	PLANE_MCP_BETA_PLANE_SECRET: 'secret-beta',
};

type Sent = { method: string; url: string; headers: Record<string, string>; body: string };

/** Plane over a fake fetch: a token per installation, one project and one open item per workspace. */
function fakePlane() {
	const sent: Sent[] = [];
	const fetch: Fetch = (url, init) => {
		const body = typeof init.body === 'string' ? init.body : '';
		sent.push({
			method: init.method ?? 'GET',
			url,
			headers: init.headers as Record<string, string>,
			body,
		});
		if (url.endsWith('/auth/o/token/')) {
			const install = new URLSearchParams(body).get('app_installation_id');
			const token = install === BETA_INSTALL ? 'token-beta' : 'token-acme';
			return Promise.resolve(Response.json({ access_token: token, expires_in: 36_000 }));
		}
		const identifier = url.includes('/workspaces/beta-ws/') ? 'OPS' : 'WEB';
		const page = (results: unknown[]) => Response.json({ results, next_page_results: false });
		if (url.includes('/projects/?'))
			return Promise.resolve(page([{ id: PROJECT, identifier, name: 'Main', archived_at: null }]));
		if (url.includes('/work-items/?'))
			return Promise.resolve(
				page([
					{
						id: ITEM,
						name: 'Fix the login page',
						sequence_id: 31,
						project: { id: PROJECT, identifier },
						state: { name: 'Todo', group: 'unstarted' },
						priority: 'high',
						target_date: null,
					},
				]),
			);
		return Promise.resolve(new Response('not found', { status: 404 }));
	};
	return { sent, fetch };
}

const running: Service[] = [];
const listeners: { stop: (closeActive?: boolean) => void }[] = [];
afterEach(async () => {
	for (const service of running.splice(0)) await service.stop();
	for (const listener of listeners.splice(0)) listener.stop(true);
});

async function start(
	file: string,
	fetch: Fetch,
	write: (line: string) => void = () => {},
	env: Record<string, string> = ENV,
) {
	const reads: string[] = [];
	const service = await startService(env, {
		readFile: (path) => {
			reads.push(path);
			return file;
		},
		fetch,
		write,
		listenPort: 0,
	});
	running.push(service);
	return { service, reads };
}

/**
 * `plane_create_item` whose client hangs up while Plane still holds the project list; `post` answers the create.
 * Returns once the server has seen the client go. `seen` holds the log events and Plane's POST, in order.
 */
async function abandonedCreate(post: () => Response) {
	const plane = fakePlane();
	const listed = Promise.withResolvers<void>();
	const reached = Promise.withResolvers<void>();
	const gone = Promise.withResolvers<void>();
	const seen: Record<string, unknown>[] = [];
	const fetch: Fetch = async (url, init) => {
		if (url.includes('/projects/?')) {
			reached.resolve();
			await listed.promise;
		}
		if (init.method === 'POST' && url.includes('/work-items/')) {
			seen.push({ event: 'POST' });
			return post();
		}
		return plane.fetch(url, init);
	};
	const serve = Bun.serve.bind(Bun);
	const spy = spyOn(Bun, 'serve').mockImplementation(((options: Parameters<typeof serve>[0]) => {
		const handle = options.fetch as (req: Request, srv: unknown) => unknown;
		return serve({
			...options,
			fetch: (req: Request, srv: unknown) => {
				req.signal.addEventListener('abort', () => gone.resolve());
				return handle(req, srv);
			},
		} as never);
	}) as never);
	let started: Awaited<ReturnType<typeof start>>;
	try {
		started = await start(tenantsFile(ACME), fetch, (line) => seen.push(JSON.parse(line)));
	} finally {
		spy.mockRestore();
	}
	const { service } = started;
	const client = new AbortController();
	const call = globalThis
		.fetch(`http://127.0.0.1:${service.port}/mcp`, {
			method: 'POST',
			signal: client.signal,
			headers: { ...MCP_HEADERS, Host: 'plane-mcp' },
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method: 'tools/call',
				params: { name: 'plane_create_item', arguments: { project: 'WEB', title: 'x' } },
			}),
		})
		.then((res) => res.text())
		.catch(() => {});
	await reached.promise;
	client.abort();
	await Promise.all([call, gone.promise]);
	return { service, seen, listed };
}

/** Stops while the call still waits for Plane, lets Plane answer, and returns what happened after that. */
async function stopDuring({ service, seen, listed }: Awaited<ReturnType<typeof abandonedCreate>>) {
	const before = seen.length;
	const stopped = service.stop();
	// A stop that does not wait for the call is over long before this.
	const early = await Promise.race([
		stopped.then(() => 'stopped'),
		Bun.sleep(100).then(() => 'waiting'),
	]);
	listed.resolve();
	await stopped;
	return { early, after: seen.slice(before).map(({ ts: _ts, ms: _ms, ...rest }) => rest) };
}

describe('startService', () => {
	test('the service wires auth, scopes and the Plane API', async () => {
		const plane = fakePlane();
		const lines: string[] = [];
		// PORT names a port already taken: listenPort wins over it.
		const busy = Bun.listen({ hostname: '0.0.0.0', port: 0, socket: { data() {} } });
		listeners.push(busy);
		const { service, reads } = await start(
			tenantsFile(ACME),
			plane.fetch,
			(line) => lines.push(line),
			{ ...ENV, PORT: String(busy.port) },
		);
		expect(service.port).not.toBe(busy.port);
		expect(reads).toEqual(['/etc/plane-mcp/tenants.json']);

		const projects = await callTool({ port: service.port }, 'plane_projects');
		expect(projects.isError).toBe(false);
		expect(JSON.parse(projects.text)).toEqual({
			projects: [{ workspace: 'acme', identifier: 'WEB', name: 'Main' }],
		});
		expect(plane.sent.map((s) => `${s.method} ${s.url}`)).toEqual([
			'POST https://plane.example.com/auth/o/token/',
			'GET https://plane.example.com/api/v1/workspaces/example-ws/projects/?per_page=100',
		]);
		const [token, list] = plane.sent;
		expect(Object.fromEntries(new URLSearchParams(token?.body))).toEqual({
			grant_type: 'client_credentials',
			app_installation_id: ACME_INSTALL,
			scope: SCOPES,
		});
		expect(token?.headers.Authorization).toBe(`Basic ${btoa('client-acme:secret-acme')}`);
		expect(list?.headers.Authorization).toBe('Bearer token-acme');

		// The owner's items, with links on the web address, not the API one.
		const mine = await callTool({ port: service.port }, 'plane_my_items');
		expect(JSON.parse(mine.text)).toMatchObject({
			items: [{ key: 'WEB-31', url: 'https://web.example.com/example-ws/browse/WEB-31/' }],
		});
		const query = new URL(plane.sent[2]?.url ?? '').searchParams.get('pql');
		expect(query).toBe(`assignee = "${ACME_OWNER}" AND stateGroup IN openStates()`);

		const entries = lines.map((line) => JSON.parse(line) as LogEntry & { ts: string });
		expect(entries.find((e) => e.event === 'listening')).toEqual({
			ts: expect.any(String),
			event: 'listening',
			port: service.port,
			tenants: [{ id: 'acme', workspace: 'example-ws' }],
		});
		expect(entries.filter((e) => e.event === 'tool').map((e) => [e.tool, e.ok])).toEqual([
			['plane_projects', true],
			['plane_my_items', true],
		]);
	});

	test('each tenant gets its own token and workspace', async () => {
		const plane = fakePlane();
		const lines: string[] = [];
		const { service } = await start(tenantsFile(ACME, BETA), plane.fetch, (line) =>
			lines.push(line),
		);
		expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({
			event: 'listening',
			tenants: [
				{ id: 'acme', workspace: 'example-ws' },
				{ id: 'beta', workspace: 'beta-ws' },
			],
		});
		const answer = await callTool({ port: service.port }, 'plane_projects');
		expect(JSON.parse(answer.text)).toEqual({
			projects: [
				{ workspace: 'acme', identifier: 'WEB', name: 'Main' },
				{ workspace: 'beta', identifier: 'OPS', name: 'Main' },
			],
		});
		const tokens = plane.sent.filter((s) => s.url.endsWith('/auth/o/token/'));
		expect(
			tokens
				.map((s) => [
					s.headers.Authorization,
					new URLSearchParams(s.body).get('app_installation_id'),
				])
				.sort(),
		).toEqual([
			[`Basic ${btoa('client-acme:secret-acme')}`, ACME_INSTALL],
			[`Basic ${btoa('client-beta:secret-beta')}`, BETA_INSTALL],
		]);
		const lists = plane.sent.filter((s) => s.method === 'GET');
		expect(lists.map((s) => [s.url, s.headers.Authorization]).sort()).toEqual([
			[
				'https://plane.example.com/api/v1/workspaces/beta-ws/projects/?per_page=100',
				'Bearer token-beta',
			],
			[
				'https://plane.example.com/api/v1/workspaces/example-ws/projects/?per_page=100',
				'Bearer token-acme',
			],
		]);
	});

	test('each tenant has its own window of 50 Plane requests a minute', async () => {
		const plane = fakePlane();
		// The window's clock stands still unless it sleeps; a sleep moves it on at once.
		let clock = 1_000;
		const sleeps: number[] = [];
		const service = await startService(ENV, {
			readFile: () => tenantsFile(ACME, BETA),
			fetch: plane.fetch,
			write: () => {},
			listenPort: 0,
			rateClock: {
				now: () => clock,
				sleep: (ms) => {
					sleeps.push(ms);
					clock += ms;
					return Promise.resolve();
				},
			},
		});
		running.push(service);
		const target = { port: service.port };
		// plane_my_items reaches Plane on every call: the client caches projects, not open items.
		const myItems = async (workspace: string) =>
			(await callTool(target, 'plane_my_items', { workspace })).isError;
		const gets = (slug: string) =>
			plane.sent.filter((s) => s.method === 'GET' && s.url.includes(`/workspaces/${slug}/`)).length;

		for (let call = 0; call < 50; call++) expect(await myItems('acme')).toBe(false);
		expect([gets('example-ws'), sleeps]).toEqual([50, []]);
		// Beta's first request does not wait on acme's full window.
		expect(await myItems('beta')).toBe(false);
		expect([gets('beta-ws'), sleeps]).toEqual([1, []]);
		// Acme's 51st waits for its first request to leave the minute.
		expect(await myItems('acme')).toBe(false);
		expect([gets('example-ws'), sleeps]).toEqual([51, [60_000]]);
	});

	test('stop lets a call in flight finish and refuses new connections', async () => {
		const plane = fakePlane();
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let reached: () => void = () => {};
		const inside = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const slow: Fetch = async (url, init) => {
			reached();
			await gate;
			return plane.fetch(url, init);
		};
		const service = await startService(ENV, {
			readFile: () => tenantsFile(ACME),
			fetch: slow,
			listenPort: 0,
			write: () => {},
		});
		const call = callTool({ port: service.port }, 'plane_projects');
		await inside;
		const stopped = service.stop();
		release();
		expect((await call).isError).toBe(false);
		await stopped;
		const after = await fetch(`http://127.0.0.1:${service.port}/healthz`).then(
			() => 'answered',
			() => 'refused',
		);
		expect(after).toBe('refused');
	});

	test('a call that outlives the limit does not hold the stop', async () => {
		const plane = fakePlane();
		const answered = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		// Plane does not answer until the stop is over.
		const hanging: Fetch = async (url, init) => {
			reached.resolve();
			await answered.promise;
			return plane.fetch(url, init);
		};
		const lines: string[] = [];
		const service = await startService(ENV, {
			readFile: () => tenantsFile(ACME),
			fetch: hanging,
			write: (line) => lines.push(line),
			listenPort: 0,
			drainMs: 20,
		});
		const call = callTool({ port: service.port }, 'plane_projects');
		await reached.promise;
		const outcome = await Promise.race([
			service.stop().then(() => 'stopped'),
			Bun.sleep(1_000).then(() => 'held'),
		]);
		const last: unknown = JSON.parse(lines.at(-1) ?? '{}');
		// Lets the call end before the assertions, so that nothing outlives the test.
		answered.resolve();
		await call;
		expect(outcome).toBe('stopped');
		expect(last).toEqual({
			ts: expect.any(String),
			event: 'stopped',
			level: 'warn',
			drained: false,
		});
	});

	test('a stop waits for a tool call whose client has gone', async () => {
		const call = await abandonedCreate(() =>
			Response.json({ id: ITEM, sequence_id: 32 }, { status: 201 }),
		);
		expect(await stopDuring(call)).toEqual({
			early: 'waiting',
			after: [
				{ event: 'POST' },
				{ event: 'tool', tool: 'plane_create_item', ok: true },
				{ event: 'stopped', drained: true },
			],
		});
	});

	test('a call that fails after its client has gone does not make the stop reject', async () => {
		const call = await abandonedCreate(() => new Response('broken', { status: 500 }));
		expect(await stopDuring(call)).toEqual({
			early: 'waiting',
			after: [
				{ event: 'POST' },
				{ event: 'tool', tool: 'plane_create_item', ok: false },
				{ event: 'stopped', drained: true },
			],
		});
	});

	test('a bad config is a rejection, not a throw', async () => {
		let started: Promise<Service> | undefined;
		expect(() => {
			started = startService({}, { readFile: () => '{}', write: () => {} });
		}).not.toThrow();
		const outcome = await started?.then(
			() => 'started',
			(err: unknown) => String(err),
		);
		expect(outcome).toBe(
			'Error: plane-mcp: missing env PLANE_MCP_PLANE_URL, PLANE_MCP_ALLOWED_HOSTS; ' +
				'tenants file must be an object {"tenants": [...]}',
		);
	});

	test('without listenPort the service listens on PORT of the env it was given', async () => {
		const port = freePort();
		const lines: string[] = [];
		// Not the runner's own environment: Bun.serve would read PORT there by itself.
		const service = await startService(
			{ ...ENV, PORT: String(port) },
			{
				readFile: () => tenantsFile(ACME),
				fetch: fakePlane().fetch,
				write: (line) => lines.push(line),
			},
		);
		running.push(service);
		expect(service.port).toBe(port);
		// 127.0.0.1 is not an allowed host: the container health check calls the service by its own address.
		expect(await (await fetch(`http://127.0.0.1:${port}/healthz`)).text()).toBe('ok');
		expect(lines.map((line) => (JSON.parse(line) as LogEntry).event)).toEqual(['listening']);
	});

	test('a broken log does not break the service or a tool call', async () => {
		const plane = fakePlane();
		const { service } = await start(tenantsFile(ACME), plane.fetch, () => {
			throw new Error('EPIPE');
		});
		const answer = await callTool({ port: service.port }, 'plane_projects');
		expect(answer.isError).toBe(false);
		expect(JSON.parse(answer.text)).toEqual({
			projects: [{ workspace: 'acme', identifier: 'WEB', name: 'Main' }],
		});
	});
});

// The real entry point in a child process.
function freePort(): number {
	const probe = Bun.serve({ port: 0, fetch: () => new Response('') });
	const port = probe.port as number;
	void probe.stop(true);
	return port;
}

function spawn(env: Record<string, string>) {
	// process.execPath is the bun running this test: no PATH lookup, no shim that needs its own HOME.
	return Bun.spawn([process.execPath, '--no-orphans', ENTRY], {
		cwd: APP,
		env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
		stdout: 'pipe',
		stderr: 'pipe',
	});
}

/** Reads the child's stdout until a line contains `needle`; returns everything read. */
async function untilLine(proc: ReturnType<typeof spawn>, needle: string): Promise<string> {
	const reader = proc.stdout.getReader();
	const decoder = new TextDecoder();
	let text = '';
	while (!text.includes(needle)) {
		const { value, done } = await reader.read();
		if (done) break;
		text += decoder.decode(value);
	}
	reader.releaseLock();
	return text;
}

const children: ReturnType<typeof spawn>[] = [];
afterEach(() => {
	for (const child of children.splice(0)) child.kill('SIGKILL');
});

describe('src/main.ts as a process', () => {
	test('a bad config exits 1 naming the variable, never the secret', async () => {
		const proc = spawn({
			PLANE_MCP_ALLOWED_HOSTS: 'plane-mcp',
			PLANE_MCP_CONFIG: EXAMPLE_TENANTS,
			PLANE_MCP_ACME_PLANE_SECRET: 'secret-x',
		});
		children.push(proc);
		expect(await proc.exited).toBe(1);
		const err = await new Response(proc.stderr).text();
		expect(err).toBe('plane-mcp: missing env PLANE_MCP_PLANE_URL\n');
		expect(err).not.toContain('secret-x');
		expect(await new Response(proc.stdout).text()).toBe('');
	}, 15_000);

	test('Plane is reached through HTTPS_PROXY; SIGTERM exits 0', async () => {
		const firstLines: string[] = [];
		const proxy = Bun.listen({
			hostname: '127.0.0.1',
			port: 0,
			socket: {
				data(socket, data) {
					firstLines.push(new TextDecoder().decode(data).split('\r\n')[0] ?? '');
					socket.end();
				},
			},
		});
		listeners.push(proxy);
		const port = freePort();
		const proc = spawn({
			PORT: String(port),
			HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`,
			PLANE_MCP_PLANE_URL: 'https://plane.example.com',
			PLANE_MCP_ALLOWED_HOSTS: 'plane-mcp',
			PLANE_MCP_CONFIG: EXAMPLE_TENANTS,
			PLANE_MCP_ACME_PLANE_SECRET: 'secret-x',
		});
		children.push(proc);
		const out = await untilLine(proc, '"event":"listening"');
		expect(out).toContain(`"port":${port}`);

		const answer = await callTool({ port }, 'plane_projects');
		expect(answer.isError).toBe(true);
		expect(firstLines[0]).toBe('CONNECT plane.example.com:443 HTTP/1.1');

		proc.kill('SIGTERM');
		expect(await proc.exited).toBe(0);
	}, 15_000);
});

describe('idle timeout', () => {
	test('the limit is 240 s: a slow Plane answer must not cut a tool call', () => {
		expect(IDLE_TIMEOUT_S).toBe(240);
	});

	test('without idleTimeoutS the server gets IDLE_TIMEOUT_S, not Bun default 10 s', async () => {
		const serve = spyOn(Bun, 'serve');
		try {
			await start(tenantsFile(ACME), fakePlane().fetch);
			expect(serve).toHaveBeenCalledTimes(1);
			expect(serve.mock.calls[0]?.[0]).toMatchObject({ idleTimeout: IDLE_TIMEOUT_S });
		} finally {
			serve.mockRestore();
		}
	});

	test('Bun cuts a call that shows no bytes for longer than idleTimeoutS', async () => {
		const plane = fakePlane();
		// Plane answers the project list after about 4 s, longer than the 1 s limit plus Bun's slack.
		const slow: Fetch = async (url, init) => {
			if (!url.endsWith('/auth/o/token/')) await Bun.sleep(4_000);
			return plane.fetch(url, init);
		};
		const service = await startService(ENV, {
			readFile: () => tenantsFile(ACME),
			fetch: slow,
			write: () => {},
			listenPort: 0,
			idleTimeoutS: 1,
		});
		running.push(service);
		await expect(callTool({ port: service.port }, 'plane_projects')).rejects.toThrow();
	}, 15_000);
});
