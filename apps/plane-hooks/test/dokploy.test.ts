import { CYRILLIC } from '@alxwlw/plane-kit/testing';
import { LOCALES } from '@alxwlw/plane-kit/locale';
import { describe, expect, test } from 'bun:test';

import type { Tenant } from '../src/config.ts';
import { parseDokployWebhook, recordDokployDeploy, verifyDokploy } from '../src/dokploy.ts';
import type { GitHubApi } from '../src/github/client.ts';
import { BadPayload } from '../src/payload.ts';
import { tenantOf } from './config-fixture.ts';
import { FakeGitHub } from './fake-github.ts';
import { fixture } from './fixtures.ts';

const SECRET = 'dokploy-secret';
const SHA = '0123456789abcdef0123456789abcdef01234567';
const BUILD_LINK =
	'https://dokploy.example.com/dashboard/project/p1/environment/e1/services/application/a1?tab=deployments';

// по исходникам Dokploy v0.30.10: packages/server/src/utils/notifications/build-success.ts
const buildSuccess = (patch: Record<string, string> = {}) => ({
	title: 'Build Success',
	message: 'Build success for application: billing',
	projectName: 'shop',
	applicationName: 'api',
	applicationType: 'application',
	buildLink: BUILD_LINK,
	timestamp: '2026-10-29T10:00:00.000Z',
	date: '10/29/2026, 10:00:00 AM',
	domains: 'api.example.com',
	status: 'success',
	type: 'build',
	...patch,
});

// по исходникам Dokploy v0.30.10: packages/server/src/utils/notifications/build-error.ts
const buildError = (patch: Record<string, string> = {}) => ({
	title: 'Build Error',
	message: 'Build failed for application: api',
	projectName: 'shop',
	applicationName: 'api',
	applicationType: 'application',
	errorMessage: 'Error: npm ERR! <missing> script & more',
	buildLink: BUILD_LINK,
	timestamp: '2026-10-29T10:05:00.000Z',
	date: '10/29/2026, 10:05:00 AM',
	status: 'error',
	type: 'build',
	...patch,
});

// по исходникам Dokploy v0.30.10: packages/server/src/utils/notifications/database-backup.ts
const databaseBackup = (outcome: 'success' | 'error', patch: Record<string, string> = {}) => ({
	title: outcome === 'success' ? 'Database Backup Successful' : 'Database Backup Failed',
	message: 'Database backup',
	projectName: 'shop',
	applicationName: 'pg',
	databaseType: 'postgres',
	databaseName: 'orders',
	type: outcome,
	errorMessage: outcome === 'error' ? 'pg_dump: connection refused' : '',
	timestamp: '2026-10-29T03:00:00.000Z',
	date: '10/29/2026, 3:00:00 AM',
	status: outcome,
	...patch,
});

// по исходникам Dokploy v0.30.10: packages/server/src/utils/notifications/volume-backup.ts
const volumeBackup = (outcome: 'success' | 'error', patch: Record<string, string> = {}) => ({
	title: outcome === 'success' ? 'Volume Backup Successful' : 'Volume Backup Failed',
	message: 'Volume backup',
	projectName: 'shop',
	applicationName: 'files',
	volumeName: 'uploads',
	serviceType: 'application',
	type: outcome,
	errorMessage: outcome === 'error' ? 'tar: no space left' : '',
	backupSize: outcome === 'success' ? '12 MB' : '',
	timestamp: '2026-10-29T03:30:00.000Z',
	date: '10/29/2026, 3:30:00 AM',
	status: outcome,
	...patch,
});

// по исходникам Dokploy v0.30.10: packages/server/src/utils/notifications/docker-cleanup.ts
const dockerCleanup = {
	title: 'Docker Cleanup',
	message: 'Docker cleanup',
	cleanupMessage: 'Removed 3 images',
	timestamp: '2026-10-29T04:00:00.000Z',
	date: '10/29/2026, 4:00:00 AM',
	status: 'success',
	type: 'docker-cleanup',
};

