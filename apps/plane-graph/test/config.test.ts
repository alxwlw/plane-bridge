// What only plane-graph reads. Env, the tenants file and the common keys are tested in packages/plane-app.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import { DEFAULT_AREA_PREFIX, loadConfig, PLANE_SCOPES } from '../src/config.ts';

const EXAMPLE = readFileSync(new URL('../tenants.example.json', import.meta.url), 'utf8');

type TenantJson = Record<string, unknown>;
const example = () => JSON.parse(EXAMPLE) as { tenants: TenantJson[] };
const baseEnv = (): Record<string, string | undefined> => ({
	PLANE_GRAPH_PLANE_URL: 'https://plane.example.com',
	PLANE_GRAPH_PUBLIC_URL: 'https://g.example.com',
	PLANE_GRAPH_EX_PLANE_SECRET: 'ex-plane-secret',
	PLANE_GRAPH_EX_WEBHOOK_SECRET: 'ex-webhook-secret',
	PLANE_GRAPH_EX_READ_KEY: 'ex-read-key',
	PLANE_GRAPH_EX_AGENT_KEY: 'ex-agent-key',
});
const load = (file: unknown, env = baseEnv()) =>
	loadConfig(env, () => (typeof file === 'string' ? file : JSON.stringify(file)));
const errorOf = (fn: () => unknown): string => {
	try {
		fn();
	} catch (e) {
		return (e as Error).message;
	}
	throw new Error('expected loadConfig to throw');
};
/** The example with keys of the one tenant laid over; `undefined` removes a key. */
const tenantWith = (over: TenantJson) => {
	const file = example();
	file.tenants[0] = { ...file.tenants[0], ...over };
	return file;
};

describe('loadConfig', () => {
	test('tenants.example.json с полным env: весь Config', () => {
		// The example keeps the defaults; a value that differs shows that the field is read.
		const file = tenantWith({ locale: 'ru', areaPrefix: 'код:', silenceHours: 24 });
		const env = {
			...baseEnv(),
			PORT: '9090',
			PLANE_GRAPH_PLANE_WEB_URL: 'https://web.example.com/',
			PLANE_GRAPH_DB: '/tmp/x.sqlite',
		};
		expect(load(file, env)).toEqual({
			port: 9090,
			planeUrl: 'https://plane.example.com',
			planeWebUrl: 'https://web.example.com',
			publicUrl: 'https://g.example.com',
			dbPath: '/tmp/x.sqlite',
			tenants: new Map([
				[
					'ex',
					{
						id: 'ex',
						workspace: 'example-ws',
						workspaceId: '00000000-0000-4000-8000-000000000001',
						auth: {
							clientId: 'example-client-id',
							clientSecret: 'ex-plane-secret',
							appInstallationId: '00000000-0000-4000-8000-000000000002',
						},
						webhookSecret: 'ex-webhook-secret',
						silenceHours: 24,
						readKey: 'ex-read-key',
						agentKey: 'ex-agent-key',
						locale: 'ru',
						areaPrefix: 'код:',
					},
				],
			]),
		});
	});

	test('без PLANE_WEB_URL и DB: адрес API и /data/plane-graph.sqlite', () => {
		const config = load(EXAMPLE);
		expect(config.planeWebUrl).toBe('https://plane.example.com');
		expect(config.dbPath).toBe('/data/plane-graph.sqlite');
	});

	test('PUBLIC_URL обязателен', () => {
		const env = { ...baseEnv(), PLANE_GRAPH_PUBLIC_URL: undefined };
		expect(errorOf(() => load(EXAMPLE, env))).toBe(
			'plane-graph: missing env PLANE_GRAPH_PUBLIC_URL',
		);
	});

	for (const name of ['READ_KEY', 'AGENT_KEY']) {
		test(`нет ${name} — только он в списке пропавших`, () => {
			const env = { ...baseEnv(), [`PLANE_GRAPH_EX_${name}`]: undefined };
			expect(errorOf(() => load(EXAMPLE, env))).toBe(
				`plane-graph: missing env PLANE_GRAPH_EX_${name}`,
			);
		});
	}

	test('оба ключа не заданы — только missing, без «must differ»', () => {
		const env = {
			...baseEnv(),
			PLANE_GRAPH_EX_READ_KEY: undefined,
			PLANE_GRAPH_EX_AGENT_KEY: '  ',
		};
		expect(errorOf(() => load(EXAMPLE, env))).toBe(
			'plane-graph: missing env PLANE_GRAPH_EX_READ_KEY, PLANE_GRAPH_EX_AGENT_KEY',
		);
	});

	test('ключ чтения и ключ агента совпадают — ошибка без значения ключа', () => {
		const env = { ...baseEnv(), PLANE_GRAPH_EX_AGENT_KEY: ' ex-read-key ' };
		expect(errorOf(() => load(EXAMPLE, env))).toBe(
			'plane-graph: PLANE_GRAPH_EX_READ_KEY must differ from AGENT_KEY',
		);
	});

	test('общие ключи в файле плоские: ошибка называет их без plane.', () => {
		const file = tenantWith({
			workspaceSlug: undefined,
			clientId: ' ',
			installationId: undefined,
		});
		expect(errorOf(() => load(file))).toBe(
			`plane-graph: ${[
				'tenants[0].workspaceSlug must be a non-empty string',
				'tenants[0].clientId must be a non-empty string',
				'tenants[0].installationId must be a non-empty string',
			].join('; ')}`,
		);
	});

	test('секреты приложения и значения из файла не попадают в сообщение', () => {
		const env = {
			...baseEnv(),
			PLANE_GRAPH_PUBLIC_URL: 'leak-url.example.com',
			PLANE_GRAPH_EX_READ_KEY: 'leak-key',
			PLANE_GRAPH_EX_AGENT_KEY: 'leak-key',
		};
		const message = errorOf(() => load(tenantWith({ areaPrefix: ['leak-prefix'] }), env));
		expect(message.split('; ')).toEqual([
			'plane-graph: PLANE_GRAPH_PUBLIC_URL must start with http(s)://',
			'PLANE_GRAPH_EX_READ_KEY must differ from AGENT_KEY',
			'tenants[0].areaPrefix must be a non-empty string',
		]);
		expect(message).not.toContain('leak');
	});

	test('PLANE_SCOPES — шесть read-скоупов', () => {
		expect(PLANE_SCOPES).toEqual([
			'projects:read',
			'projects.work_items:read',
			'projects.work_items.relations:read',
			'projects.states:read',
			'projects.labels:read',
			'projects.modules:read',
		]);
	});
});

describe('areaPrefix тенанта', () => {
	const areaPrefix = (value: unknown) =>
		load(tenantWith({ areaPrefix: value })).tenants.get('ex')?.areaPrefix;

	test('тенант без areaPrefix получает умолчание area:', () => {
		expect(DEFAULT_AREA_PREFIX).toBe('area:');
		// undefined is dropped by JSON.stringify: the tenant has no areaPrefix key
		expect(areaPrefix(undefined)).toBe('area:');
	});

	test.each(['area:', 'Area.', ' x '])('префикс %p хранится как записан', (prefix) => {
		expect(areaPrefix(prefix)).toBe(prefix);
	});

	test.each([[''], ['   '], [null], [1], [['area:']]])('areaPrefix %p — отказ старта', (bad) => {
		expect(errorOf(() => areaPrefix(bad))).toBe(
			'plane-graph: tenants[0].areaPrefix must be a non-empty string',
		);
	});
});
