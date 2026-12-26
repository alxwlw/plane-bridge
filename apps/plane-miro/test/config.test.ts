// What only plane-miro reads. Env, the tenants file and the common keys are tested in packages/plane-app.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import { KEEP_SOURCE_DEFAULT, loadConfig, PLANE_SCOPES } from '../src/config.ts';
import { env, read } from './config-fixture.ts';

const EXAMPLE = readFileSync(new URL('../tenants.example.json', import.meta.url), 'utf8');

type TenantJson = Record<string, any>;
const example = () => JSON.parse(EXAMPLE) as { tenants: TenantJson[] };
const load = (file: unknown, e: Record<string, string | undefined> = env()) =>
	loadConfig(e, read(typeof file === 'string' ? file : JSON.stringify(file)));
const errorOf = (fn: () => unknown): string => {
	try {
		fn();
	} catch (e) {
		return (e as Error).message;
	}
	throw new Error('expected loadConfig to throw');
};

describe('loadConfig', () => {
	test('tenants.example.json с полным env: весь Config, оба тенанта', () => {
		const file = example();
		// The example keeps the defaults; a value that differs shows that the field is read.
		file.tenants[0]!.locale = 'ru';
		file.tenants[0]!.silenceHours = 24;
		const e = {
			...env(),
			PORT: '9090',
			PLANE_MIRO_PLANE_WEB_URL: 'https://web.example.com/',
			PLANE_MIRO_PUBLIC_URL: 'https://plane-miro.example.com/',
			PLANE_MIRO_DB: '/tmp/x.sqlite',
		};
		expect(load(file, e)).toEqual({
			port: 9090,
			planeUrl: 'https://plane.example.com',
			planeWebUrl: 'https://web.example.com',
			publicUrl: 'https://plane-miro.example.com',
			dbPath: '/tmp/x.sqlite',
			miro: { clientId: '3458764500000000099', clientSecret: 'miro-secret' },
			tenants: [
				{
					id: 'acme',
					workspace: 'example-ws',
					workspaceId: '00000000-0000-4000-8000-000000000001',
					auth: {
						clientId: 'example-client-id',
						clientSecret: 'acme-plane-secret',
						appInstallationId: '00000000-0000-4000-8000-000000000002',
					},
					webhookSecret: 'acme-webhook-secret',
					miroTeamId: '3458764500000000001',
					embed: true,
					keepSource: true,
					silenceHours: 24,
					hiddenProjects: [],
					locale: 'ru',
				},
				{
					id: 'beta',
					workspace: 'example-ws-two',
					workspaceId: '00000000-0000-4000-8000-000000000011',
					auth: {
						clientId: 'example-client-id',
						clientSecret: 'beta-plane-secret',
						appInstallationId: '00000000-0000-4000-8000-000000000012',
					},
					webhookSecret: 'beta-webhook-secret',
					miroTeamId: '3458764500000000002',
					embed: false,
					keepSource: true,
					silenceHours: 72,
					hiddenProjects: ['00000000-0000-4000-8000-000000000013'],
					locale: 'en',
				},
			],
		});
	});

	test('без PLANE_WEB_URL и DB: адрес API и /data/plane-miro.sqlite', () => {
		const config = load(EXAMPLE);
		expect(config.planeWebUrl).toBe('https://plane.example.com');
		expect(config.dbPath).toBe('/data/plane-miro.sqlite');
	});

	test('PUBLIC_URL и секреты приложения Miro обязательны', () => {
		const e = {
			...env(),
			PLANE_MIRO_PUBLIC_URL: undefined,
			PLANE_MIRO_MIRO_CLIENT_ID: '  ',
			PLANE_MIRO_MIRO_CLIENT_SECRET: undefined,
		};
		expect(errorOf(() => load(EXAMPLE, e))).toBe(
			'plane-miro: missing env PLANE_MIRO_PUBLIC_URL, PLANE_MIRO_MIRO_CLIENT_ID, PLANE_MIRO_MIRO_CLIENT_SECRET',
		);
	});

	test('keepSource не задан — значение по умолчанию, false в файле его перекрывает', () => {
		const file = example();
		delete file.tenants[0]!.keepSource;
		file.tenants[1]!.keepSource = false;
		expect(load(file).tenants.map((t) => t.keepSource)).toEqual([KEEP_SOURCE_DEFAULT, false]);
		expect(KEEP_SOURCE_DEFAULT).toBe(true);
	});

	const badFile: Array<[string, (t: TenantJson) => void, string]> = [
		['miro не объект', (t) => (t.miro = 'x'), 'miro must be an object'],
		['нет teamId', (t) => delete t.miro.teamId, 'miro.teamId must be digits only (1-24)'],
		['teamId числом', (t) => (t.miro.teamId = 12), 'miro.teamId must be digits only (1-24)'],
		[
			'teamId не из цифр',
			(t) => (t.miro.teamId = 'team-1'),
			'miro.teamId must be digits only (1-24)',
		],
		[
			'teamId из 25 цифр',
			(t) => (t.miro.teamId = '1'.repeat(25)),
			'miro.teamId must be digits only (1-24)',
		],
		['нет embed, значения по умолчанию нет', (t) => delete t.embed, 'embed must be a boolean'],
		['embed не boolean', (t) => (t.embed = 'yes'), 'embed must be a boolean'],
		['keepSource не boolean', (t) => (t.keepSource = 'no'), 'keepSource must be a boolean'],
	];
	for (const [name, mutate, problem] of badFile) {
		test(`некорректный файл: ${name} — ошибка с путём`, () => {
			const file = example();
			mutate(file.tenants[0]!);
			expect(errorOf(() => load(file))).toBe(`plane-miro: tenants[0].${problem}`);
		});
	}

	test('одна команда Miro у двух тенантов — ошибка', () => {
		const file = example();
		file.tenants[1]!.miro.teamId = file.tenants[0]!.miro.teamId;
		expect(errorOf(() => load(file))).toBe('plane-miro: tenants[1].miro.teamId is a duplicate');
	});

	test('секрет приложения и значения из файла не попадают в сообщение', () => {
		const file = example();
		file.tenants[0]!.miro.teamId = 'leak-team';
		file.tenants[0]!.embed = 'leak-embed';
		file.tenants[0]!.keepSource = 'leak-keep';
		const message = errorOf(() =>
			load(file, { ...env(), PLANE_MIRO_PUBLIC_URL: 'leak-url.example.com' }),
		);
		expect(message).toContain('tenants[0].miro.teamId');
		expect(message).toContain('PLANE_MIRO_PUBLIC_URL');
		for (const value of ['miro-secret', 'leak-team', 'leak-embed', 'leak-keep', 'leak-url'])
			expect(message).not.toContain(value);
	});
});

describe('PLANE_SCOPES', () => {
	test('PLANE_SCOPES — десять скоупов регистрации', () => {
		expect(PLANE_SCOPES).toEqual([
			'projects:read',
			'projects.work_items:read',
			'projects.work_items:write',
			'projects.work_items.comments:read',
			'projects.work_items.comments:write',
			'projects.work_items.links:read',
			'projects.work_items.links:write',
			'projects.states:read',
			'projects.members:read',
			'workspaces.members:read',
		]);
	});
});