// по исходникам Dokploy v0.30.10: packages/server/src/utils/notifications/dokploy-restart.ts
const dokployRestart = {
	title: 'Dokploy Server Restarted',
	message: 'Restarted',
	timestamp: '2026-10-29T04:10:00.000Z',
	date: '10/29/2026, 4:10:00 AM',
	status: 'success',
	type: 'dokploy-restart',
};

// по исходникам Dokploy v0.30.10: packages/server/src/utils/notifications/dokploy-backup.ts
const dokployBackup = {
	title: 'Dokploy Backup Successful',
	message: 'Backup',
	backupType: 'Complete Dokploy Instance',
	timestamp: '2026-10-29T04:20:00.000Z',
	date: '10/29/2026, 4:20:00 AM',
	status: 'success',
	type: 'dokploy-backup',
};

// по исходникам Dokploy v0.30.10: packages/server/src/utils/notifications/server-threshold.ts
const serverThreshold = {
	title: 'Server Threshold Alert',
	message: 'CPU high',
	serverName: 'vps-1',
	type: 'CPU',
	currentValue: '95',
	threshold: '90',
	timestamp: '2026-10-29T04:30:00.000Z',
	date: '10/29/2026, 4:30:00 AM',
	status: 'alert',
	alertType: 'server-threshold',
};

/** The acme tenant: locale ru, its `dokploy.apps` lists `api` only. */
const RU = tenantOf();

const parse = (body: unknown, tenant: Tenant = RU) => parseDokployWebhook(body, tenant);

function rolloutOf(body: unknown, tenant: Tenant = RU) {
	const delivery = parse(body, tenant);
	if (delivery.kind !== 'rollout') throw new Error(`expected rollout, got ${delivery.kind}`);
	return delivery.rollout;
}

function buildOf(body: unknown = buildSuccess()) {
	const { work } = rolloutOf(body);
	if (work?.kind !== 'record') throw new Error(`expected record, got ${work?.kind}`);
	return work.build;
}

/** The incident signal of a delivery, a rollout's or a backup's. */
function signalOf(body: unknown, tenant: Tenant = RU) {
	const delivery = parse(body, tenant);
	const report =
		delivery.kind === 'backup'
			? delivery.report
			: delivery.kind === 'rollout'
				? delivery.rollout.incident
				: null;
	if (report === null) throw new Error(`no incident in ${delivery.kind}`);
	return report.signal;
}

function failed(body: unknown) {
	const signal = signalOf(body);
	if (signal.status !== 'firing') throw new Error('expected firing');
	return signal;
}

describe('verifyDokploy', () => {
	const headers = (authorization?: string) =>
		new Headers(authorization === undefined ? {} : { authorization });

	test('подлинность: верный Bearer — true; чужой, пустой, без Bearer, другой длины — false', () => {
		expect(verifyDokploy(headers(`Bearer ${SECRET}`), SECRET)).toBe(true);
		expect(verifyDokploy(headers('Bearer dokploy-secreT'), SECRET)).toBe(false);
		expect(verifyDokploy(headers('Bearer '), SECRET)).toBe(false);
		expect(verifyDokploy(headers(SECRET), SECRET)).toBe(false);
		expect(verifyDokploy(headers(`Bearer ${SECRET}-and-more`), SECRET)).toBe(false);
		expect(verifyDokploy(headers('Bearer x'), SECRET)).toBe(false);
		expect(verifyDokploy(headers(), SECRET)).toBe(false);
		expect(verifyDokploy(headers(`Basic ${SECRET}`), SECRET)).toBe(false);
		// the right secret behind a seven-character scheme that is not `Bearer `
		expect(verifyDokploy(headers(`Bearerx ${SECRET}`), SECRET)).toBe(false);
		expect(verifyDokploy(headers(`bearer ${SECRET}`), SECRET)).toBe(false);
	});
});

