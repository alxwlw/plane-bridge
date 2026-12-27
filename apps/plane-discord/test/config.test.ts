// What only plane-discord reads. Env, the tenants file and the common keys are tested in packages/plane-app.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import { describeTenants, loadConfig, PLANE_SCOPES } from '../src/config.ts';

const EXAMPLE = readFileSync(new URL('../tenants.example.json', import.meta.url), 'utf8');

const BASE_ENV: Record<string, string> = {
	PLANE_DISCORD_PLANE_URL: 'https://plane.example.com/',
	PLANE_DISCORD_PUBLIC_URL: 'https://plane-discord.example.com',
	PLANE_DISCORD_DISCORD_APPLICATION_ID: '555555555555555555',
	PLANE_DISCORD_DISCORD_PUBLIC_KEY: 'ab'.repeat(32),
	PLANE_DISCORD_DISCORD_BOT_TOKEN: 'bot-token-value',
	PLANE_DISCORD_ACME_PLANE_SECRET: 'client-secret-value',
	PLANE_DISCORD_ACME_WEBHOOK_SECRET: 'webhook-secret-value',
};
/** The same environment with the secrets of a second tenant, `beta`. */
const TWO_ENV: Record<string, string> = {
	...BASE_ENV,
	PLANE_DISCORD_BETA_PLANE_SECRET: 'beta-client-secret',
	PLANE_DISCORD_BETA_WEBHOOK_SECRET: 'beta-webhook-secret',
};

