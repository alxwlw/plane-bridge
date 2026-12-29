import { PlaneApiError } from '@alxwlw/plane-app/http';
import { MISS_REFRESH_MS } from '@alxwlw/plane-kit/cache';
import { describe, expect, test } from 'bun:test';

import { PLANE_SCOPES, type Tenant } from '../src/config.ts';
import { CACHE_TTL_MS, createRuntime, type TenantRuntime } from '../src/runtime.ts';
import { configOf } from './config-fixture.ts';
import { addProjects, archive, FakePlane } from './fake-plane.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const row = (id: string) => ({ id, identifier: id.toUpperCase(), name: id });
/** What the runtime makes of a row. */
const listed = (id: string) => ({ ...row(id), archived: false });
const passOf = async (runtime: TenantRuntime, projectId: string) =>
	(await runtime.item(runtime.project(projectId)!, 'w1'))!;

function world(minGapMs?: number) {
	let clock = 1_000_000;
	const hits: string[] = [];
	const scopes: Array<string | null> = [];
	let projects: Array<ReturnType<typeof row> & { archived_at?: string }> = [row('a')];
	let failProjects = false;
	let states = [{ id: 's1', name: 'Todo', group: 'backlog' }];
	const fetch = async (url: string, init: RequestInit): Promise<Response> => {
		const { pathname } = new URL(url);
		hits.push(`${init.method} ${pathname}`);
		if (pathname === '/auth/o/token/') {
			scopes.push(new URLSearchParams(String(init.body)).get('scope'));
			return json({ access_token: 't', expires_in: 36_000 });
		}
		if (pathname.endsWith('/app-installation/')) return json({ app_bot: 'bot-1' });
		if (pathname.endsWith('/projects/')) {
			if (failProjects) return json({}, 500);
			return json({ results: projects, next_page_results: false });
		}
		if (pathname.endsWith('/states/')) return json({ results: states, next_page_results: false });
		if (pathname.endsWith('/members/')) {
			return json({ results: [{ id: 'u1', display_name: 'Ann' }], next_page_results: false });
		}
		return json({}, 404);
	};
	const runtime = createRuntime(configOf().tenants[0]!, {
		planeUrl: 'https://plane.example.com',
		fetch,
		now: () => clock,
		minGapMs,
	});
	const count = (suffix: string) => hits.filter((h) => h.endsWith(suffix)).length;
	return {
		runtime,
		project: (id: string) => runtime.project(id)!,
		/** A pass of an item of the project; with no hidden labels it asks Plane nothing. */
		pass: (projectId: string) => passOf(runtime, projectId),
		count,
		/** The `scope` of each token request. */
		scopes,
		advance: (ms: number) => (clock += ms),
		setProjects: (p: typeof projects) => (projects = p),
		setStates: (s: typeof states) => (states = s),
		failProjects: (v: boolean) => (failProjects = v),
	};
}

