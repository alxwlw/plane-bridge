import { describe, expect, test } from 'bun:test';

import {
	type Env,
	type EnvReader,
	planeConfig,
	type PlaneTenant,
	type TenantReader,
	type Value,
} from '../src/config.ts';

const GOOD_ENV: Env = {
	PLANE_DEMO_PLANE_URL: 'https://plane.example.com/',
	PLANE_DEMO_ACME_PLANE_SECRET: 'acme-secret',
	PLANE_DEMO_BETA_PLANE_SECRET: 'beta-secret',
};
const ACME = {
	id: 'acme',
	workspace: 'example-ws',
	plane: { clientId: 'cid', appInstallationId: 'placeholder' },
};
const BETA = { ...ACME, id: 'beta', workspace: 'example-ws-two' };
const UPPER = 'ABCDEF00-0000-4000-8000-00000000000A';
const LOWER = 'abcdef00-0000-4000-8000-00000000000a';
const OTHER = 'abcdef00-0000-4000-8000-00000000000b';
const DIGITS = { re: /^\d+$/, hint: 'digits only' };

type Over = {
	/** Laid over the good environment; `undefined` unsets a variable. */
	env?: Env;
	/** The value of the file's `tenants` key. */
	tenants?: unknown;
	readFile?: (path: string) => string;
	keys?: { workspace: string; clientId: string; appInstallationId: string };
	own?: (env: EnvReader) => object;
	tenant?: (tenant: TenantReader, env: EnvReader) => object;
};

const load = (over: Over = {}) =>
	planeConfig(
		{
			app: 'plane-demo',
			env: { ...GOOD_ENV, ...over.env },
			readFile: over.readFile ?? (() => JSON.stringify({ tenants: over.tenants ?? [ACME] })),
			...(over.keys === undefined ? {} : { keys: over.keys }),
		},
		{ own: over.own ?? (() => ({})), tenant: over.tenant ?? (() => ({})) },
	);