type TenantJson = Record<string, any>;
const example = () => JSON.parse(EXAMPLE) as { tenants: TenantJson[] };
const load = (file: unknown, env: Record<string, string | undefined> = BASE_ENV) =>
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
	test('tenants.example.json с полным env: весь Config', () => {
		const file = example();
		const first = file.tenants[0]!;
		// The example keeps the defaults; a value that differs shows that the field is read.
		first.locale = 'ru';
		first.silenceHours = 24;
		first.hiddenProjects = ['00000000-0000-4000-8000-0000000000aa'];
		first.channels = [
			{
				channelId: '333333333333333333',
				projectId: '00000000-0000-4000-8000-000000000003',
				moduleId: '00000000-0000-4000-8000-0000000000bb',
				events: ['mention', 'created', 'mention'],
			},
		];
		const env = {
			...BASE_ENV,
			PORT: '9090',
			PLANE_DISCORD_PLANE_WEB_URL: 'https://web.example.com/',
			PLANE_DISCORD_PUBLIC_URL: 'https://p.example.com/',
			PLANE_DISCORD_DB: '/tmp/x.sqlite',
		};
		expect(load(file, env)).toEqual({
			port: 9090,
			planeUrl: 'https://plane.example.com',
			planeWebUrl: 'https://web.example.com',
			publicUrl: 'https://p.example.com',
			dbPath: '/tmp/x.sqlite',
			discord: {
				applicationId: '555555555555555555',
				publicKey: 'ab'.repeat(32),
				botToken: 'bot-token-value',
			},
			tenants: [
				{
					id: 'acme',
					guildId: '111111111111111111',
					workspace: 'example-ws',
					locale: 'ru',
					workspaceId: '00000000-0000-4000-8000-000000000001',
					auth: {
						clientId: 'example-client-id',
						clientSecret: 'client-secret-value',
						appInstallationId: '00000000-0000-4000-8000-000000000002',
					},
					webhookSecret: 'webhook-secret-value',
					serviceChannelId: '222222222222222222',
					createIn: 'project',
					silenceHours: 24,
					hiddenProjects: ['00000000-0000-4000-8000-0000000000aa'],
					projects: null,
					hiddenLabels: [],
					channels: [
						{
							channelId: '333333333333333333',
							projectId: '00000000-0000-4000-8000-000000000003',
							moduleId: '00000000-0000-4000-8000-0000000000bb',
							events: ['mention', 'created'],
							createIn: 'project',
						},
					],
					users: [{ plane: '00000000-0000-4000-8000-000000000004', discord: '444444444444444444' }],
				},
			],
		});
	});

	test('без PLANE_WEB_URL и DB: адрес API и /data/plane-discord.sqlite; events — все три', () => {
		const config = load(EXAMPLE);
		expect(config.planeWebUrl).toBe('https://plane.example.com');
		expect(config.dbPath).toBe('/data/plane-discord.sqlite');
		expect(config.tenants[0]?.channels[0]?.events).toEqual(['created', 'closed', 'mention']);
		expect(config.tenants[0]?.channels[0]?.moduleId).toBeNull();
	});

	test('serviceChannelId и moduleId: нет ключа или null — null', () => {
		for (const value of [undefined, null]) {
			// JSON.stringify drops an undefined value: the key is absent
			const file = example();
			file.tenants[0]!.serviceChannelId = value;
			file.tenants[0]!.channels[0].moduleId = value;
			const [tenant] = load(file).tenants;
			expect(tenant?.serviceChannelId).toBeNull();
			expect(tenant?.channels[0]?.moduleId).toBeNull();
		}
	});

	test('the startup summary names each tenant locale', () => {
		const file = example();
		file.tenants[0]!.locale = 'ru';
		file.tenants[0]!.users = [];
		expect(describeTenants(load(file))).toEqual([
			{ id: 'acme', locale: 'ru', channels: 1, users: 0 },
		]);
	});

	test('URL приложения, переменные Discord обязательны и стоят в одном списке', () => {
		const env = {
			...BASE_ENV,
			PLANE_DISCORD_PUBLIC_URL: undefined,
			PLANE_DISCORD_DISCORD_APPLICATION_ID: '  ',
			PLANE_DISCORD_DISCORD_PUBLIC_KEY: undefined,
			PLANE_DISCORD_DISCORD_BOT_TOKEN: '  ',
		};
		expect(errorOf(() => load(EXAMPLE, env))).toBe(
			'plane-discord: missing env PLANE_DISCORD_PUBLIC_URL, PLANE_DISCORD_DISCORD_APPLICATION_ID, PLANE_DISCORD_DISCORD_PUBLIC_KEY, PLANE_DISCORD_DISCORD_BOT_TOKEN',
		);
	});

	test('APPLICATION_ID и PUBLIC_KEY не той формы — ошибки с именами', () => {
		for (const [name, value, hint] of [
			['PLANE_DISCORD_DISCORD_APPLICATION_ID', '12', 'a snowflake (17-20 digits)'],
			['PLANE_DISCORD_DISCORD_PUBLIC_KEY', 'abc', '64 hex characters'],
		] as const)
			expect(errorOf(() => load(EXAMPLE, { ...BASE_ENV, [name]: value }))).toBe(
				`plane-discord: ${name} must be ${hint}`,
			);
	});

	const badFile: Array<[string, (t: TenantJson) => void, string]> = [
		['нет guildId', (t) => delete t.guildId, 'guildId must be a snowflake (17-20 digits)'],
		[
			'guildId не snowflake',
			(t) => (t.guildId = '12'),
			'guildId must be a snowflake (17-20 digits)',
		],
		[
			'serviceChannelId не snowflake',
			(t) => (t.serviceChannelId = '12'),
			'serviceChannelId must be a snowflake or null',
		],
		['нет channels', (t) => delete t.channels, 'channels must be an array'],
		['channels не массив', (t) => (t.channels = {}), 'channels must be an array'],
		['channel не объект', (t) => (t.channels = [5]), 'channels[0] must be an object'],
		[
			'channelId не snowflake',
			(t) => (t.channels[0].channelId = '1'),
			'channels[0].channelId must be a snowflake (17-20 digits)',
		],
		[
			'нет projectId',
			(t) => delete t.channels[0].projectId,
			'channels[0].projectId must be a UUID',
		],
		[
			'projectId не UUID',
			(t) => (t.channels[0].projectId = 'x'),
			'channels[0].projectId must be a UUID',
		],
		[
			'moduleId не UUID',
			(t) => (t.channels[0].moduleId = 'x'),
			'channels[0].moduleId must be a UUID',
		],
		[
			'events не массив',
			(t) => (t.channels[0].events = 'created'),
			'channels[0].events must be an array',
		],
		[
			'events пустой',
			(t) => (t.channels[0].events = []),
			'channels[0].events must be a non-empty array of created, closed, mention',
		],
		[
			'events с чужим значением',
			(t) => (t.channels[0].events = ['created', 'deleted']),
			'channels[0].events[1] must be one of created, closed, mention',
		],
		['нет users', (t) => delete t.users, 'users must be an array'],
		['users не массив', (t) => (t.users = {}), 'users must be an array'],
		['user не объект', (t) => (t.users = [1]), 'users[0] must be an object'],
		[
			'user.plane пуст',
			(t) => (t.users[0].plane = ''),
			'users[0].plane must be a non-empty string',
		],
		[
			'user.discord не snowflake',
			(t) => (t.users[0].discord = 'x'),
			'users[0].discord must be a snowflake (17-20 digits)',
		],
	];
	for (const [name, mutate, problem] of badFile) {
		test(`некорректный файл: ${name} — ошибка с путём`, () => {
			const file = example();
			mutate(file.tenants[0]!);
			expect(errorOf(() => load(file))).toBe(`plane-discord: tenants[0].${problem}`);
		});
	}

	test('повтор guildId, channelId, users.plane, users.discord — по ошибке на каждый', () => {
		const file = example();
		const first = file.tenants[0]!;
		const [channel] = first.channels;
		const user = { plane: '0000000f-0000-4000-8000-00000000000f', discord: '444444444444444444' };
		first.channels = [channel, { ...channel }];
		first.users = [
			user,
			{ plane: user.plane.toUpperCase(), discord: '666666666666666666' },
			{ plane: 'other-user', discord: user.discord },
		];
		file.tenants.push({
			...first,
			id: 'beta',
			workspaceId: '00000000-0000-4000-8000-000000000011',
			channels: [channel],
			users: [user],
		});
		expect(errorOf(() => load(file, TWO_ENV))).toBe(
			`plane-discord: ${[
				'tenants[0].channels[1].channelId is a duplicate',
				'tenants[0].users[1].plane is a duplicate',
				'tenants[0].users[2].discord is a duplicate',
				'tenants[1].guildId is a duplicate',
			].join('; ')}`,
		);
	});

	test('одинаковые channelId, users.plane и users.discord у двух тенантов — не повтор', () => {
		const file = example();
		file.tenants.push({
			...file.tenants[0]!,
			id: 'beta',
			guildId: '666666666666666666',
			workspaceId: '00000000-0000-4000-8000-000000000011',
		});
		const [first, second] = load(file, TWO_ENV).tenants;
		expect(second?.channels).toEqual(first!.channels);
		expect(second?.users).toEqual(first!.users);
		expect(second?.id).toBe('beta');
	});

	test('UUID заглавными читаются строчными в channels и users', () => {
		const ids = {
			projectId: '0000000d-0000-4000-8000-00000000000d',
			moduleId: '0000000e-0000-4000-8000-00000000000e',
			user: '0000000f-0000-4000-8000-00000000000f',
		};
		const file = example();
		const first = file.tenants[0]!;
		first.channels[0].projectId = ids.projectId.toUpperCase();
		first.channels[0].moduleId = ids.moduleId.toUpperCase();
		first.users[0].plane = ids.user.toUpperCase();
		const [tenant] = load(file).tenants;
		expect(tenant?.channels[0]?.projectId).toBe(ids.projectId);
		expect(tenant?.channels[0]?.moduleId).toBe(ids.moduleId);
		expect(tenant?.users[0]?.plane).toBe(ids.user);
	});

	test('не-UUID в users.plane остаётся как написан', () => {
		const file = example();
		file.tenants[0]!.users[0].plane = 'User-A';
		expect(load(file).tenants[0]?.users[0]?.plane).toBe('User-A');
	});

	test('секреты приложения и значения из файла не попадают в сообщение', () => {
		const file = example();
		const first = file.tenants[0]!;
		first.guildId = 'leak-guild';
		first.channels[0].events = ['leak-event'];
		first.users[0].discord = 'leak-user';
		const message = errorOf(() =>
			load(file, {
				...BASE_ENV,
				PLANE_DISCORD_DISCORD_PUBLIC_KEY: 'leak-key',
				PLANE_DISCORD_DISCORD_APPLICATION_ID: 'leak-app',
			}),
		);
		expect(message).toContain('tenants[0].guildId');
		expect(message).toContain('PLANE_DISCORD_DISCORD_PUBLIC_KEY');
		for (const value of [
			'bot-token-value',
			'client-secret-value',
			'webhook-secret-value',
			'leak-guild',
			'leak-event',
			'leak-user',
			'leak-key',
			'leak-app',
		])
			expect(message).not.toContain(value);
	});
});