describe('createRuntime: кэши', () => {
	test('keyOf: из кэша; проект новее кэша — Plane спрошен ещё раз; чужой id — не чаще раза в окно', async () => {
		const w = world();
		expect(await w.runtime.keyOf(await w.pass('a'), 1)).toBe('A-1');
		await w.runtime.keyOf(await w.pass('a'), 2);
		expect(w.count('/projects/')).toBe(1);
		w.setProjects([row('a'), row('b')]);
		expect(await w.runtime.keyOf(await w.pass('b'), 3)).toBe('B-3');
		expect(w.count('/projects/')).toBe(2);
		expect(await w.runtime.keyOf(await w.pass('nope'), 1)).toBeNull();
		w.advance(MISS_REFRESH_MS - 1);
		expect(await w.runtime.keyOf(await w.pass('nope'), 1)).toBeNull();
		expect(w.count('/projects/')).toBe(2);
		w.advance(1);
		expect(await w.runtime.keyOf(await w.pass('nope'), 1)).toBeNull();
		expect(w.count('/projects/')).toBe(3);
	});

	test('lists: проект новее кэша — Plane спрошен ещё раз; чужой id — не чаще раза в окно', async () => {
		const w = world();
		expect(await w.runtime.lists(w.project('a'))).toBe(true);
		await w.runtime.lists(w.project('a'));
		expect(w.count('/projects/')).toBe(1);
		w.setProjects([row('a'), row('b')]);
		expect(await w.runtime.lists(w.project('b'))).toBe(true);
		expect(w.count('/projects/')).toBe(2);
		expect(await w.runtime.lists(w.project('nope'))).toBe(false);
		w.advance(MISS_REFRESH_MS - 1);
		expect(await w.runtime.lists(w.project('nope'))).toBe(false);
		expect(w.count('/projects/')).toBe(2);
		w.advance(1);
		expect(await w.runtime.lists(w.project('nope'))).toBe(false);
		expect(w.count('/projects/')).toBe(3);
	});

	test('state: кэш по проекту; новое состояние спрошено ещё раз; чужой id — не чаще раза в окно', async () => {
		const w = world();
		expect((await w.runtime.state(await w.pass('p1'), 's1'))?.name).toBe('Todo');
		await w.runtime.state(await w.pass('p1'), 's1');
		await w.runtime.state(await w.pass('p2'), 's1');
		expect(w.count('/states/')).toBe(2);
		w.setStates([
			{ id: 's1', name: 'Todo', group: 'backlog' },
			{ id: 's2', name: 'Done', group: 'completed' },
		]);
		expect((await w.runtime.state(await w.pass('p1'), 's2'))?.name).toBe('Done');
		expect(w.count('/states/')).toBe(3);
		expect(await w.runtime.state(await w.pass('p1'), 'nope')).toBeNull();
		w.advance(MISS_REFRESH_MS - 1);
		expect(await w.runtime.state(await w.pass('p1'), 'nope')).toBeNull();
		expect(w.count('/states/')).toBe(3);
		w.advance(1);
		expect(await w.runtime.state(await w.pass('p1'), 'nope')).toBeNull();
		expect(w.count('/states/')).toBe(4);
	});

	test('members: по id; без id запроса нет; кого нет и в свежем списке — не чаще раза в окно', async () => {
		const w = world();
		expect(await w.runtime.members([])).toEqual(new Map());
		expect(w.count('/members/')).toBe(0);
		const ann = { id: 'u1', displayName: 'Ann', avatarUrl: null };
		expect(await w.runtime.members(['u1'])).toEqual(new Map([['u1', ann]]));
		await w.runtime.members(['u1']);
		expect(w.count('/members/')).toBe(1);
		// One id is missing: asked again, and left out of the answer.
		expect(await w.runtime.members(['u1', 'gone'])).toEqual(new Map([['u1', ann]]));
		expect(w.count('/members/')).toBe(2);
		w.advance(MISS_REFRESH_MS - 1);
		await w.runtime.members(['gone']);
		expect(w.count('/members/')).toBe(2);
		w.advance(1);
		expect(await w.runtime.members(['gone'])).toEqual(new Map());
		expect(w.count('/members/')).toBe(3);
	});

	test('members: в ответе только спрошенные', async () => {
		const w = world();
		await w.runtime.members(['u1']);
		expect(await w.runtime.members(['gone'])).toEqual(new Map());
	});

	test('minGapMs из опций задаёт окно', async () => {
		const w = world(5);
		await w.runtime.keyOf(await w.pass('nope'), 1);
		w.advance(5);
		await w.runtime.keyOf(await w.pass('nope'), 1);
		expect(w.count('/projects/')).toBe(3);
	});

	test('токен бота живёт по часам сервиса: после его срока выдаётся новый', async () => {
		const w = world();
		await w.runtime.keyOf(await w.pass('a'), 1);
		w.advance(CACHE_TTL_MS + 1);
		await w.runtime.keyOf(await w.pass('a'), 1);
		expect(w.count('/auth/o/token/')).toBe(1);
		// The token lives 36 000 s and is renewed 600 s early.
		w.advance(36_000_000);
		await w.runtime.keyOf(await w.pass('a'), 1);
		expect(w.count('/auth/o/token/')).toBe(2);
	});

	test('запрос токена несёт скоупы приложения', async () => {
		const w = world();
		await w.runtime.keyOf(await w.pass('a'), 1);
		expect(w.scopes).toEqual([PLANE_SCOPES.join(' ')]);
	});
});