describe('parseDokployWebhook', () => {
	const facts = { source: 'dokploy', sha: null, creator: null } as const;

	test('сборка прошла — built: заголовок — приложение, Погас dokploy.deployed, работа record', () => {
		expect(rolloutOf(buildSuccess())).toEqual({
			...facts,
			state: 'built',
			environment: 'production',
			title: 'api',
			incident: {
				event: 'dokploy.deployed',
				signal: {
					status: 'resolved',
					source: 'dokploy',
					key: 'dokploy:api:build',
					at: '2026-10-29T10:00:00.000Z',
					noteHtml: '<p>Сборка снова проходит: <code>api</code></p>',
				},
			},
			work: {
				kind: 'record',
				build: { app: 'api', at: '2026-10-29T10:00:00.000Z', url: BUILD_LINK },
			},
		});
	});

	test('деплой: buildLink не http — url null; timestamp приводится к ISO', () => {
		const build = buildOf(
			buildSuccess({ buildLink: 'javascript:alert(1)', timestamp: '2026-10-29T13:00:00+03:00' }),
		);
		expect(build.url).toBeNull();
		expect(build.at).toBe('2026-10-29T10:00:00.000Z');
	});

	test('сборка упала — failed: инцидент dokploy:<app>:build, high, deploy-failed, работы нет', () => {
		const rollout = rolloutOf(buildError());
		expect(rollout).toMatchObject({
			...facts,
			state: 'failed',
			environment: 'production',
			title: 'Сборка упала: api',
			incident: { event: 'dokploy.failed' },
			work: null,
		});
		const signal = failed(buildError());
		expect(signal).toMatchObject({
			status: 'firing',
			source: 'dokploy',
			key: 'dokploy:api:build',
			occurrence: '2026-10-29T10:05:00.000Z',
			at: '2026-10-29T10:05:00.000Z',
			title: 'Сборка упала: api',
			priority: 'high',
			label: 'deploy-failed',
		});
		// the error text reaches the work item, escaped
		expect(signal.bodyHtml).toContain('npm ERR! &lt;missing&gt; script &amp; more');
		expect(signal.bodyHtml).toContain(BUILD_LINK);
		expect(signal.noteHtml).toContain('Сборка упала');
	});

	test('окружение метки — из dokploy.apps тенанта; приложения нет в списке — null', () => {
		const tenant = tenantOf({
			dokploy: [{ name: 'api', repo: 'acme/api', branch: 'main', environment: 'prod-eu' }],
		});
		for (const body of [buildSuccess(), buildError()]) {
			expect(rolloutOf(body, tenant).environment).toBe('prod-eu');
		}
		for (const body of [
			buildSuccess({ applicationName: 'web' }),
			buildError({ applicationName: 'web' }),
		]) {
			expect(rolloutOf(body, tenant).environment).toBeNull();
		}
	});

	test('ошибка сборки: длинный errorMessage обрезается', () => {
		const signal = failed(buildError({ errorMessage: 'x'.repeat(5000) }));
		expect(signal.bodyHtml).toContain(`<code>${'x'.repeat(1999)}…</code>`);
	});

	test('ошибка сборки: проект в теле работы — если Dokploy его назвал', () => {
		const withProject = failed(buildError());
		const without = failed(buildError({ projectName: '' }));
		expect(withProject.bodyHtml).toContain(
			'<p>Приложение: <code>api</code>, проект: <code>shop</code></p>',
		);
		expect(without.bodyHtml).toContain('<p>Приложение: <code>api</code></p>');
	});

	test('длинное имя приложения не раздувает заголовок инцидента: до 200 знаков', () => {
		const name = 'a'.repeat(300);
		const build = failed(buildError({ applicationName: name }));
		const backup = failed(databaseBackup('error', { applicationName: name }));
		for (const signal of [build, backup]) {
			expect(Array.from(signal.title)).toHaveLength(200);
			expect(signal.title.endsWith('…')).toBe(true);
		}
	});

	test('упавший бэкап БД и тома — инцидент …:backup', () => {
		expect(parse(databaseBackup('error'))).toMatchObject({
			kind: 'backup',
			report: { event: 'dokploy.failed' },
		});
		const db = failed(databaseBackup('error'));
		expect(db).toMatchObject({
			at: '2026-10-29T03:00:00.000Z',
			status: 'firing',
			source: 'dokploy',
			key: 'dokploy:pg/orders:backup',
			occurrence: '2026-10-29T03:00:00.000Z',
			title: 'Бэкап упал: pg/orders',
			priority: 'high',
			label: 'alert',
		});
		expect(db.bodyHtml).toContain('База: <code>pg/orders</code>');
		expect(db.bodyHtml).toContain('pg_dump: connection refused');
		expect(db.noteHtml).toContain('Бэкап упал: <code>pg/orders</code>');

		const volume = failed(volumeBackup('error'));
		expect(volume.bodyHtml).toContain('Том: <code>files/uploads</code>');
		expect(volume).toMatchObject({
			key: 'dokploy:files/uploads:backup',
			title: 'Бэкап упал: files/uploads',
			priority: 'high',
			label: 'alert',
		});
	});

	test('бэкап без имени БД или тома — имя приложения', () => {
		expect(failed(databaseBackup('error', { databaseName: '' })).key).toBe('dokploy:pg:backup');
		expect(failed(volumeBackup('error', { volumeName: '' })).key).toBe('dokploy:files:backup');
	});

	test('успешный бэкап — Погас …:backup', () => {
		expect(parse(databaseBackup('success'))).toMatchObject({
			kind: 'backup',
			report: { event: 'dokploy.resolved' },
		});
		const db = signalOf(databaseBackup('success'));
		expect(db).toMatchObject({
			status: 'resolved',
			source: 'dokploy',
			key: 'dokploy:pg/orders:backup',
			at: '2026-10-29T03:00:00.000Z',
		});
		const volume = signalOf(volumeBackup('success'));
		expect(volume).toMatchObject({ status: 'resolved', key: 'dokploy:files/uploads:backup' });
		if (db.status !== 'resolved') throw new Error('expected resolved');
		expect(db.noteHtml).toBe('<p>Бэкап снова проходит: <code>pg/orders</code></p>');
	});

	test('другие события (docker-cleanup, dokploy-restart, server-threshold) — ignored', () => {
		expect(parse(dockerCleanup)).toEqual({
			kind: 'ignored',
			type: 'docker-cleanup',
		});
		expect(parse(dokployRestart)).toEqual({
			kind: 'ignored',
			type: 'dokploy-restart',
		});
		expect(parse(dokployBackup)).toEqual({
			kind: 'ignored',
			type: 'dokploy-backup',
		});
		expect(parse(serverThreshold)).toEqual({
			kind: 'ignored',
			type: 'server-threshold',
		});
	});

	test('тело кнопки Test (title, message, timestamp без type) — ignored: test', async () => {
		const { body } = await fixture('dokploy-test.json');
		expect(Object.keys(body)).toEqual(['title', 'message', 'timestamp']);
		expect(parse(body)).toEqual({ kind: 'ignored', type: 'test' });
	});

	test('build с другим статусом — ignored', () => {
		expect(parse(buildSuccess({ status: 'running' }))).toEqual({
			kind: 'ignored',
			type: 'build',
		});
	});

	test('тело не от Dokploy — BadPayload', () => {
		expect(() => parse('x')).toThrow('body is not an object');
		expect(() => parse(buildSuccess({ timestamp: '' }))).toThrow('without a valid timestamp');
		expect(() => parse([])).toThrow(BadPayload);
		expect(() => parse({ status: 'success' })).toThrow('no event type');
		expect(() => parse(buildSuccess({ applicationName: '' }))).toThrow('without applicationName');
		expect(() => parse(buildError({ applicationName: '' }))).toThrow(BadPayload);
		expect(() => parse(buildSuccess({ timestamp: 'вчера' }))).toThrow('without a valid timestamp');
		expect(() => parse(databaseBackup('error', { applicationName: '' }))).toThrow(BadPayload);
		expect(() => parse(databaseBackup('error', { status: 'weird' }))).toThrow(BadPayload);
	});
});

