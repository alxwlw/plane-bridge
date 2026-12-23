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
	test('tenants.example.json and a full env give the whole config', () => {
		const env = { ...ENV, PORT: '9090', PLANE_MCP_PLANE_WEB_URL: 'https://web.example.com//' };
		expect(load(FILE, env)).toEqual({
			port: 9090,
			planeUrl: 'https://plane.example.com',
			planeWebUrl: 'https://web.example.com',
			allowedHosts: ['plane-mcp', 'localhost'],
			tenants: [
				{
					id: 'acme',
					workspace: 'example-ws',
					ownerId: OWNER,
					auth: {
						clientId: 'example-client-id',
						clientSecret: 'secret-x',
						appInstallationId: INSTALL,
					},
				},
			],
		});
	});

	test('without PLANE_WEB_URL the links go to PLANE_URL', () => {
		expect(load(FILE).planeWebUrl).toBe('https://plane.example.com');
	});

	test('ownerId is a UUID, read in lower case', () => {
		const f = example();
		f.tenants[0]!.ownerId = '0000000A-0000-4000-8000-00000000000B';
		expect(load(f).tenants[0]!.ownerId).toBe('0000000a-0000-4000-8000-00000000000b');
		for (const ownerId of ['x', 5, undefined]) {
			f.tenants[0]!.ownerId = ownerId;
			expect(errorOf(() => load(f))).toBe('plane-mcp: tenants[0].ownerId must be a UUID');
		}
	});

	test('ALLOWED_HOSTS is required, and a missing one is one problem', () => {
		for (const hosts of [undefined, '  '])
			expect(errorOf(() => load(FILE, { ...ENV, PLANE_MCP_ALLOWED_HOSTS: hosts }))).toBe(
				'plane-mcp: missing env PLANE_MCP_ALLOWED_HOSTS',
			);
	});

	test('host list rules', () => {
		for (const bad of ['a b', 'https://a', 'a,', '-a', 'a_b', 'a:8080'])
			expect(errorOf(() => load(FILE, { ...ENV, PLANE_MCP_ALLOWED_HOSTS: bad }))).toBe(
				'plane-mcp: PLANE_MCP_ALLOWED_HOSTS must be a comma-separated list of host names without ports',
			);
		expect(load(FILE, { ...ENV, PLANE_MCP_ALLOWED_HOSTS: 'a.b-c.d' }).allowedHosts).toEqual([
			'a.b-c.d',
		]);
	});

	test('two tenants of one workspace are refused', () => {
		const f = example();
		f.tenants.push({ ...f.tenants[0]!, id: 'beta' });
		expect(errorOf(() => load(f, { ...ENV, PLANE_MCP_BETA_PLANE_SECRET: 's' }))).toBe(
			'plane-mcp: tenants[1].workspace is a duplicate',
		);
	});

	test('a tenant of plane-mcp has no locale', () => {
		const f = example();
		f.tenants[0]!.locale = 'en';
		expect(errorOf(() => load(f))).toBe('plane-mcp: tenants[0].locale is not a known key');
	});

	test('the secret of the app and the values of the file never reach the message', () => {
		const f = example();
		f.tenants[0]!.ownerId = 'leak-owner';
		const msg = errorOf(() => load(f, { ...ENV, PLANE_MCP_ALLOWED_HOSTS: 'leak-host:80' }));
		expect(msg).toContain('tenants[0].ownerId');
		for (const value of ['secret-x', 'leak-owner', 'leak-host']) expect(msg).not.toContain(value);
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