describe('createRuntime: часы по умолчанию', () => {
	test('без now кэш живёт по настоящему времени: два чтения — один запрос', async () => {
		let projectsFetched = 0;
		const runtime = createRuntime(configOf().tenants[0]!, {
			planeUrl: 'https://plane.example.com',
			fetch: async (url) => {
				const { pathname } = new URL(url);
				if (pathname === '/auth/o/token/') return json({ access_token: 't', expires_in: 36_000 });
				projectsFetched++;
				return json({ results: [row('a')], next_page_results: false });
			},
		});
		await runtime.keyOf(await passOf(runtime, 'a'), 1);
		await runtime.keyOf(await passOf(runtime, 'a'), 2);
		expect(projectsFetched).toBe(1);
	});
});

describe('createRuntime: offered и warm', () => {
	test('offered: null на холодном старте, после загрузки — список, после сбоя обновления — прежний', async () => {
		const w = world();
		expect(w.runtime.offered()).toBeNull();
		await w.runtime.keyOf(await w.pass('a'), 1);
		expect(w.runtime.offered()).toEqual([listed('a')]);
		w.failProjects(true);
		w.advance(CACHE_TTL_MS + 1);
		await expect(w.runtime.keyOf(await w.pass('a'), 1)).rejects.toThrow();
		expect(w.runtime.offered()).toEqual([listed('a')]);
	});

	test('warm: загружает проекты и пользователя бота; сбой Plane — отклонение', async () => {
		const w = world();
		await w.runtime.warm();
		expect(w.runtime.offered()).toEqual([listed('a')]);
		expect(w.count('/app-installation/')).toBe(1);
		expect(w.count('/projects/')).toBe(1);
		const bad = world();
		bad.failProjects(true);
		await expect(bad.runtime.warm()).rejects.toThrow();
		expect(bad.runtime.offered()).toBeNull();
	});

	test('warm перечитывает проекты мимо живого кэша', async () => {
		const w = world();
		await w.runtime.keyOf(await w.pass('a'), 1);
		w.setProjects([row('a'), row('b')]);
		await w.runtime.warm();
		expect(w.runtime.offered()?.map((p) => p.id)).toEqual(['a', 'b']);
	});

	test('архивный проект не предлагается, но его ключ строится', async () => {
		const w = world();
		w.setProjects([row('a'), { ...row('b'), archived_at: '2026-01-01T00:00:00Z' }]);
		await w.runtime.warm();
		expect(w.runtime.offered()?.map((p) => p.id)).toEqual(['a']);
		expect(await w.runtime.keyOf(await w.pass('b'), 2)).toBe('B-2');
	});
});

const [A, B, C] = ['project-a', 'project-b', 'project-c'];
const L = 'label-secret';
const NEW_ITEM = {
	name: 'New',
	description_html: '',
	external_id: 'e1',
	external_source: 'discord',
};
const NEW_COMMENT = { comment_html: '', external_id: 'e2', external_source: 'discord' };

/** Plane with three projects and an item of each kind; `calls` names every request, in order. */
function seen(over: Partial<Tenant> = {}) {
	const plane = new FakePlane();
	addProjects(
		plane,
		[A, B, C].map((id, i) => ({
			id,
			identifier: ['AAA', 'BBB', 'CCC'][i]!,
			name: id,
			archived: false,
		})),
	);
	const seed = (id: string, project: string, number: number, labels: string[] | null = []) =>
		plane.server.addItem({
			id,
			project,
			sequence_id: number,
			name: `name of ${id}`,
			state: 'state-1',
			labels,
		});
	seed('labelled', A, 1, ['label-other', L]);
	seed('unknown', A, 2, null);
	seed('plain', A, 3, ['label-other']);
	seed('secret', B, 4);
	seed('unlisted', C, 5);
	const tenant: Tenant = {
		...configOf().tenants[0]!,
		projects: [A, B],
		hiddenProjects: [B],
		hiddenLabels: [{ projectId: A, labelId: L }],
		...over,
	};
	const rt = createRuntime(tenant, { planeUrl: 'https://plane.example.com', plane });
	return { plane, rt, calls: plane.calls };
}

const statusOf = (promise: Promise<unknown>) =>
	promise.then(
		() => null,
		(error: unknown) => (error instanceof PlaneApiError ? error.status : error),
	);