describe('recordDokployDeploy', () => {
	function world(configure: (gh: FakeGitHub) => void = () => undefined) {
		const gh = new FakeGitHub();
		gh.visibility('acme/api', 'private').branch('acme/api', 'main', SHA);
		configure(gh);
		const requested: string[] = [];
		const deps = {
			tenant: tenantOf({
				dokploy: [{ name: 'api', repo: 'acme/api', branch: 'main', environment: 'production' }],
			}),
			github: async (repo: string): Promise<GitHubApi | null> => {
				requested.push(repo);
				return gh;
			},
		};
		return { gh, deps, requested };
	}

	test('сопоставленное приложение — Deployment на голову ветки и статус success в его репозитории и окружении', async () => {
		const { gh, deps } = world();
		const result = await recordDokployDeploy(deps, buildOf());
		expect(result).toEqual({ action: 'recorded', deploymentId: 1 });
		expect(gh.calls).toEqual([
			'repoVisibility acme/api',
			'branchHead acme/api main',
			`createDeployment acme/api production ${SHA}`,
			`createDeploymentStatus acme/api 1 success ${BUILD_LINK}`,
		]);
		const [record] = await gh.listDeployments('acme/api', 'production', 5);
		expect(record).toMatchObject({
			repo: 'acme/api',
			sha: SHA,
			environment: 'production',
			description: 'голова main в момент уведомления Dokploy',
		});
		expect((await gh.latestStatus('acme/api', 1))?.state).toBe('success');
	});

	test('внутренний репозиторий (internal) тоже принимается', async () => {
		const { deps } = world((gh) => gh.visibility('acme/api', 'internal'));
		expect((await recordDokployDeploy(deps, buildOf())).action).toBe('recorded');
	});

	test('без buildLink статус пишется без log_url', async () => {
		const { gh, deps } = world();
		await recordDokployDeploy(deps, buildOf(buildSuccess({ buildLink: 'ftp://x' })));
		expect(gh.calls.at(-1)).toBe('createDeploymentStatus acme/api 1 success -');
	});

	test('описание Deployment не длиннее 140 знаков даже при длинной ветке', async () => {
		const branch = `feat/${'очень-длинная-ветка-'.repeat(12)}`;
		const gh = new FakeGitHub().visibility('acme/api', 'private').branch('acme/api', branch, SHA);
		const deps = {
			tenant: tenantOf({
				dokploy: [{ name: 'api', repo: 'acme/api', branch, environment: 'production' }],
			}),
			github: async () => gh,
		};
		await recordDokployDeploy(deps, buildOf());
		const [record] = await gh.listDeployments('acme/api', 'production', 1);
		expect(Array.from(record?.description ?? '')).toHaveLength(140);
		expect(record?.description?.endsWith('…')).toBe(true);
	});

	test('несопоставленное — unmapped, GitHub не вызван', async () => {
		const { gh, deps, requested } = world();
		const result = await recordDokployDeploy(deps, buildOf(buildSuccess({ applicationName: 'x' })));
		expect(result).toEqual({ action: 'unmapped' });
		expect(requested).toEqual([]);
		expect(gh.calls).toEqual([]);
	});

	test('публичный репозиторий — public_repo, Deployment не создан', async () => {
		const { gh, deps } = world((fake) => fake.visibility('acme/api', 'public'));
		const result = await recordDokployDeploy(deps, buildOf());
		expect(result).toEqual({ action: 'public_repo' });
		expect(gh.calls).toEqual(['repoVisibility acme/api']);
	});

	test('репозиторий не виден App (visibility null) — no_app, ничего не записано', async () => {
		const { gh, deps } = world((fake) => fake.visibility('acme/api', null));
		expect(await recordDokployDeploy(deps, buildOf())).toEqual({ action: 'no_app' });
		expect(gh.calls).toEqual(['repoVisibility acme/api']);
	});

	test('App тенанта не стоит на репозитории — no_app', async () => {
		const { gh, deps } = world();
		const result = await recordDokployDeploy({ ...deps, github: async () => null }, buildOf());
		expect(result).toEqual({ action: 'no_app' });
		expect(gh.calls).toEqual([]);
	});

	test('ветки нет — no_sha, Deployment не создан', async () => {
		const { gh, deps } = world((fake) => fake.branch('acme/api', 'main', null));
		const result = await recordDokployDeploy(deps, buildOf());
		expect(result).toEqual({ action: 'no_sha' });
		expect(gh.calls).toEqual(['repoVisibility acme/api', 'branchHead acme/api main']);
	});
});

