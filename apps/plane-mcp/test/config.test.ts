import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { loadConfig, PLANE_SCOPES } from '../src/config.ts';

const FILE = readFileSync(new URL('../tenants.example.json', import.meta.url), 'utf8');
const OWNER = '00000000-0000-4000-8000-000000000004';
const INSTALL = '00000000-0000-4000-8000-000000000002';
const ENV: Record<string, string> = {
	PLANE_MCP_PLANE_URL: 'https://plane.example.com/',
	PLANE_MCP_ALLOWED_HOSTS: 'plane-mcp, LOCALHOST',
	PLANE_MCP_ACME_PLANE_SECRET: 'secret-x',
};

const example = () => JSON.parse(FILE) as { tenants: Array<Record<string, unknown>> };
const load = (file: unknown, env: Record<string, string | undefined> = ENV) =>
	loadConfig(env, () => (typeof file === 'string' ? file : JSON.stringify(file)));
const errorOf = (fn: () => unknown): string => {
	try {
		fn();
	} catch (e) {
		return (e as Error).message;
	}
	throw new Error('expected loadConfig to throw');
};

describe('loadConfig', () => {
	test('a valid file and env give the config', () => {
		const c = loadConfig(ENV, () => FILE);
		expect(c.allowedHosts).toEqual(['plane-mcp', 'localhost']);
		expect(c.planeUrl).toBe('https://plane.example.com');
		expect(c.planeWebUrl).toBe('https://plane.example.com');
		expect(c.port).toBe(8080);
		expect(c.configPath).toBe('/config/tenants.json');
		expect(c.tenants[0]).toEqual({
			id: 'acme',
			workspace: 'example-ws',
			ownerId: OWNER,
			auth: { clientId: 'example-client-id', clientSecret: 'secret-x', appInstallationId: INSTALL },
		});
	});

	test('env overrides: web url, port, config path; owner id is lower-cased', () => {
		const f = example();
		f.tenants[0]!.ownerId = '0000000A-0000-4000-8000-00000000000B';
		const c = loadConfig(
			{
				...ENV,
				PLANE_MCP_PLANE_WEB_URL: 'https://web.example.com//',
				PORT: '9090',
				PLANE_MCP_CONFIG: '/x/t.json',
			},
			(p) => {
				expect(p).toBe('/x/t.json');
				return JSON.stringify(f);
			},
		);
		expect(c.planeWebUrl).toBe('https://web.example.com');
		expect(c.port).toBe(9090);
		expect(c.tenants[0]!.ownerId).toBe('0000000a-0000-4000-8000-00000000000b');
	});

	test('missing required env lists only the missing names', () => {
		expect(errorOf(() => load(FILE, { PLANE_MCP_ACME_PLANE_SECRET: 's' }))).toBe(
			'plane-mcp: missing env PLANE_MCP_PLANE_URL, PLANE_MCP_ALLOWED_HOSTS',
		);
		expect(errorOf(() => load(FILE, { ...ENV, PLANE_MCP_ALLOWED_HOSTS: undefined }))).toBe(
			'plane-mcp: missing env PLANE_MCP_ALLOWED_HOSTS',
		);
	});

	test('urls need a scheme; port must be in range', () => {
		const msg = errorOf(() =>
			load(FILE, {
				...ENV,
				PLANE_MCP_PLANE_URL: 'ftp://p',
				PLANE_MCP_PLANE_WEB_URL: 'web.example.com',
				PORT: '70000',
			}),
		);
		expect(msg).toBe(
			'plane-mcp: PLANE_MCP_PLANE_URL must start with http(s)://; PLANE_MCP_PLANE_WEB_URL must start with http(s)://; PORT must be an integer 1..65535',
		);
		for (const port of ['80.5', '0', '-1', 'abc'])
			expect(errorOf(() => load(FILE, { ...ENV, PORT: port }))).toContain('PORT must be');
		expect(load(FILE, { ...ENV, PORT: '65535' }).port).toBe(65_535);
	});

	test('every problem in one message, no values', () => {
		const f = example();
		const t = f.tenants[0]!;
		t.ownerId = 'x';
		t.workspaceId = 'w';
		const msg = errorOf(() =>
			load(f, { PLANE_MCP_ALLOWED_HOSTS: 'a:8080', PLANE_MCP_CONFIG: undefined }),
		);
		expect(msg).toBe(
			'plane-mcp: missing env PLANE_MCP_PLANE_URL; ' +
				'PLANE_MCP_ALLOWED_HOSTS must be a comma-separated list of host names without ports; ' +
				'tenants[0].workspaceId is not a known key; tenants[0].ownerId must be a UUID; ' +
				'missing env PLANE_MCP_ACME_PLANE_SECRET',
		);
		expect(msg).not.toContain('a:8080');
	});

	test('secret values never reach the message', () => {
		const f = example();
		f.tenants[0]!.ownerId = 'bad';
		expect(errorOf(() => load(f))).not.toContain('secret-x');
	});

	test('host list rules', () => {
		for (const bad of ['a b', 'https://a', 'a,', '-a', 'a_b'])
			expect(errorOf(() => load(FILE, { ...ENV, PLANE_MCP_ALLOWED_HOSTS: bad }))).toContain(
				'PLANE_MCP_ALLOWED_HOSTS must be a comma-separated',
			);
		expect(load(FILE, { ...ENV, PLANE_MCP_ALLOWED_HOSTS: 'a.b-c.d' }).allowedHosts).toEqual([
			'a.b-c.d',
		]);
	});

	test('duplicate id and workspace are reported', () => {
		const f = example();
		const t = f.tenants[0]!;
		f.tenants.push({ ...t });
		expect(errorOf(() => load(f))).toBe(
			'plane-mcp: tenants[1].id is a duplicate; tenants[1].workspace is a duplicate',
		);
	});

	test('tenant key and plane key rules', () => {
		const f = example();
		const t = f.tenants[0]!;
		t.id = 'Bad';
		t.workspace = '';
		t.plane = { clientId: 'c', appInstallationId: 'i', clientSecret: 'leak' };
		const msg = errorOf(() => load(f));
		expect(msg).toBe(
			'plane-mcp: tenants[0].id must be a-z then up to 15 of a-z0-9; ' +
				'tenants[0].workspace must be a non-empty string; ' +
				'tenants[0].plane.clientSecret is not a known key',
		);
		expect(msg).not.toContain('leak');
	});

	test('file shape rules', () => {
		expect(errorOf(() => load({ tenants: [] }))).toBe('plane-mcp: tenants file lists no tenant');
		expect(errorOf(() => load({ tenants: [], extra: 1 }))).toBe(
			'plane-mcp: tenants file must be an object {"tenants": [...]}',
		);
		expect(errorOf(() => load([]))).toContain('must be an object {"tenants"');
		expect(errorOf(() => load({ tenants: [5] }))).toBe('plane-mcp: tenants[0] must be an object');
	});

	test('wrong types are reported, not thrown', () => {
		expect(errorOf(() => load('null'))).toContain('must be an object {"tenants"');
		expect(errorOf(() => load({ tenants: 'x' }))).toContain('must be an object {"tenants"');
		expect(errorOf(() => load({ tenants: [[]] }))).toBe('plane-mcp: tenants[0] must be an object');
		const f = example();
		const t = f.tenants[0]!;
		t.id = 5;
		delete t.plane;
		expect(errorOf(() => load(f))).toBe(
			'plane-mcp: tenants[0].id must be a-z then up to 15 of a-z0-9; tenants[0].plane must be an object',
		);
	});

	test('a blank or absent secret is missing', () => {
		for (const v of [undefined, '  '])
			expect(errorOf(() => load(FILE, { ...ENV, PLANE_MCP_ACME_PLANE_SECRET: v }))).toBe(
				'plane-mcp: missing env PLANE_MCP_ACME_PLANE_SECRET',
			);
	});

	test('unreadable or non-JSON file names the path, not the content', () => {
		const msg = errorOf(() => load('{"secret-content": nope'));
		expect(msg).toBe('plane-mcp: PLANE_MCP_CONFIG: cannot read /config/tenants.json as JSON');
		const thrown = errorOf(() =>
			loadConfig(ENV, () => {
				throw new Error('ENOENT secret-path-detail');
			}),
		);
		expect(thrown).not.toContain('secret-path-detail');
		expect(thrown).toContain('/config/tenants.json');
	});
});

test('PLANE_SCOPES are the seven scopes in order', () => {
	expect(PLANE_SCOPES).toEqual([
		'projects:read',
		'projects.states:read',
		'workspaces.members:read',
		'projects.work_items:read',
		'projects.work_items:write',
		'projects.work_items.comments:read',
		'projects.work_items.comments:write',
	]);
});