describe('what the server may not see', () => {
	test('скрытый проект и проект вне списка не получают пропуска, и Plane не спрошен', () => {
		const { rt, calls } = seen();
		expect([B, C].map((id) => rt.project(id))).toEqual([null, null]);
		expect(rt.project(A)?.projectId).toBe(A);
		expect(calls).toEqual([]);
	});

	test('item: скрытая метка и неизвестные метки — null, одно чтение', async () => {
		const { rt, calls } = seen();
		const project = rt.project(A)!;
		for (const id of ['labelled', 'unknown']) {
			calls.length = 0;
			expect(await rt.item(project, id)).toBeNull();
			expect(calls).toEqual(['getWorkItem']);
		}
		calls.length = 0;
		expect(await rt.item(project, 'plain')).toMatchObject({ id: 'plain', projectId: A });
		expect(calls).toEqual(['getWorkItem']);
	});

	test('скрывает только пара «проект, метка»: та же метка в другом проекте задачу не прячет', async () => {
		const { rt, plane } = seen({ hiddenProjects: [] });
		plane.server.items.get('secret')!.labels = [L];
		expect(await rt.read(rt.project(B)!, 'secret')).toMatchObject({ id: 'secret' });
		expect(await rt.readByKey('BBB-4')).toMatchObject({ id: 'secret' });
	});

	test('item проекта без скрытых меток не читает задачу, хотя в тенанте они есть', async () => {
		const { rt, calls } = seen({ hiddenProjects: [] });
		expect(await rt.item(rt.project(B)!, 'secret')).toMatchObject({ id: 'secret', projectId: B });
		expect(calls).toEqual([]);
	});

	test('item в тенанте без hiddenLabels не читает задачу', async () => {
		const { rt, calls } = seen({ hiddenLabels: [] });
		expect(await rt.item(rt.project(A)!, 'labelled')).toMatchObject({
			id: 'labelled',
			projectId: A,
		});
		expect(calls).toEqual([]);
	});

	test('read: скрытая метка — null, без неё задача целиком', async () => {
		const { rt } = seen();
		const project = rt.project(A)!;
		expect(await rt.read(project, 'labelled')).toBeNull();
		expect(await rt.read(project, 'unknown')).toBeNull();
		expect(await rt.read(project, 'plain')).toMatchObject({
			id: 'plain',
			projectId: A,
			sequenceId: 3,
			name: 'name of plain',
		});
	});

	test('readById: скрытая метка — null, без неё задача', async () => {
		const { rt } = seen();
		const project = rt.project(A)!;
		expect(await rt.readById(project, 'labelled')).toBeNull();
		expect(await rt.readById(project, 'plain')).toMatchObject({ id: 'plain', projectId: A });
	});

	test('read и item: задачи, которой нет в Plane, — ошибка Plane: 403, архивная — 404', async () => {
		const { rt, plane } = seen();
		archive(plane, 'plain');
		const project = rt.project(A)!;
		for (const [id, status] of [
			['gone', 403],
			['plain', 404],
		] as const) {
			expect(await statusOf(rt.read(project, id))).toBe(status);
			expect(await statusOf(rt.item(project, id))).toBe(status);
		}
	});

	test('задача, перенесённая в скрытый проект, не читается', async () => {
		const { rt, plane } = seen();
		const moved = await plane.getWorkItem(B, 'secret');
		plane.getWorkItem = async () => moved;
		expect(await rt.read(rt.project(A)!, 'secret')).toBeNull();
		expect(await rt.item(rt.project(A)!, 'secret')).toBeNull();
	});

	test('readByKey: скрытое неотличимо от несуществующего ключа', async () => {
		const { rt } = seen();
		for (const key of ['AAA-99', 'BBB-4', 'CCC-5', 'AAA-1', 'AAA-2']) {
			expect(await rt.readByKey(key)).toBeNull();
		}
		expect(await rt.readByKey('AAA-3')).toMatchObject({ id: 'plain', name: 'name of plain' });
	});

	test('offered не называет скрытый проект и проект вне списка', async () => {
		const { rt } = seen();
		await rt.warm();
		expect(rt.offered()?.map((p) => p.id)).toEqual([A]);
	});

	test('locate называет проект и задачи, скрытой меткой или проектом', async () => {
		const { rt } = seen({ hiddenProjects: [A] });
		expect(await Promise.all(['labelled', 'plain'].map((id) => rt.locate(id)))).toEqual([A, A]);
	});

	test('locate: после 404 спрашивает следующий проект', async () => {
		const { rt, plane } = seen();
		const read = plane.getWorkItem.bind(plane);
		// A canned answer: 404 is what a former project of the item says for a few minutes after it had read it, 403 later.
		plane.getWorkItem = async (projectId, id) => {
			if (projectId === A) throw new PlaneApiError(404, 'GET', '/work-items/');
			return read(projectId, id);
		};
		expect(await rt.locate('secret')).toBe(B);
	});

	test('locate: архивная задача единственного проекта — null', async () => {
		const { rt, plane } = seen();
		for (const id of [B, C]) plane.server.projects.delete(id);
		archive(plane, 'plain');
		expect(await rt.locate('plain')).toBeNull();
	});

	test('locate: задачи, которой нет ни в одном проекте, нигде не находит', async () => {
		const { rt, plane, calls } = seen();
		plane.failNext('getWorkItem', new PlaneApiError(404, 'GET', '/work-items/'));
		expect(await rt.locate('gone')).toBeNull();
		expect(calls).toEqual(['listProjects', 'getWorkItem', 'getWorkItem', 'getWorkItem']);
	});

	test('locate: отказ не 404 и не 403 пробрасывается, дальше не спрашивает', async () => {
		const { rt, plane, calls } = seen();
		plane.failNext('getWorkItem');
		expect(await statusOf(rt.locate('secret'))).toBe(500);
		expect(calls).toEqual(['listProjects', 'getWorkItem']);
	});

	test('locate называет проект и скрытой задачи', async () => {
		const { rt } = seen();
		expect(await Promise.all(['secret', 'labelled', 'plain'].map((id) => rt.locate(id)))).toEqual([
			B,
			A,
			A,
		]);
	});

	test('список тенанта читается при вызове', () => {
		const { rt } = seen();
		rt.tenant.hiddenProjects = [A];
		expect(rt.project(A)).toBeNull();
		rt.tenant = { ...rt.tenant, hiddenProjects: [] };
		expect(rt.project(A)?.projectId).toBe(A);
	});

	test('plane: только девять методов, пара id берётся из пропуска', async () => {
		const { rt, plane } = seen();
		const asked: unknown[][] = [];
		const record = (name: string, answer: unknown) =>
			Object.assign(plane, {
				[name]: async (...args: unknown[]) => (asked.push([name, ...args]), answer),
			});
		record('botUserId', 'bot');
		record('getWorkItemModules', []);
		record('getComment', {});
		record('findCommentByExternalId', null);
		record('createComment', {});
		record('findWorkItemByExternalId', null);
		record('createWorkItem', {});
		record('createRunActivity', undefined);
		record('createIntakeItem', {});
		const project = rt.project(A)!;
		const item = (await rt.item(project, 'plain'))!;
		expect(await rt.plane.botUserId()).toBe('bot');
		await rt.plane.getWorkItemModules(item, ['m1']);
		await rt.plane.getComment(item, 'c1');
		await rt.plane.findCommentByExternalId(item, 'src', ['x1']);
		await rt.plane.createComment(item, NEW_COMMENT);
		await rt.plane.findWorkItemByExternalId(project, 'src', 'x2');
		await rt.plane.createWorkItem(project, NEW_ITEM);
		await rt.plane.createRunActivity('run-1', 'body');
		await rt.plane.createIntakeItem(project, NEW_ITEM);
		expect(asked).toEqual([
			['botUserId'],
			['getWorkItemModules', A, 'plain', ['m1']],
			['getComment', A, 'plain', 'c1'],
			['findCommentByExternalId', A, 'plain', 'src', ['x1']],
			['createComment', A, 'plain', NEW_COMMENT],
			['findWorkItemByExternalId', A, 'src', 'x2'],
			['createWorkItem', A, NEW_ITEM],
			['createRunActivity', 'run-1', 'body'],
			['createIntakeItem', A, NEW_ITEM],
		]);
		expect(Object.keys(rt.plane)).toEqual(asked.map(([name]) => name as string));
	});

	test('a plain object is not a pass', () => {
		const calls = (rt: TenantRuntime) => [
			// @ts-expect-error a project id is not a pass
			() => rt.plane.createWorkItem({ projectId: A }, NEW_ITEM),
			// @ts-expect-error a work item nobody checked
			() => rt.plane.createComment({ id: 'w1', projectId: A }, NEW_COMMENT),
			// @ts-expect-error a visible project is not a visible item
			() => rt.keyOf(rt.project(A)!, 1),
			// @ts-expect-error the raw read is not there
			() => rt.plane.getWorkItem(A, 'w1'),
		];
		expect(calls).toBeFunction();
	});
});