describe('Dokploy incidents by locale', () => {
	const EN = tenantOf({ locale: 'en' });
	const english = (body: unknown) => signalOf(body, EN);

	test('Dokploy build failure in English', () => {
		const signal = english(buildError());
		if (signal.status !== 'firing') throw new Error('expected firing');
		expect(signal.title).toBe('Build failed: api');
		expect(signal.bodyHtml).toContain(
			'<p>Application: <code>api</code>, project: <code>shop</code></p>',
		);
		expect(signal.bodyHtml).toContain('>Dokploy deploys</a>');
		expect(signal.noteHtml).toBe('<p>Build failed: <code>api</code></p>');
		expect(JSON.stringify(signal)).not.toMatch(CYRILLIC);
		expect(english(buildSuccess()).noteHtml).toBe('<p>Build passes again: <code>api</code></p>');
		const without = english(buildError({ projectName: '' }));
		if (without.status !== 'firing') throw new Error('expected firing');
		expect(without.bodyHtml).toContain('<p>Application: <code>api</code></p>');
	});

	test('Dokploy backup failure in English', () => {
		const db = english(databaseBackup('error'));
		if (db.status !== 'firing') throw new Error('expected firing');
		expect(db.title).toBe('Backup failed: pg/orders');
		expect(db.bodyHtml).toContain('<p>Database: <code>pg/orders</code></p>');
		expect(db.noteHtml).toBe('<p>Backup failed: <code>pg/orders</code></p>');
		const volume = english(volumeBackup('error'));
		if (volume.status !== 'firing') throw new Error('expected firing');
		expect(volume.bodyHtml).toContain('<p>Volume: <code>files/uploads</code></p>');
		expect(JSON.stringify([db, volume])).not.toMatch(CYRILLIC);
		expect(english(databaseBackup('success')).noteHtml).toBe(
			'<p>Backup passes again: <code>pg/orders</code></p>',
		);
	});

	test('Dokploy signal identity does not depend on the locale', () => {
		for (const body of [
			buildError(),
			buildSuccess(),
			databaseBackup('error'),
			volumeBackup('success'),
		]) {
			const [a, b] = LOCALES.map((locale) => signalOf(body, tenantOf({ locale })));
			const pick = (s: typeof a) => ({
				status: s?.status,
				source: s?.source,
				key: s?.key,
				at: s?.at,
				...(s?.status === 'firing'
					? { occurrence: s.occurrence, priority: s.priority, label: s.label }
					: {}),
			});
			expect(pick(a)).toEqual(pick(b));
		}
	});

	test('the recorded deployment description follows the tenant locale', async () => {
		for (const [locale, description] of [
			['en', 'head of main when Dokploy notified'],
			['ru', 'голова main в момент уведомления Dokploy'],
		] as const) {
			const gh = new FakeGitHub().visibility('acme/api', 'private').branch('acme/api', 'main', SHA);
			const deps = {
				tenant: tenantOf({
					locale,
					dokploy: [{ name: 'api', repo: 'acme/api', branch: 'main', environment: 'production' }],
				}),
				github: async () => gh,
			};
			await recordDokployDeploy(deps, buildOf());
			const [record] = await gh.listDeployments('acme/api', 'production', 1);
			expect(record?.description).toBe(description);
		}
	});
});
