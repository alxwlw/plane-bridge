import { describe, expect, test } from 'bun:test';

import { MISS_REFRESH_MS } from '@alxwlw/plane-kit/cache';

import { CACHE_TTL_MS, createRuntime } from '../src/runtime.ts';
import { configOf } from './config-fixture.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const row = (id: string) => ({ id, identifier: id.toUpperCase(), name: id });
/** What the runtime makes of a row. */
const listed = (id: string) => ({ ...row(id), archived: false });

function world(minGapMs?: number) {
	let clock = 1_000_000;
	const hits: string[] = [];
	let projects: Array<ReturnType<typeof row> & { archived_at?: string }> = [row('a')];
	let failProjects = false;
	let states = [{ id: 's1', name: 'Todo', group: 'backlog' }];
	const fetch = async (url: string, init: RequestInit): Promise<Response> => {
		const { pathname } = new URL(url);
		hits.push(`${init.method} ${pathname}`);
		if (pathname === '/auth/o/token/') return json({ access_token: 't', expires_in: 36_000 });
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
		count,
		advance: (ms: number) => (clock += ms),
		setProjects: (p: typeof projects) => (projects = p),
		setStates: (s: typeof states) => (states = s),
		failProjects: (v: boolean) => (failProjects = v),
	};
}

describe('createRuntime: кэши', () => {
	test('keyOf: из кэша; проект новее кэша — Plane спрошен ещё раз; чужой id — не чаще раза в окно', async () => {
		const w = world();
		expect(await w.runtime.keyOf('a', 1)).toBe('A-1');
		await w.runtime.keyOf('a', 2);
		expect(w.count('/projects/')).toBe(1);
		w.setProjects([row('a'), row('b')]);
		expect(await w.runtime.keyOf('b', 3)).toBe('B-3');
		expect(w.count('/projects/')).toBe(2);
		expect(await w.runtime.keyOf('nope', 1)).toBeNull();
		w.advance(MISS_REFRESH_MS - 1);
		expect(await w.runtime.keyOf('nope', 1)).toBeNull();
		expect(w.count('/projects/')).toBe(2);
		w.advance(1);
		expect(await w.runtime.keyOf('nope', 1)).toBeNull();
		expect(w.count('/projects/')).toBe(3);
	});

	test('lists: проект новее кэша — Plane спрошен ещё раз; чужой id — не чаще раза в окно', async () => {
		const w = world();
		expect(await w.runtime.lists('a')).toBe(true);
		await w.runtime.lists('a');
		expect(w.count('/projects/')).toBe(1);
		w.setProjects([row('a'), row('b')]);
		expect(await w.runtime.lists('b')).toBe(true);
		expect(w.count('/projects/')).toBe(2);
		expect(await w.runtime.lists('nope')).toBe(false);
		w.advance(MISS_REFRESH_MS - 1);
		expect(await w.runtime.lists('nope')).toBe(false);
		expect(w.count('/projects/')).toBe(2);
		w.advance(1);
		expect(await w.runtime.lists('nope')).toBe(false);
		expect(w.count('/projects/')).toBe(3);
	});

	test('state: кэш по проекту; новое состояние спрошено ещё раз; чужой id — не чаще раза в окно', async () => {
		const w = world();
		expect((await w.runtime.state('p1', 's1'))?.name).toBe('Todo');
		await w.runtime.state('p1', 's1');
		await w.runtime.state('p2', 's1');
		expect(w.count('/states/')).toBe(2);
		w.setStates([
			{ id: 's1', name: 'Todo', group: 'backlog' },
			{ id: 's2', name: 'Done', group: 'completed' },
		]);
		expect((await w.runtime.state('p1', 's2'))?.name).toBe('Done');
		expect(w.count('/states/')).toBe(3);
		expect(await w.runtime.state('p1', 'nope')).toBeNull();
		w.advance(MISS_REFRESH_MS - 1);
		expect(await w.runtime.state('p1', 'nope')).toBeNull();
		expect(w.count('/states/')).toBe(3);
		w.advance(1);
		expect(await w.runtime.state('p1', 'nope')).toBeNull();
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
		await w.runtime.keyOf('nope', 1);
		w.advance(5);
		await w.runtime.keyOf('nope', 1);
		expect(w.count('/projects/')).toBe(3);
	});

	test('токен бота живёт по часам сервиса: после его срока выдаётся новый', async () => {
		const w = world();
		await w.runtime.keyOf('a', 1);
		w.advance(CACHE_TTL_MS + 1);
		await w.runtime.keyOf('a', 1);
		expect(w.count('/auth/o/token/')).toBe(1);
		// The token lives 36 000 s and is renewed 600 s early.
		w.advance(36_000_000);
		await w.runtime.keyOf('a', 1);
		expect(w.count('/auth/o/token/')).toBe(2);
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
		await runtime.keyOf('a', 1);
		await runtime.keyOf('a', 2);
		expect(projectsFetched).toBe(1);
	});
});

describe('createRuntime: offered и warm', () => {
	test('offered: null на холодном старте, после загрузки — список, после сбоя обновления — прежний', async () => {
		const w = world();
		expect(w.runtime.offered()).toBeNull();
		await w.runtime.keyOf('a', 1);
		expect(w.runtime.offered()).toEqual([listed('a')]);
		w.failProjects(true);
		w.advance(CACHE_TTL_MS + 1);
		await expect(w.runtime.keyOf('a', 1)).rejects.toThrow();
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
		await w.runtime.keyOf('a', 1);
		w.setProjects([row('a'), row('b')]);
		await w.runtime.warm();
		expect(w.runtime.offered()?.map((p) => p.id)).toEqual(['a', 'b']);
	});

	test('архивный проект не предлагается, но его ключ строится', async () => {
		const w = world();
		w.setProjects([row('a'), { ...row('b'), archived_at: '2026-01-01T00:00:00Z' }]);
		await w.runtime.warm();
		expect(w.runtime.offered()?.map((p) => p.id)).toEqual(['a']);
		expect(await w.runtime.keyOf('b', 2)).toBe('B-2');
	});
});