/** The whole message of the refused config. */
function errorOf(over: Over): string {
	try {
		load(over);
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	return 'loaded';
}

/** What `reader` makes of `x`, a key of the one tenant; without a value the key is absent. */
function read<T>(reader: (x: Value) => T, ...value: [unknown?]): T | undefined {
	const tenant = value.length === 0 ? ACME : { ...ACME, x: value[0] };
	return planeConfig(
		{
			app: 'plane-demo',
			env: GOOD_ENV,
			readFile: () => JSON.stringify({ tenants: [tenant] }),
		},
		{ own: () => ({}), tenant: (t) => ({ x: reader(t.key('x')) }) },
	).tenants[0]?.x;
}

/** The message `reader` ends with on that value of `x`. */
const refused = (reader: (x: Value) => unknown, ...value: [unknown?]): string =>
	errorOf({
		tenants: [value.length === 0 ? ACME : { ...ACME, x: value[0] }],
		tenant: (t) => ({ x: reader(t.key('x')) }),
	});

/** A file with ACME alone, and the paths it was asked for by. */
function recorded() {
	const paths: string[] = [];
	const readFile = (path: string) => {
		paths.push(path);
		return JSON.stringify({ tenants: [ACME] });
	};
	return { paths, readFile };
}

describe('env', () => {
	test('defaults: port 8080, the address without its slash, /config/tenants.json', () => {
		const { paths, readFile } = recorded();
		const config = load({ readFile });
		expect(config.port).toBe(8080);
		expect(config.planeUrl).toBe('https://plane.example.com');
		expect(paths).toEqual(['/config/tenants.json']);
	});

	test('PORT and CONFIG come from env, spaces around them dropped', () => {
		const { paths, readFile } = recorded();
		const config = load({
			env: { PORT: ' 9000 ', PLANE_DEMO_CONFIG: ' /etc/demo.json ' },
			readFile,
		});
		expect(config.port).toBe(9000);
		expect(paths).toEqual(['/etc/demo.json']);
	});

	test('PORT is an integer 1..65535', () => {
		expect(load({ env: { PORT: '1' } }).port).toBe(1);
		expect(load({ env: { PORT: '65535' } }).port).toBe(65_535);
		for (const PORT of ['0', '65536', '1.5', 'x'])
			expect(errorOf({ env: { PORT } })).toBe('plane-demo: PORT must be an integer 1..65535');
	});

	test('a blank variable is an unset one', () => {
		const { paths, readFile } = recorded();
		const config = load({
			env: { PORT: '', PLANE_DEMO_CONFIG: ' ', PLANE_DEMO_DB: ' ', PLANE_DEMO_WEB_URL: '' },
			own: (env) => ({ db: env.optional('DB'), webUrl: env.url('WEB_URL', 'PLANE_URL') }),
			readFile,
		});
		expect(config.port).toBe(8080);
		expect(paths).toEqual(['/config/tenants.json']);
		expect(config).toMatchObject({ db: null, webUrl: 'https://plane.example.com' });
	});

	test('missing variables are one list at the start, the secrets of the tenants included', () => {
		expect(
			errorOf({
				env: { PLANE_DEMO_PLANE_URL: undefined, PLANE_DEMO_ACME_PLANE_SECRET: ' ' },
				tenants: [{ ...ACME, workspace: 5 }],
				own: (env) => ({ token: env.text('TOKEN') }),
			}),
		).toBe(
			'plane-demo: missing env PLANE_DEMO_PLANE_URL, PLANE_DEMO_TOKEN, PLANE_DEMO_ACME_PLANE_SECRET; tenants[0].workspace must be a non-empty string',
		);
	});

	test('a variable asked for twice is named once', () => {
		const own = (env: EnvReader) => ({
			tokens: [env.text('TOKEN'), env.text('TOKEN')],
			webUrl: env.url('WEB_URL', 'PLANE_URL'),
		});
		expect(errorOf({ env: { PLANE_DEMO_PLANE_URL: undefined }, own })).toBe(
			'plane-demo: missing env PLANE_DEMO_PLANE_URL, PLANE_DEMO_TOKEN',
		);
		expect(
			errorOf({ env: { PLANE_DEMO_PLANE_URL: 'plane.example.com', PLANE_DEMO_TOKEN: 't' }, own }),
		).toBe('plane-demo: PLANE_DEMO_PLANE_URL must start with http(s)://');
	});

	test('url: the scheme is required, every trailing slash goes, a set value beats the fallback', () => {
		const own = (env: EnvReader) => ({ webUrl: env.url('WEB_URL', 'PLANE_URL') });
		expect(load({ env: { PLANE_DEMO_WEB_URL: ' http://web.example.com/app/// ' }, own })).toEqual(
			expect.objectContaining({ webUrl: 'http://web.example.com/app' }),
		);
		for (const PLANE_DEMO_WEB_URL of ['web.example.com', 'ftp://web.example.com', '///', 'http://'])
			expect(errorOf({ env: { PLANE_DEMO_WEB_URL }, own })).toBe(
				'plane-demo: PLANE_DEMO_WEB_URL must start with http(s)://',
			);
	});

	test('text and optional take a shape and drop the spaces around the value', () => {
		for (const own of [
			(env: EnvReader) => ({ token: env.text('TOKEN', DIGITS) }),
			(env: EnvReader) => ({ token: env.optional('TOKEN', DIGITS) }),
		]) {
			expect(load({ env: { PLANE_DEMO_TOKEN: ' 123 ' }, own })).toMatchObject({ token: '123' });
			expect(errorOf({ env: { PLANE_DEMO_TOKEN: '12a' }, own })).toBe(
				'plane-demo: PLANE_DEMO_TOKEN must be digits only',
			);
		}
	});

	test('a refused text is an empty string, a refused optional is null', () => {
		const stubs: unknown[] = [];
		const own = (env: EnvReader) => ({
			stubs: stubs.push(
				env.text('TOKEN', DIGITS),
				env.optional('TOKEN', DIGITS),
				env.text('UNSET'),
				env.url('UNSET'),
			),
		});
		expect(errorOf({ env: { PLANE_DEMO_TOKEN: 'x' }, own })).toBe(
			'plane-demo: missing env PLANE_DEMO_UNSET; PLANE_DEMO_TOKEN must be digits only',
		);
		expect(stubs).toEqual(['', null, '', '']);
	});

	test("optional with blank: 'refused': unset is null, blank is a problem", () => {
		const own = (env: EnvReader) => ({
			token: env.optional('TOKEN', undefined, { blank: 'refused' }),
		});
		expect(load({ own })).toMatchObject({ token: null });
		expect(load({ env: { PLANE_DEMO_TOKEN: ' t ' }, own })).toMatchObject({ token: 't' });
		for (const PLANE_DEMO_TOKEN of ['', ' '])
			expect(errorOf({ env: { PLANE_DEMO_TOKEN }, own })).toBe(
				'plane-demo: PLANE_DEMO_TOKEN is set but empty: unset it or give it a value',
			);
	});

	test('scope: the variables of one GitHub App or tenant', () => {
		const env = { PLANE_DEMO_GH_MAIN_KEY: 'main-key', PLANE_DEMO_GH_MAIN_BOT_KEY: 'bot-key' };
		const own = (vars: EnvReader) => ({
			main: vars.scope('GH', 'main').text('KEY'),
			nested: vars.scope('GH').scope('Main', 'bot').text('KEY'),
		});
		expect(load({ env, own })).toMatchObject({ main: 'main-key', nested: 'bot-key' });
		expect(errorOf({ own })).toBe(
			'plane-demo: missing env PLANE_DEMO_GH_MAIN_KEY, PLANE_DEMO_GH_MAIN_BOT_KEY',
		);
	});

	test('scope with a segment that is not a letter and up to 15 letters or digits reads and says nothing', () => {
		for (const name of ['no-dash', '', '1a', 'my_app', 'seventeenletters1'])
			expect(
				load({
					env: { [`PLANE_DEMO_GH_${name.toUpperCase()}_KEY`]: 'set' },
					own: (env) => {
						const app = env.scope('GH', name);
						app.fail('KEY', 'must not be said');
						return {
							text: app.text('KEY'),
							optional: app.optional('KEY'),
							url: app.url('KEY'),
							nested: app.scope('main').text('KEY'),
						};
					},
				}),
			).toMatchObject({ text: '', optional: null, url: '', nested: '' });
	});

	test('fail names the variable, and says nothing over a variable already named', () => {
		const own = (env: EnvReader) => {
			env.text('TOKEN', DIGITS);
			env.fail('TOKEN', 'must be even');
			return {};
		};
		expect(errorOf({ env: { PLANE_DEMO_TOKEN: '3' }, own })).toBe(
			'plane-demo: PLANE_DEMO_TOKEN must be even',
		);
		expect(errorOf({ env: { PLANE_DEMO_TOKEN: 'x' }, own })).toBe(
			'plane-demo: PLANE_DEMO_TOKEN must be digits only',
		);
		expect(errorOf({ own })).toBe('plane-demo: missing env PLANE_DEMO_TOKEN');
	});
});

describe('tenants file', () => {
	test('unreadable or not JSON: the path is named, the content and the cause are not', () => {
		for (const readFile of [
			() => {
				throw new Error('leak-me');
			},
			() => '{"tenants": leak-me}',
		])
			expect(errorOf({ readFile })).toBe(
				'plane-demo: PLANE_DEMO_CONFIG cannot be read as JSON: /config/tenants.json',
			);
	});

	test('the root is {"tenants": [...]} and nothing else', () => {
		for (const root of [[], null, { tenants: {} }, { tenants: [], extra: 1 }, {}])
			expect(errorOf({ readFile: () => JSON.stringify(root) })).toBe(
				'plane-demo: tenants file must be an object {"tenants": [...]}',
			);
	});

	test('a file without tenants is refused', () => {
		expect(errorOf({ tenants: [] })).toBe('plane-demo: tenants file lists no tenant');
	});

	test('a tenant that is not an object is one problem', () => {
		for (const tenant of [5, null, []])
			expect(
				errorOf({
					tenants: [tenant],
					tenant: (t) => ({ ...t.webhook(), locale: t.locale(), token: t.env.text('TOKEN') }),
				}),
			).toBe('plane-demo: tenants[0] must be an object');
	});
});

describe('common keys', () => {
	test('a good tenant, whole; the result needs no cast', () => {
		const config: {
			port: number;
			planeUrl: string;
			dbPath: string;
			tenants: ReadonlyArray<PlaneTenant & { embed: boolean }>;
		} = planeConfig(
			{
				app: 'plane-demo',
				env: { ...GOOD_ENV, PLANE_DEMO_DB: '/data/demo.sqlite' },
				readFile: () => JSON.stringify({ tenants: [{ ...ACME, embed: true }] }),
			},
			{
				own: (env) => ({ dbPath: env.optional('DB') ?? '/data/default.sqlite' }),
				tenant: (t) => ({ embed: t.key('embed').bool() }),
			},
		);
		expect(config).toEqual({
			port: 8080,
			planeUrl: 'https://plane.example.com',
			dbPath: '/data/demo.sqlite',
			tenants: [
				{
					id: 'acme',
					workspace: 'example-ws',
					auth: { clientId: 'cid', clientSecret: 'acme-secret', appInstallationId: 'placeholder' },
					embed: true,
				},
			],
		});
	});

	test('keys: a file that keeps the common keys flat', () => {
		const keys = {
			workspace: 'workspaceSlug',
			clientId: 'clientId',
			appInstallationId: 'installationId',
		};
		const flat = { id: 'acme', workspaceSlug: 'flat-ws', clientId: 'flat-cid' };
		expect(load({ keys, tenants: [{ ...flat, installationId: UPPER }] }).tenants).toEqual([
			{
				id: 'acme',
				workspace: 'flat-ws',
				auth: { clientId: 'flat-cid', clientSecret: 'acme-secret', appInstallationId: LOWER },
			},
		]);
		expect(errorOf({ keys, tenants: [{ ...flat, installationId: ' ' }] })).toBe(
			'plane-demo: tenants[0].installationId must be a non-empty string',
		);
	});

	test('id: a-z, then up to 15 of a-z0-9', () => {
		const id = 'abcdefghijklmn01';
		expect(
			load({
				env: { PLANE_DEMO_ABCDEFGHIJKLMN01_PLANE_SECRET: 'long-secret' },
				tenants: [{ ...ACME, id }],
			}).tenants[0],
		).toMatchObject({ id, auth: { clientSecret: 'long-secret' } });
		for (const bad of [`${id}2`, 'Acme', '1a', 'a-b'])
			expect(errorOf({ tenants: [{ ...ACME, id: bad }] })).toBe(
				'plane-demo: tenants[0].id must be a-z then up to 15 of a-z0-9',
			);
	});

	test('an id in the wrong case still names its variables; an id of another shape does not', () => {
		const env = { PLANE_DEMO_ACME_PLANE_SECRET: undefined };
		expect(errorOf({ env, tenants: [{ ...ACME, id: 'Acme' }] })).toBe(
			'plane-demo: missing env PLANE_DEMO_ACME_PLANE_SECRET; tenants[0].id must be a-z then up to 15 of a-z0-9',
		);
		for (const id of ['a-b', 5])
			expect(errorOf({ env, tenants: [{ ...ACME, id }] })).toBe(
				'plane-demo: tenants[0].id must be a-z then up to 15 of a-z0-9',
			);
	});

	test('a repeated id is a duplicate; a repeated bad id is not', () => {
		expect(errorOf({ tenants: [ACME, ACME] })).toBe('plane-demo: tenants[1].id is a duplicate');
		const blank = { ...ACME, id: '' };
		expect(errorOf({ tenants: [blank, blank] })).toBe(
			'plane-demo: tenants[0].id must be a-z then up to 15 of a-z0-9; tenants[1].id must be a-z then up to 15 of a-z0-9',
		);
	});

	test('appInstallationId: a UUID goes to lower case, a placeholder stays as written', () => {
		const installed = (appInstallationId: string) =>
			load({ tenants: [{ ...ACME, plane: { clientId: 'cid', appInstallationId } }] }).tenants[0]
				?.auth.appInstallationId;
		expect(installed(UPPER)).toBe(LOWER);
		expect(installed('Placeholder')).toBe('Placeholder');
	});

	test('locale: en by default, en or ru, anything else is refused', () => {
		const tenant = (t: TenantReader) => ({ locale: t.locale() });
		expect(load({ tenant }).tenants[0]).toMatchObject({ locale: 'en' });
		for (const locale of ['en', 'ru'])
			expect(load({ tenants: [{ ...ACME, locale }], tenant }).tenants[0]).toMatchObject({ locale });
		for (const locale of ['RU', 'en-US', '', null, 1])
			expect(errorOf({ tenants: [{ ...ACME, locale }], tenant })).toBe(
				'plane-demo: tenants[0].locale must be one of en, ru',
			);
	});

	describe('webhook', () => {
		const env = {
			PLANE_DEMO_ACME_WEBHOOK_SECRET: 'acme-hook',
			PLANE_DEMO_BETA_WEBHOOK_SECRET: 'b',
		};
		const tenant = (t: TenantReader) => t.webhook();
		const hooked = { ...ACME, workspaceId: UPPER };

		test('workspaceId in lower case, its own secret, 72 hours of silence', () => {
			expect(load({ env, tenants: [hooked], tenant }).tenants[0]).toMatchObject({
				workspaceId: LOWER,
				webhookSecret: 'acme-hook',
				silenceHours: 72,
			});
		});

		test('workspaceId is a UUID', () => {
			for (const workspaceId of ['placeholder', `${LOWER}0`, 5, undefined])
				expect(errorOf({ env, tenants: [{ ...ACME, workspaceId }], tenant })).toBe(
					'plane-demo: tenants[0].workspaceId must be a UUID',
				);
		});

		test('silenceHours is an integer 1..720', () => {
			for (const silenceHours of [1, 720])
				expect(
					load({ env, tenants: [{ ...hooked, silenceHours }], tenant }).tenants[0],
				).toMatchObject({ silenceHours });
			for (const silenceHours of [0, 721, 1.5, '5', null])
				expect(errorOf({ env, tenants: [{ ...hooked, silenceHours }], tenant })).toBe(
					'plane-demo: tenants[0].silenceHours must be an integer 1..720',
				);
		});

		test('PLANE_SECRET does not stand in for WEBHOOK_SECRET', () => {
			expect(errorOf({ tenants: [hooked], tenant })).toBe(
				'plane-demo: missing env PLANE_DEMO_ACME_WEBHOOK_SECRET',
			);
		});

		test('one workspaceId in two cases is a duplicate, within one call only', () => {
			const twice = [hooked, { ...BETA, workspaceId: LOWER }];
			expect(errorOf({ env, tenants: twice, tenant })).toBe(
				'plane-demo: tenants[1].workspaceId is a duplicate',
			);
			// Both sets of seen values start empty in the next call.
			expect(load({ env, tenants: [hooked], tenant }).tenants).toHaveLength(1);
			expect(load({ env, tenants: [hooked], tenant }).tenants).toHaveLength(1);
		});

		test('webhook: a repeated workspaceId is a duplicate by default', () => {
			const twice = [hooked, { ...BETA, workspaceId: UPPER }];
			for (const read of [tenant, (t: TenantReader) => t.webhook({ sharedWorkspace: false })])
				expect(errorOf({ env, tenants: twice, tenant: read })).toBe(
					'plane-demo: tenants[1].workspaceId is a duplicate',
				);
		});

		test('webhook({ sharedWorkspace: true }): two tenants may name one workspace', () => {
			const shared = (t: TenantReader) => t.webhook({ sharedWorkspace: true });
			const twice = [hooked, { ...BETA, workspaceId: LOWER }];
			expect(load({ env, tenants: twice, tenant: shared }).tenants).toMatchObject([
				{ id: 'acme', workspaceId: LOWER },
				{ id: 'beta', workspaceId: LOWER },
			]);
			expect(errorOf({ env, tenants: [{ ...ACME, workspaceId: 'x' }], tenant: shared })).toBe(
				'plane-demo: tenants[0].workspaceId must be a UUID',
			);
		});
	});

	test('hiddenProjects: none by default, a list of UUIDs in lower case', () => {
		const tenant = (t: TenantReader) => ({ hidden: t.hiddenProjects() });
		const hide = (hiddenProjects: unknown) => ({ tenants: [{ ...ACME, hiddenProjects }], tenant });
		expect(load({ tenant }).tenants[0]).toMatchObject({ hidden: [] });
		expect(load(hide([UPPER, OTHER])).tenants[0]).toMatchObject({ hidden: [LOWER, OTHER] });
		for (const bad of [null, {}])
			expect(errorOf(hide(bad))).toBe('plane-demo: tenants[0].hiddenProjects must be an array');
		for (const bad of [[5], [[LOWER]]])
			expect(errorOf(hide(bad))).toBe('plane-demo: tenants[0].hiddenProjects[0] must be a UUID');
	});

	test('a common key the app does not read is not a known key', () => {
		for (const [key, value] of [
			['locale', 'en'],
			['silenceHours', 72],
			['hiddenProjects', []],
		] as const)
			expect(errorOf({ tenants: [{ ...ACME, [key]: value }] })).toBe(
				`plane-demo: tenants[0].${key} is not a known key`,
			);
	});
});

describe('rules', () => {
	test('an unread key is unknown at every level, after the problems of the fields', () => {
		expect(
			errorOf({
				tenants: [
					{
						extra: 1,
						...ACME,
						plane: { ...ACME.plane, secret: 's' },
						rooms: [{ name: 'a' }, { size: 3, name: 5 }],
					},
				],
				tenant: (t) => ({ rooms: t.key('rooms').list((room) => room.key('name').str()) }),
			}),
		).toBe(
			`plane-demo: ${[
				'tenants[0].rooms[1].name must be a non-empty string',
				'tenants[0].extra is not a known key',
				'tenants[0].plane.secret is not a known key',
				'tenants[0].rooms[1].size is not a known key',
			].join('; ')}`,
		);
	});

	test('a typo in an optional key is reported, not read as the default', () => {
		expect(
			errorOf({
				env: { PLANE_DEMO_ACME_WEBHOOK_SECRET: 'acme-hook' },
				tenants: [{ ...ACME, workspaceId: LOWER, silenceHour: 5 }],
				tenant: (t) => t.webhook(),
			}),
		).toBe('plane-demo: tenants[0].silenceHour is not a known key');
	});

	test('a broken or absent object is one problem, whatever is read under it', () => {
		expect(errorOf({ tenants: [{ ...ACME, plane: 'x' }] })).toBe(
			'plane-demo: tenants[0].plane must be an object',
		);
		const stubs: unknown[] = [];
		const all = (box: Value) => {
			const under = box.key('a').key('b');
			under.fail('must not be said');
			stubs.push(
				under.str(),
				under.uuid(),
				under.planeId(),
				under.int(1, 5),
				under.bool(),
				under.oneOf(['first', 'second']),
				under.list((item) => item.str()),
				under.entries((value) => value.str()),
				under.or('fallback', (value) => value.str()),
				under.nullable((value) => value.str()),
				under.unique(new Set(['']), (value) => value.str()),
			);
		};
		const message = 'plane-demo: tenants[0].x must be an object';
		for (const value of ['text', 5, null, []]) expect(refused(all, value)).toBe(message);
		expect(refused(all)).toBe(message);
		expect(stubs.slice(0, 11)).toEqual(['', '', '', 0, false, 'first', [], [], '', '', '']);
	});

	test('a key read by the module and by the app: one problem, or the value for both', () => {
		const slugs = () => {
			const seen = new Set<unknown>();
			return (t: TenantReader) => ({ slug: t.key('workspace').unique(seen, (v) => v.str()) });
		};
		const broken = { ...ACME, workspace: 5 };
		expect(errorOf({ tenants: [broken], tenant: slugs() })).toBe(
			'plane-demo: tenants[0].workspace must be a non-empty string',
		);
		expect(errorOf({ tenants: [broken, { ...BETA, workspace: 5 }], tenant: slugs() })).toBe(
			'plane-demo: tenants[0].workspace must be a non-empty string; tenants[1].workspace must be a non-empty string',
		);
		expect(load({ tenant: slugs() }).tenants[0]).toMatchObject({
			workspace: 'example-ws',
			slug: 'example-ws',
		});
		expect(
			errorOf({ tenants: [ACME, { ...BETA, workspace: 'example-ws' }], tenant: slugs() }),
		).toBe('plane-demo: tenants[1].workspace is a duplicate');
	});

	test('a list or an object read twice says each problem once', () => {
		const names = (x: Value) => x.list((item) => item.key('name').str());
		expect(refused((x) => [names(x), names(x)], [{ name: 1 }, 'x'])).toBe(
			'plane-demo: tenants[0].x[0].name must be a non-empty string; tenants[0].x[1] must be an object',
		);
		expect(read((x) => x.key('a') === x.key('a'), { a: 1 })).toBe(true);
	});

	test('str keeps the value as written and takes a shape', () => {
		expect(read((x) => x.str(), ' x ')).toBe(' x ');
		for (const value of ['   ', '', 5, null, ['x']])
			expect(refused((x) => x.str(), value)).toBe(
				'plane-demo: tenants[0].x must be a non-empty string',
			);
		expect(refused((x) => x.str())).toBe('plane-demo: tenants[0].x must be a non-empty string');
		const digits = (x: Value) => x.str(DIGITS);
		expect(read(digits, '12')).toBe('12');
		for (const value of ['1a', ' ', 12])
			expect(refused(digits, value)).toBe('plane-demo: tenants[0].x must be digits only');
	});

	test('bool, oneOf and int', () => {
		expect(read((x) => x.bool(), false)).toBe(false);
		expect(read((x) => x.bool(), true)).toBe(true);
		for (const value of ['true', 0, null])
			expect(refused((x) => x.bool(), value)).toBe('plane-demo: tenants[0].x must be a boolean');

		const pick = (x: Value) => x.oneOf(['low', 'high']);
		expect(read(pick, 'high')).toBe('high');
		for (const value of ['High', 1])
			expect(refused(pick, value)).toBe('plane-demo: tenants[0].x must be one of low, high');
		expect(refused((x) => x.oneOf([]), 'low')).toBe('oneOf needs at least one name');

		expect(read((x) => x.int(1), 1)).toBe(1);
		expect(read((x) => x.int(1), 1_000_001)).toBe(1_000_001);
		for (const value of [0, 1.5, '1', 2 ** 53])
			expect(refused((x) => x.int(1), value)).toBe(
				'plane-demo: tenants[0].x must be an integer of 1 or more',
			);
		expect(refused((x) => x.int(2, 4), 5)).toBe('plane-demo: tenants[0].x must be an integer 2..4');
	});

	test('list keeps the order and names the item', () => {
		const words = (x: Value) => x.list((item) => item.str());
		expect(read(words, ['b', 'a'])).toEqual(['b', 'a']);
		expect(refused(words, ['b', 5])).toBe('plane-demo: tenants[0].x[1] must be a non-empty string');
		for (const value of ['b', { 0: 'b' }, null])
			expect(refused(words, value)).toBe('plane-demo: tenants[0].x must be an array');
	});

	test('or: only an absent key takes the fallback', () => {
		const flag = (x: Value) => x.or('none', (value) => value.bool());
		expect(read(flag)).toBe('none');
		expect(read(flag, false)).toBe(false);
		expect(refused(flag, null)).toBe('plane-demo: tenants[0].x must be a boolean');
	});

	test('nullable: null is null, an absent key is a problem unless or takes it', () => {
		const name = (x: Value) => x.nullable((value) => value.str());
		expect(read(name, null)).toBeNull();
		expect(read(name, 'a')).toBe('a');
		expect(refused(name, 5)).toBe('plane-demo: tenants[0].x must be a non-empty string');
		expect(refused(name)).toBe('plane-demo: tenants[0].x must be a non-empty string');
		expect(read((x) => x.or(null, name))).toBeNull();
	});

	test('unique with keyOf names the second object', () => {
		const rules = (x: Value) => {
			const seen = new Set<unknown>();
			return x.list((item) =>
				item.unique(
					seen,
					(rule) => ({ repo: rule.key('repo').str(), name: rule.key('name').str() }),
					(rule) => `${rule.repo.toLowerCase()} ${rule.name}`,
				),
			);
		};
		const first = { repo: 'acme/api', name: 'build' };
		expect(read(rules, [first, { ...first, name: 'lint' }])).toEqual([
			first,
			{ ...first, name: 'lint' },
		]);
		expect(refused(rules, [first, { ...first, repo: 'Acme/API' }])).toBe(
			'plane-demo: tenants[0].x[1] is a duplicate',
		);
	});

	test('unique does not remember or compare what was not read', () => {
		const seen = new Set<unknown>();
		const names = (x: Value) =>
			x.list((item) =>
				item
					.key('box')
					.key('name')
					.unique(seen, (name) => name.or('main', (value) => value.str())),
			);
		expect(refused(names, [{ box: 'x' }, { box: 'x' }, { box: { name: 'main' } }])).toBe(
			'plane-demo: tenants[0].x[0].box must be an object; tenants[0].x[1].box must be an object',
		);
		expect([...seen]).toEqual(['main']);
	});

	test('unique does not compare what came from a missing variable or a silent reader', () => {
		const once = (reader: (env: EnvReader) => unknown) => {
			const seen = new Set<unknown>();
			return (t: TenantReader) => ({ key: t.unique(seen, () => reader(t.env)) });
		};
		const key = (env: EnvReader) => env.text('KEY');
		expect(errorOf({ tenants: [ACME, BETA], tenant: once(key) })).toBe(
			'plane-demo: missing env PLANE_DEMO_ACME_KEY, PLANE_DEMO_BETA_KEY',
		);
		const env = { PLANE_DEMO_ACME_KEY: 'same', PLANE_DEMO_BETA_KEY: 'same' };
		expect(errorOf({ env, tenants: [ACME, BETA], tenant: once(key) })).toBe(
			'plane-demo: tenants[1] is a duplicate',
		);
		const silent = ['a-b', 'c-d'].map((id) => ({ ...ACME, id }));
		for (const reader of [
			key,
			(vars: EnvReader) => vars.optional('KEY'),
			(vars: EnvReader) => vars.url('KEY'),
			(vars: EnvReader) => vars.scope('main').text('KEY'),
			(vars: EnvReader) => vars.fail('KEY', 'must not be said'),
		])
			expect(errorOf({ tenants: silent, tenant: once(reader) })).toBe(
				'plane-demo: tenants[0].id must be a-z then up to 15 of a-z0-9; tenants[1].id must be a-z then up to 15 of a-z0-9',
			);
	});

	test('entries: pairs in the order of the file, any key but the unsafe ones', () => {
		const table = (x: Value) => x.entries((value, name) => `${name}=${value.str()}`);
		expect(read(table, { 'In Review': 'b', Done: 'a' })).toEqual([
			['In Review', 'In Review=b'],
			['Done', 'Done=a'],
		]);
		for (const value of ['x', [], null])
			expect(refused(table, value)).toBe('plane-demo: tenants[0].x must be an object');
		for (const key of ['__proto__', 'constructor', 'prototype']) {
			const names: string[] = [];
			expect(
				errorOf({
					readFile: () =>
						JSON.stringify({ tenants: [{ ...ACME, x: 'X' }] }).replace(
							'"X"',
							`{"${key}": {"leak-me": 1}, "Done": "a"}`,
						),
					tenant: (t) => t.key('x').entries((_, name) => names.push(name)),
				}),
			).toBe(`plane-demo: tenants[0].x.${key} is not an allowed key`);
			expect(names).toEqual(['Done']);
		}
	});

	test('objects inside entries have unknown keys of their own', () => {
		expect(
			refused((x) => x.entries((row) => row.key('state').str()), {
				QA: { state: 'Done', stat: 1 },
			}),
		).toBe('plane-demo: tenants[0].x.QA.stat is not a known key');
	});

	test('a key of Object.prototype is absent unless the file has it', () => {
		expect(read((x) => x.key('constructor').or('none', (value) => value.str()), {})).toBe('none');
		expect(
			errorOf({
				readFile: () =>
					JSON.stringify({ tenants: [ACME] }).replace('{"id"', '{"__proto__": {}, "id"'),
			}),
		).toBe('plane-demo: tenants[0].__proto__ is not a known key');
	});

	test('fail names the path, and says nothing over a value already named', () => {
		const even = (x: Value) => {
			if (x.int(1) % 2 === 1) x.fail('must be even');
			else x.fail('must be odd');
		};
		expect(refused(even, 3)).toBe('plane-demo: tenants[0].x must be even');
		expect(refused(even, 'x')).toBe('plane-demo: tenants[0].x must be an integer of 1 or more');
	});

	test('one run lists every problem of the env and of every tenant', () => {
		expect(
			errorOf({
				env: { PORT: 'x' },
				tenants: [
					{ ...ACME, plane: { clientId: ' ', appInstallationId: 'placeholder' } },
					{ ...BETA, workspace: null, extra: 1 },
				],
			}),
		).toBe(
			`plane-demo: ${[
				'PORT must be an integer 1..65535',
				'tenants[0].plane.clientId must be a non-empty string',
				'tenants[1].workspace must be a non-empty string',
				'tenants[1].extra is not a known key',
			].join('; ')}`,
		);
	});

	test('the message never carries a value', () => {
		const message = errorOf({
			env: {
				PORT: 'leak-me',
				PLANE_DEMO_PLANE_URL: 'leak-me',
				PLANE_DEMO_TOKEN: 'leak-me',
				PLANE_DEMO_ACME_KEY: 'leak-me',
			},
			tenants: [
				{
					...ACME,
					id: 'Acme',
					locale: 'leak-me',
					workspaceId: 'leak-me',
					silenceHours: 'leak-me',
					hiddenProjects: ['leak-me'],
					flag: 'leak-me',
					digits: 'leak-me',
					box: 'leak-me',
					extra: 'leak-me',
				},
			],
			own: (env) => ({ token: env.text('TOKEN', DIGITS) }),
			tenant: (t) => ({
				...t.webhook(),
				locale: t.locale(),
				hidden: t.hiddenProjects(),
				key: t.env.optional('KEY', DIGITS),
				flag: t.key('flag').bool(),
				digits: t.key('digits').str(DIGITS),
				box: t.key('box').key('name').str(),
			}),
		});
		expect(message.split('; ')).toEqual([
			'plane-demo: missing env PLANE_DEMO_ACME_WEBHOOK_SECRET',
			'PLANE_DEMO_PLANE_URL must start with http(s)://',
			'PORT must be an integer 1..65535',
			'PLANE_DEMO_TOKEN must be digits only',
			'tenants[0].id must be a-z then up to 15 of a-z0-9',
			'tenants[0].workspaceId must be a UUID',
			'tenants[0].silenceHours must be an integer 1..720',
			'tenants[0].locale must be one of en, ru',
			'tenants[0].hiddenProjects[0] must be a UUID',
			'PLANE_DEMO_ACME_KEY must be digits only',
			'tenants[0].flag must be a boolean',
			'tenants[0].digits must be digits only',
			'tenants[0].box must be an object',
			'tenants[0].extra is not a known key',
		]);
		expect(message).not.toContain('leak-me');
	});
});
