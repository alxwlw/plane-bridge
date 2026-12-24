// What only plane-hooks reads. Env, the tenants file and the common keys are tested in packages/plane-app.
import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DEFAULT_PRIORITY, loadServiceConfig, matchRepo, type RepoRule } from '../src/config.ts';
import { TEST_KEY_PEM, tenantOf } from './config-fixture.ts';

const EXAMPLE = readFileSync(new URL('../tenants.example.json', import.meta.url), 'utf8');
const KEY_B64 = Buffer.from(TEST_KEY_PEM).toString('base64');
const TOKEN = `ph_${'a'.repeat(48)}`;

const ENV: Record<string, string> = {
	PLANE_HOOKS_PLANE_URL: 'https://plane.example.com/',
	PLANE_HOOKS_PUBLIC_URL: 'https://hooks.example.com',
	PLANE_HOOKS_ACME_PLANE_SECRET: 'plane-secret',
	PLANE_HOOKS_ACME_GRAFANA_TOKEN: TOKEN,
	PLANE_HOOKS_ACME_VERCEL_SECRET: 'vercel-secret',
	PLANE_HOOKS_ACME_DOKPLOY_SECRET: 'dokploy-secret',
	PLANE_HOOKS_GH_ACME_PRIVATE_KEY: KEY_B64,
	PLANE_HOOKS_GH_ACME_WEBHOOK_SECRET: 'gh-secret',
};

type Json = Record<string, any>;
function example(): Json {
	return JSON.parse(EXAMPLE);
}
/** Loads a config whose tenants file is `file` (an object, edited by `edit`) under `env`. */
function load(
	edit: (file: Json) => void = () => {},
	env: Record<string, string | undefined> = ENV,
) {
	const file = example();
	edit(file);
	return loadServiceConfig(env, () => JSON.stringify(file));
}
function message(
	edit: (file: Json) => void = () => {},
	env: Record<string, string | undefined> = ENV,
): string {
	try {
		load(edit, env);
	} catch (err) {
		return (err as Error).message;
	}
	throw new Error('expected loadServiceConfig to throw');
}
const without = (...names: string[]) =>
	Object.fromEntries(Object.entries(ENV).filter(([name]) => !names.includes(name)));