describe('loadConfig: несколько тенантов одного workspace', () => {
	const WS = '0000000a-0000-4000-8000-00000000000a';
	const OTHER_WS = '0000000a-0000-4000-8000-00000000000b';
	const P1 = '0000000b-0000-4000-8000-000000000001';
	const P2 = '0000000b-0000-4000-8000-000000000002';
	const L1 = '0000000c-0000-4000-8000-000000000001';
	const GUILDS = ['111111111111111111', '666666666666666666', '777777777777777777'];
	const THREE_ENV = {
		...TWO_ENV,
		PLANE_DISCORD_GAMMA_PLANE_SECRET: 'gamma-client-secret',
		PLANE_DISCORD_GAMMA_WEBHOOK_SECRET: 'gamma-webhook-secret',
	};
	/** Tenants acme, beta, gamma of the workspace WS without channels, each with the keys given. */
	const fileOf = (...overs: TenantJson[]) => ({
		tenants: overs.map((over, i) => ({
			...example().tenants[0]!,
			id: ['acme', 'beta', 'gamma'][i],
			guildId: GUILDS[i],
			workspaceId: WS,
			channels: [],
			...over,
		})),
	});
	const loadThree = (file: unknown) => load(file, THREE_ENV);
	const failing = (file: unknown) => errorOf(() => loadThree(file));

	test('два тенанта с одним workspaceId и непересекающимися projects читаются', () => {
		const { tenants } = loadThree(fileOf({ projects: [P1] }, { projects: [P2] }));
		expect(tenants.map((t) => [t.id, t.workspaceId, t.projects])).toEqual([
			['acme', WS, [P1]],
			['beta', WS, [P2]],
		]);
	});

	test('общий workspaceId без projects у любого из двух — ошибка с путём', () => {
		const required = (i: number) =>
			`tenants[${i}].projects is required: another tenant names this workspace`;
		expect(failing(fileOf({ projects: [P1] }, {}))).toBe(`plane-discord: ${required(1)}`);
		expect(failing(fileOf({}, { projects: [P1] }))).toBe(`plane-discord: ${required(0)}`);
		expect(failing(fileOf({}, {}))).toBe(`plane-discord: ${required(0)}; ${required(1)}`);
		// Said once per tenant, however many others name the workspace.
		expect(failing(fileOf({}, { projects: [P1] }, { projects: [P2] }))).toBe(
			`plane-discord: ${required(0)}`,
		);
	});

	test('workspaceId, различающийся регистром, — тот же workspace', () => {
		const file = fileOf({ projects: [P1] }, { workspaceId: WS.toUpperCase() });
		expect(failing(file)).toBe(
			'plane-discord: tenants[1].projects is required: another tenant names this workspace',
		);
	});

	test('проект в списках двух тенантов одного workspace — ошибка с путём', () => {
		const taken = (i: number) => `tenants[${i}].projects names a project of another tenant`;
		expect(failing(fileOf({ projects: [P1] }, { projects: [P2, P1.toUpperCase()] }))).toBe(
			`plane-discord: ${taken(1)}`,
		);
		// Against every earlier tenant, not the last one only.
		expect(failing(fileOf({ projects: [P1] }, { projects: [P2] }, { projects: [P1] }))).toBe(
			`plane-discord: ${taken(2)}`,
		);
	});

	test('один и тот же проект у тенантов разных workspace — не ошибка', () => {
		const file = fileOf({ projects: [P1] }, { projects: [P1], workspaceId: OTHER_WS });
		expect(loadThree(file).tenants.map((t) => t.projects)).toEqual([[P1], [P1]]);
	});

	test('пустой projects — ошибка', () => {
		const file = fileOf({ projects: [] });
		file.tenants[0]!.channels = example().tenants[0]!.channels;
		expect(failing(file)).toBe('plane-discord: tenants[0].projects must be a non-empty array');
	});

	test('channels называет проект вне projects — ошибка с путём', () => {
		const channel = { channelId: '333333333333333333', projectId: P2 };
		expect(failing(fileOf({ projects: [P1], channels: [channel] }))).toBe(
			'plane-discord: tenants[0].channels[0].projectId is not in projects',
		);
		const listed = fileOf({ projects: [P1, P2], channels: [channel] });
		expect(loadThree(listed).tenants[0]?.channels[0]?.projectId).toBe(P2);
	});

	test('неверное значение сообщается один раз и не участвует в правилах', () => {
		const channel = { channelId: '333333333333333333', projectId: P2 };
		for (const [projects, problem] of [
			['x', 'projects must be an array'],
			[[P1, 'x'], 'projects[1] must be a UUID'],
		] as const)
			expect(failing(fileOf({ projects, channels: [channel] }))).toBe(
				`plane-discord: tenants[0].${problem}`,
			);
		expect(failing(fileOf({ projects: [P1], channels: [{ ...channel, projectId: 'x' }] }))).toBe(
			'plane-discord: tenants[0].channels[0].projectId must be a UUID',
		);
		// Two invalid elements are not one project of two tenants.
		expect(failing(fileOf({ projects: ['x'] }, { projects: ['y'] }))).toBe(
			'plane-discord: tenants[0].projects[0] must be a UUID; tenants[1].projects[0] must be a UUID',
		);
		// Two invalid ids are not one workspace.
		expect(failing(fileOf({ workspaceId: 'x' }, { workspaceId: 'x' }))).toBe(
			'plane-discord: tenants[0].workspaceId must be a UUID; tenants[1].workspaceId must be a UUID',
		);
	});

	test('UUID заглавными в projects и hiddenLabels читаются строчными', () => {
		const file = fileOf({
			projects: [P1.toUpperCase()],
			hiddenLabels: [{ projectId: P1.toUpperCase(), labelId: L1.toUpperCase() }],
		});
		const [tenant] = loadThree(file).tenants;
		expect(tenant?.projects).toEqual([P1]);
		expect(tenant?.hiddenLabels).toEqual([{ projectId: P1, labelId: L1 }]);
	});

	test('без projects и hiddenLabels — null и []', () => {
		const [tenant] = load(EXAMPLE).tenants;
		expect(tenant?.projects).toBeNull();
		expect(tenant?.hiddenLabels).toEqual([]);
	});

	test('hiddenLabels: неверная форма — ошибка с путём', () => {
		for (const [hiddenLabels, problem] of [
			[{}, 'hiddenLabels must be an array'],
			[[{ labelId: L1 }], 'hiddenLabels[0].projectId must be a UUID'],
			[[{ projectId: P1, labelId: 'x' }], 'hiddenLabels[0].labelId must be a UUID'],
			[[{ projectId: P1, labelId: L1, name: 'x' }], 'hiddenLabels[0].name is not a known key'],
		] as const)
			expect(failing(fileOf({ hiddenLabels }))).toBe(`plane-discord: tenants[0].${problem}`);
	});
});

describe('PLANE_SCOPES', () => {
	test('PLANE_SCOPES — тринадцать скоупов регистрации', () => {
		expect(PLANE_SCOPES).toEqual([
			'projects:read',
			'projects.work_items:read',
			'projects.work_items:write',
			'projects.work_items.comments:read',
			'projects.work_items.comments:write',
			'projects.states:read',
			'projects.members:read',
			'projects.modules:read',
			'workspaces.members:read',
			'agents.runs:read',
			'agents.runs:write',
			'agents.run_activities:read',
			'agents.run_activities:write',
		]);
	});
});