describe('loadServiceConfig', () => {
	test('пример tenants.example.json грузится целиком', () => {
		expect(loadServiceConfig(ENV, () => EXAMPLE)).toEqual({
			port: 8080,
			planeUrl: 'https://plane.example.com',
			publicUrl: 'https://hooks.example.com',
			dbPath: '/data/plane-hooks.sqlite',
			tenants: [
				tenantOf({
					locale: 'en',
					incidents: { project: 'INC', priority: DEFAULT_PRIORITY, labels: ['team-acme'] },
				}),
			],
		});
	});

	test('locale, PUBLIC_URL и DB тенанта и службы доходят до Config', () => {
		const config = load((file) => (file.tenants[0].locale = 'ru'), {
			...ENV,
			PLANE_HOOKS_PUBLIC_URL: 'https://other.example.com/',
			PLANE_HOOKS_DB: '/srv/hooks.sqlite',
		});
		expect(config.tenants[0]?.locale).toBe('ru');
		expect(config.publicUrl).toBe('https://other.example.com');
		expect(config.dbPath).toBe('/srv/hooks.sqlite');
	});

	test('PUBLIC_URL обязателен и начинается с http(s)://', () => {
		expect(message(() => {}, without('PLANE_HOOKS_PUBLIC_URL'))).toBe(
			'plane-hooks: missing env PLANE_HOOKS_PUBLIC_URL',
		);
		expect(message(() => {}, { ...ENV, PLANE_HOOKS_PUBLIC_URL: 'hooks.example.com' })).toBe(
			'plane-hooks: PLANE_HOOKS_PUBLIC_URL must start with http(s)://',
		);
	});

	test('секреты приложения и значения из файла не попадают в сообщение', () => {
		const env = {
			...without('PLANE_HOOKS_GH_ACME_WEBHOOK_SECRET'),
			PLANE_HOOKS_ACME_GRAFANA_TOKEN: 'leak-token',
			PLANE_HOOKS_ACME_VERCEL_SECRET: ' ',
			PLANE_HOOKS_GH_ACME_PRIVATE_KEY: 'leak-key',
		};
		const text = message((file) => (file.tenants[0].delivery.repos[0].repo = 'leak-repo'), env);
		expect(text.split('; ')).toEqual([
			'plane-hooks: missing env PLANE_HOOKS_GH_ACME_WEBHOOK_SECRET',
			'PLANE_HOOKS_ACME_GRAFANA_TOKEN must be ph_<48 lowercase hex>',
			'PLANE_HOOKS_ACME_VERCEL_SECRET is set but empty: unset it or give it a value',
			'PLANE_HOOKS_GH_ACME_PRIVATE_KEY must be an RSA private key in PEM, base64 on one line',
			'tenants[0].delivery.repos[0].repo must be owner/name or owner/*',
		]);
		expect(text).not.toContain('leak');
	});

	test('appInstallationId заглавными читается строчными', () => {
		const config = load(
			(file) => (file.tenants[0].plane.appInstallationId = 'ABCDEF00-0000-4000-8000-00000000000A'),
		);
		expect(config.tenants[0]?.auth.appInstallationId).toBe('abcdef00-0000-4000-8000-00000000000a');
	});

	test('не задан — вход выключен', () => {
		const config = load(() => {}, without('PLANE_HOOKS_ACME_DOKPLOY_SECRET'));
		expect(config.tenants[0]?.inputs).toEqual({
			grafana: TOKEN,
			vercel: 'vercel-secret',
			dokploy: null,
		});
	});

	test('checks.runs: правила с разным app, name или repo — не повторы', () => {
		const config = load((f) => {
			const base = f.tenants[0].checks.runs[0];
			f.tenants[0].checks.runs.push(
				{ ...base, name: 'Workers Builds: web' },
				{ ...base, app: 'other-app' },
				{ ...base, repo: 'acme/web' },
			);
		});
		expect(config.tenants[0]?.checks.map((r) => [r.repo, r.app, r.name])).toEqual([
			['acme/api', 'cloudflare-workers-and-pages', 'Workers Builds: api'],
			['acme/api', 'cloudflare-workers-and-pages', 'Workers Builds: web'],
			['acme/api', 'other-app', 'Workers Builds: api'],
			['acme/web', 'cloudflare-workers-and-pages', 'Workers Builds: api'],
		]);
	});

	test('тенант только с Grafana (github [], delivery null) грузится', () => {
		const config = load(
			(file) => {
				file.tenants[0].github = [];
				delete file.tenants[0].delivery;
				delete file.tenants[0].dokploy;
				delete file.tenants[0].checks;
				delete file.tenants[0].silenceHours;
			},
			without(
				'PLANE_HOOKS_ACME_VERCEL_SECRET',
				'PLANE_HOOKS_ACME_DOKPLOY_SECRET',
				'PLANE_HOOKS_GH_ACME_PRIVATE_KEY',
				'PLANE_HOOKS_GH_ACME_WEBHOOK_SECRET',
			),
		);
		expect(config.tenants[0]).toEqual(
			tenantOf({
				locale: 'en',
				github: [],
				delivery: null,
				dokploy: [],
				checks: [],
				silenceHours: {},
				inputs: { grafana: TOKEN, vercel: null, dokploy: null },
				incidents: { project: 'INC', priority: DEFAULT_PRIORITY, labels: ['team-acme'] },
			}),
		);
	});

	test('Grafana-токен — ph_ и 48 hex; непрочитанный токен проекта инцидентов не требует', () => {
		expect(
			message((file) => delete file.tenants[0].incidents, {
				...ENV,
				PLANE_HOOKS_ACME_GRAFANA_TOKEN: 'ph_123',
			}),
		).toBe('plane-hooks: PLANE_HOOKS_ACME_GRAFANA_TOKEN must be ph_<48 lowercase hex>');
	});

	test('вход инцидентов без проекта инцидентов — ошибка', () => {
		expect(message((file) => delete file.tenants[0].incidents)).toBe(
			'plane-hooks: tenants[0].incidents is required for grafana',
		);
	});

	test('сломанный incidents при Grafana — одна проблема', () => {
		expect(message((file) => (file.tenants[0].incidents = 'INC'))).toBe(
			'plane-hooks: tenants[0].incidents must be an object',
		);
	});

	test('ключ GitHub App — base64 PEM', () => {
		const text = message(() => {}, { ...ENV, PLANE_HOOKS_GH_ACME_PRIVATE_KEY: 'bm90LWEta2V5' });
		expect(text).toContain('PLANE_HOOKS_GH_ACME_PRIVATE_KEY');
		expect(text).not.toContain('bm90LWEta2V5');
	});

	test('ключ GitHub App — именно RSA', () => {
		const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
			type: 'pkcs8',
			format: 'pem',
		});
		expect(
			message(() => {}, {
				...ENV,
				PLANE_HOOKS_GH_ACME_PRIVATE_KEY: Buffer.from(ec).toString('base64'),
			}),
		).toContain('PLANE_HOOKS_GH_ACME_PRIVATE_KEY');
	});

	test('имена и id App уникальны во всех тенантах, прочие имена — внутри тенанта', () => {
		const text = message(
			(file) => {
				const second = structuredClone(file.tenants[0]);
				second.id = 'beta';
				file.tenants.push(second);
			},
			{ ...ENV, PLANE_HOOKS_BETA_PLANE_SECRET: 'beta-secret' },
		);
		expect(text.split('; ')).toEqual([
			'plane-hooks: tenants[1].github[0].name is a duplicate',
			'tenants[1].github[0].appId is a duplicate',
		]);
	});

	test('appId: наименьший — 1', () => {
		expect(load((file) => (file.tenants[0].github[0].appId = 1)).tenants[0]?.github[0]?.appId).toBe(
			1,
		);
	});

	test('имя App не в том регистре всё равно называет свои переменные', () => {
		expect(
			message(
				(file) => (file.tenants[0].github[0].name = 'Main'),
				without('PLANE_HOOKS_GH_ACME_PRIVATE_KEY', 'PLANE_HOOKS_GH_ACME_WEBHOOK_SECRET'),
			),
		).toBe(
			`plane-hooks: ${[
				'missing env PLANE_HOOKS_GH_MAIN_PRIVATE_KEY, PLANE_HOOKS_GH_MAIN_WEBHOOK_SECRET',
				'tenants[0].github[0].name must be a-z then up to 15 of a-z0-9',
			].join('; ')}`,
		);
	});

	test('имя App, негодное для переменной, — одна проблема', () => {
		for (const name of ['a-b', 5, undefined])
			expect(message((file) => (file.tenants[0].github[0].name = name))).toBe(
				'plane-hooks: tenants[0].github[0].name must be a-z then up to 15 of a-z0-9',
			);
	});

	test('repo — owner/name или owner/*', () => {
		const text = message((file) => {
			file.tenants[0].delivery.repos[0].repo = 'acme';
			file.tenants[0].delivery.repos[1].repo = 'acme/**';
		});
		expect(text).toContain('tenants[0].delivery.repos[0].repo');
		expect(text).toContain('tenants[0].delivery.repos[1].repo');
	});

	test('окружения репозитория не повторяются', () => {
		expect(
			message((file) => {
				file.tenants[0].delivery.repos[0].environments[1].name = 'staging';
			}),
		).toContain('tenants[0].delivery.repos[0].environments[1].name is a duplicate');
	});

	test('одно окружение в разных репозиториях — не повтор', () => {
		const config = load((file) => {
			file.tenants[0].delivery.repos[1].environments = [{ name: 'staging', state: 'On staging' }];
		});
		expect(config.tenants[0]?.delivery?.repos[1]?.environments).toEqual([
			{ name: 'staging', state: 'On staging', release: false },
		]);
	});

	test('ключи projects — идентификаторы проектов', () => {
		expect(
			message((file) => {
				file.tenants[0].delivery.projects = { qa: { Done: 'X' } };
			}),
		).toContain('tenants[0].delivery.projects.qa');
	});

	test('projects: null — состояние в проекте не ставится', () => {
		const config = load((file) => {
			file.tenants[0].delivery.projects = { QA: { Done: null } };
		});
		expect(config.tenants[0]?.delivery?.projects).toEqual({ QA: { Done: null } });
	});

	test.each(['GRAFANA_TOKEN', 'VERCEL_SECRET', 'DOKPLOY_SECRET'])(
		'заданный пустым %s — ошибка старта, называет переменную',
		(input) => {
			const name = `PLANE_HOOKS_ACME_${input}`;
			for (const value of ['', ' '])
				expect(message(() => {}, { ...ENV, [name]: value })).toBe(
					`plane-hooks: ${name} is set but empty: unset it or give it a value`,
				);
		},
	);

	test('projects: ключ __proto__ — ошибка с путём на обоих уровнях', () => {
		const withProjects = (projects: string) => () =>
			loadServiceConfig(ENV, () => {
				const file = example();
				file.tenants[0].delivery.projects = 'PROJECTS';
				return JSON.stringify(file).replace('"PROJECTS"', projects);
			});
		expect(withProjects('{"QA":{"__proto__":"X"}}')).toThrow(
			'tenants[0].delivery.projects.QA.__proto__ is not an allowed key',
		);
		expect(withProjects('{"__proto__":{"Done":"X"}}')).toThrow(
			'tenants[0].delivery.projects.__proto__ is not an allowed key',
		);
	});

	test('silenceHours — только известные входы, 1..720', () => {
		const text = message((file) => {
			file.tenants[0].silenceHours = { vercel: 0, deploy: 5, github: 0 };
		});
		expect(text).toContain('tenants[0].silenceHours.vercel');
		expect(text).toContain('tenants[0].silenceHours.deploy is not a known key');
		expect(text).toContain('tenants[0].silenceHours.github must be an integer 1..720');
	});

	test('silenceHours: каждый из четырёх входов грузится, неназванный отсутствует', () => {
		const silence = (hours: unknown) =>
			load((file) => (file.tenants[0].silenceHours = hours)).tenants[0]?.silenceHours;
		expect(silence({ github: 24 })).toStrictEqual({ github: 24 });
		expect(silence({ grafana: 1, vercel: 720, dokploy: 2, github: 3 })).toStrictEqual({
			grafana: 1,
			vercel: 720,
			dokploy: 2,
			github: 3,
		});
		expect(silence({})).toStrictEqual({});
	});

	const shapeCases: Array<[string, (file: Json) => void, string]> = [
		[
			'projects = []',
			(f) => (f.tenants[0].delivery.projects = []),
			'delivery.projects must be an object',
		],
		[
			'projects = 5',
			(f) => (f.tenants[0].delivery.projects = 5),
			'delivery.projects must be an object',
		],
		[
			'github = [null]',
			(f) => (f.tenants[0].github = [null]),
			'tenants[0].github[0] must be an object',
		],
		[
			'incidents = null',
			(f) => (f.tenants[0].incidents = null),
			'tenants[0].incidents must be an object',
		],
		[
			'projects.QA = null',
			(f) => (f.tenants[0].delivery.projects = { QA: null }),
			'delivery.projects.QA must be an object',
		],
		[
			'dokploy.repo — не owner/name',
			(f) => (f.tenants[0].dokploy.apps[0].repo = 'acme/*'),
			'dokploy.apps[0].repo must be',
		],
		['github — не массив', (f) => (f.tenants[0].github = {}), 'tenants[0].github must be an array'],
		['github: лишний ключ', (f) => (f.tenants[0].github[0].x = 1), 'tenants[0].github[0].x is not'],
		['appId — не число', (f) => (f.tenants[0].github[0].appId = '1'), 'github[0].appId must be'],
		['appId — 0', (f) => (f.tenants[0].github[0].appId = 0), 'github[0].appId must be'],
		['appId — дробь', (f) => (f.tenants[0].github[0].appId = 1.5), 'github[0].appId must be'],
		['incidents: лишний ключ', (f) => (f.tenants[0].incidents.x = 1), 'incidents.x is not a known'],
		[
			'incidents.project — не идентификатор',
			(f) => (f.tenants[0].incidents.project = 'inc'),
			'incidents.project must be',
		],
		[
			'dokploy.apps без branch — ошибка с путём',
			(f) => delete f.tenants[0].dokploy.apps[0].branch,
			'tenants[0].dokploy.apps[0].branch must be a non-empty string',
		],
		[
			'dokploy.apps: пустой branch — ошибка с путём',
			(f) => (f.tenants[0].dokploy.apps[0].branch = ' '),
			'tenants[0].dokploy.apps[0].branch must be',
		],
		['dokploy: лишний ключ', (f) => (f.tenants[0].dokploy.x = 1), 'dokploy.x is not a known'],
		[
			'dokploy.apps[0]: лишний ключ',
			(f) => (f.tenants[0].dokploy.apps[0].x = 1),
			'dokploy.apps[0].x is not',
		],
		[
			'dokploy.apps — не массив',
			(f) => (f.tenants[0].dokploy.apps = 1),
			'dokploy.apps must be an array',
		],
		[
			'dokploy: повтор имени',
			(f) => f.tenants[0].dokploy.apps.push({ ...f.tenants[0].dokploy.apps[0] }),
			'dokploy.apps[1].name is a duplicate',
		],
		[
			'checks.runs[0].repo — не owner/name',
			(f) => (f.tenants[0].checks.runs[0].repo = 'acme/*'),
			'checks.runs[0].repo must be',
		],
		[
			'checks.runs без name — ошибка с путём',
			(f) => delete f.tenants[0].checks.runs[0].name,
			'tenants[0].checks.runs[0].name must be a non-empty string',
		],
		[
			'checks.runs: пустой branch — ошибка с путём',
			(f) => (f.tenants[0].checks.runs[0].branch = ' '),
			'tenants[0].checks.runs[0].branch must be',
		],
		['checks: лишний ключ', (f) => (f.tenants[0].checks.x = 1), 'checks.x is not a known'],
		[
			'checks.runs[0]: лишний ключ',
			(f) => (f.tenants[0].checks.runs[0].x = 1),
			'checks.runs[0].x is not',
		],
		[
			'checks.runs — не массив',
			(f) => (f.tenants[0].checks.runs = 1),
			'checks.runs must be an array',
		],
		[
			'checks.runs: повтор правила (repo без учёта регистра)',
			(f) =>
				f.tenants[0].checks.runs.push({
					...f.tenants[0].checks.runs[0],
					repo: 'ACME/api',
				}),
			'checks.runs[1] is a duplicate',
		],
		[
			'silenceHours — дробь',
			(f) => (f.tenants[0].silenceHours.vercel = 1.5),
			'silenceHours.vercel must be',
		],
		[
			'silenceHours — строка',
			(f) => (f.tenants[0].silenceHours.vercel = '5'),
			'silenceHours.vercel must be',
		],
		['delivery: лишний ключ', (f) => (f.tenants[0].delivery.x = 1), 'delivery.x is not a known'],
		[
			'states: лишний ключ',
			(f) => (f.tenants[0].delivery.states.x = 1),
			'delivery.states.x is not',
		],
		['hold — число', (f) => (f.tenants[0].delivery.hold = [5]), 'delivery.hold[0] must be'],
		[
			'hold — пустая строка',
			(f) => (f.tenants[0].delivery.hold = [' ']),
			'delivery.hold[0] must be',
		],
		['repos[0]: лишний ключ', (f) => (f.tenants[0].delivery.repos[0].x = 1), 'repos[0].x is not'],
		[
			'environments[0]: лишний ключ',
			(f) => (f.tenants[0].delivery.repos[0].environments[0].x = 1),
			'environments[0].x is not',
		],
		[
			'release — не boolean',
			(f) => (f.tenants[0].delivery.repos[0].environments[0].release = 'yes'),
			'environments[0].release must be a boolean',
		],
		[
			'projects: значение — число',
			(f) => (f.tenants[0].delivery.projects = { QA: { Done: 5 } }),
			'projects.QA.Done must be a non-empty string or null',
		],
		[
			'projects: значение — пустая строка',
			(f) => (f.tenants[0].delivery.projects = { QA: { Done: ' ' } }),
			'projects.QA.Done must be',
		],
		[
			'delivery = null',
			(f) => (f.tenants[0].delivery = null),
			'tenants[0].delivery must be an object',
		],
		[
			'dokploy = null',
			(f) => (f.tenants[0].dokploy = null),
			'tenants[0].dokploy must be an object',
		],
		['checks = null', (f) => (f.tenants[0].checks = null), 'tenants[0].checks must be an object'],
		[
			'silenceHours = null',
			(f) => (f.tenants[0].silenceHours = null),
			'tenants[0].silenceHours must be an object',
		],
		[
			'projects = null',
			(f) => (f.tenants[0].delivery.projects = null),
			'delivery.projects must be an object',
		],
		[
			'delivery без states',
			(f) => delete f.tenants[0].delivery.states,
			'delivery.states must be an object',
		],
		[
			'release = null',
			(f) => (f.tenants[0].delivery.repos[0].environments[0].release = null),
			'environments[0].release must be a boolean',
		],
	];
	for (const [name, edit, expected] of shapeCases)
		test(`форма: ${name}`, () => {
			expect(message(edit)).toContain(expected);
		});

	test('без Grafana проект инцидентов не нужен', () => {
		const config = load(
			(file) => delete file.tenants[0].incidents,
			without('PLANE_HOOKS_ACME_GRAFANA_TOKEN'),
		);
		expect(config.tenants[0]?.incidents).toBeNull();
	});

	test('необязательные github, hold, repos, environments по умолчанию []', () => {
		const config = load(
			(file) => {
				const tenant = file.tenants[0];
				delete tenant.github;
				delete tenant.delivery.hold;
				tenant.delivery.repos = [{ repo: 'acme/*' }];
				tenant.delivery.projects = {};
			},
			without('PLANE_HOOKS_GH_ACME_PRIVATE_KEY', 'PLANE_HOOKS_GH_ACME_WEBHOOK_SECRET'),
		);
		const tenant = config.tenants[0];
		expect(tenant?.github).toEqual([]);
		expect(tenant?.delivery?.hold).toEqual([]);
		expect(tenant?.delivery?.repos).toEqual([{ repo: 'acme/*', environments: [] }]);
	});

	test('github, hold, repos и environments со значением null — пустые списки', () => {
		const noApp = without('PLANE_HOOKS_GH_ACME_PRIVATE_KEY', 'PLANE_HOOKS_GH_ACME_WEBHOOK_SECRET');
		const nulled = (edit: (tenant: Json) => void) =>
			load((file) => edit(file.tenants[0]), noApp).tenants[0];
		const noGithub = (tenant: Json) => (tenant.github = null);
		expect(nulled(noGithub)?.github).toEqual([]);
		expect(
			nulled((t) => {
				noGithub(t);
				t.delivery.hold = null;
			})?.delivery?.hold,
		).toEqual([]);
		expect(
			nulled((t) => {
				noGithub(t);
				t.delivery.repos = null;
			})?.delivery?.repos,
		).toEqual([]);
		expect(
			nulled((t) => {
				noGithub(t);
				t.delivery.repos = [{ repo: 'acme/*', environments: null }];
			})?.delivery?.repos,
		).toEqual([{ repo: 'acme/*', environments: [] }]);
	});

	test('delivery без repos и projects: пустые правила', () => {
		const config = load((file) => {
			delete file.tenants[0].delivery.repos;
			delete file.tenants[0].delivery.projects;
		});
		expect(config.tenants[0]?.delivery?.repos).toEqual([]);
		expect(config.tenants[0]?.delivery?.projects).toEqual({});
	});

	test('имя и владелец App — разные поля', () => {
		const config = load((file) => {
			file.tenants[0].github[0].owner = 'acme-org';
		});
		expect(config.tenants[0]?.github[0]?.name).toBe('acme');
		expect(config.tenants[0]?.github[0]?.owner).toBe('acme-org');
	});

	test('нет ключа или секрета GitHub App — одна проблема с именем переменной', () => {
		for (const name of ['PLANE_HOOKS_GH_ACME_PRIVATE_KEY', 'PLANE_HOOKS_GH_ACME_WEBHOOK_SECRET'])
			expect(message(() => {}, without(name))).toBe(`plane-hooks: missing env ${name}`);
	});
});

describe('matchRepo', () => {
	const rules: RepoRule[] = [
		{ repo: 'acme/*', environments: [] },
		{ repo: 'acme/api', environments: [{ name: 'production', state: 'Done', release: true }] },
	];
	test('первое совпадение по порядку побеждает, точное раньше маски если стоит раньше', () => {
		expect(matchRepo(rules, 'acme/api')).toBe(rules[0] as RepoRule);
		expect(matchRepo([...rules].reverse(), 'acme/api')).toBe(rules[1] as RepoRule);
	});
	test('регистр не важен', () => {
		expect(matchRepo(rules, 'ACME/Api')).toBe(rules[0] as RepoRule);
		expect(matchRepo([rules[1] as RepoRule], 'Acme/API')).toBe(rules[1] as RepoRule);
	});
	test('чужой владелец — null', () => {
		expect(matchRepo(rules, 'other/api')).toBeNull();
		expect(matchRepo(rules, 'acme-evil/api')).toBeNull();
		expect(matchRepo([{ repo: 'acme', environments: [] }], 'acme/api')).toBeNull();
		expect(matchRepo([{ repo: 'acme/x', environments: [] }], 'acme/api')).toBeNull();
	});
});
