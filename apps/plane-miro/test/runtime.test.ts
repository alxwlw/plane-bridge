import { describe, expect, test } from 'bun:test';

import { faceOf } from '../src/cards.ts';
import { loadConfig, PLANE_SCOPES } from '../src/config.ts';
import {
	CACHE_TTL_MS,
	createRuntime,
	type TenantRuntime,
	UnknownProject,
	type VisibleItem,
	type VisibleProject,
} from '../src/runtime.ts';
import { Store } from '../src/store.ts';
import { env, read } from './config-fixture.ts';
import { FakeMiro } from './fake-miro.ts';
import { FakePlane } from './fake-plane.ts';
import { archive, seedItem, world } from './world.ts';

/** A pass for a work item of the project, as a handler gets it from the runtime. */
function seen(w: { rt: TenantRuntime }, projectId: string): VisibleItem {
	const item = w.rt.visible({ id: 'w1', projectId });
	if (item === null) throw new Error('hidden');
	return item;
}

describe('createRuntime', () => {
	test('UUID конфига в верхнем регистре: проект скрыт и не предлагается (Plane шлёт id строчными)', async () => {
		const hidden = '0000000a-0000-4000-8000-00000000000b';
		const workspaceId = '0000000c-0000-4000-8000-00000000000d';
		const file = {
			tenants: [
				{
					id: 'acme',
					workspace: 'example-ws',
					workspaceId: workspaceId.toUpperCase(),
					plane: { clientId: 'example-client-id', appInstallationId: 'inst' },
					miro: { teamId: '3458764500000000001' },
					embed: false,
					hiddenProjects: [hidden.toUpperCase()],
				},
			],
		};
		const tenant = loadConfig(env(), read(JSON.stringify(file))).tenants[0];
		if (tenant === undefined) throw new Error('tenant');
		expect(tenant.workspaceId).toBe(workspaceId);
		const plane = new FakePlane();
		plane.server.addProject({ id: hidden, identifier: 'SEC', name: 'Секрет' });
		plane.server.addProject({ id: 'p1', identifier: 'LAB', name: 'Лаборатория' });
		const rt = createRuntime(tenant, {
			planeUrl: 'https://plane.example.com',
			store: new Store(':memory:'),
			plane,
			miro: new FakeMiro(),
		});
		expect(rt.project(hidden)).toBeNull();
		expect((await rt.projects()).map((p) => p.identifier)).toEqual(['LAB']);
	});

	test('appInstallationId заглавными: бот находится в списке установок', async () => {
		const file = {
			tenants: [
				{
					id: 'acme',
					workspace: 'example-ws',
					workspaceId: '00000000-0000-4000-8000-000000000001',
					plane: {
						clientId: 'example-client-id',
						appInstallationId: '0000000E-0000-4000-8000-00000000000F',
					},
					miro: { teamId: '3458764500000000001' },
					embed: false,
				},
			],
		};
		const tenant = loadConfig(env(), read(JSON.stringify(file))).tenants[0];
		if (tenant === undefined) throw new Error('tenant');
		const rt = createRuntime(tenant, {
			planeUrl: 'https://plane.example.com',
			store: new Store(':memory:'),
			fetch: async (url) => {
				if (url.endsWith('/auth/o/token/'))
					return Response.json({ access_token: 'bot-1', expires_in: 3600 });
				if (url.includes('/auth/o/app-installation/'))
					return Response.json([
						{ id: '0000000e-0000-4000-8000-000000000001', app_bot: 'other-bot' },
						{ id: '0000000e-0000-4000-8000-00000000000f', app_bot: 'bot-user' },
					]);
				return new Response(null, { status: 404 });
			},
		});
		expect(await rt.plane.botUserId()).toBe('bot-user');
	});

	test('кэш живёт десять минут', () => {
		expect(CACHE_TTL_MS).toBe(600_000);
	});

	test('projects: без скрытых и архивных, кэш на CACHE_TTL_MS', async () => {
		const w = world({ hiddenProjects: ['p-hidden'] });
		let now = 0;
		const rt = createRuntime(w.tenant, {
			planeUrl: 'https://plane.example.com',
			store: new Store(':memory:'),
			plane: w.plane,
			miro: w.miro,
			now: () => now,
		});
		expect((await rt.projects()).map((p) => p.id)).toEqual(['p1']);
		await rt.projects();
		expect(w.plane.calls).toEqual(['listProjects']);
		now = CACHE_TTL_MS - 1;
		await rt.projects();
		expect(w.plane.calls).toHaveLength(1);
		now = CACHE_TTL_MS;
		await rt.projects();
		expect(w.plane.calls).toEqual(['listProjects', 'listProjects']);
	});

	/** The world's runtime over a clock and a gap of the test's own. */
	const timed = (minGapMs = 1000) => {
		const w = world({ hiddenProjects: ['p-hidden'] });
		let now = 0;
		const rt = createRuntime(w.tenant, {
			planeUrl: 'https://plane.example.com',
			store: new Store(':memory:'),
			plane: w.plane,
			miro: w.miro,
			now: () => now,
			minGapMs,
		});
		const count = (call: string) => w.plane.calls.filter((c) => c === call).length;
		return { ...w, rt, count, advance: (ms: number) => void (now += ms) };
	};
	const fresh = { id: 'p9', identifier: 'NEW', name: 'Новый' };

	test('keyOf: проект новее списка — список спрошен ещё раз; чужой id — не чаще окна', async () => {
		const w = timed();
		await w.rt.projects();
		w.plane.server.addProject(fresh);
		expect(await w.rt.keyOf(seen(w, 'p9'), 1)).toBe('NEW-1');
		expect(w.count('listProjects')).toBe(2);
		await expect(w.rt.keyOf(seen(w, 'nope'), 1)).rejects.toThrow('unknown project');
		w.advance(999);
		await expect(w.rt.keyOf(seen(w, 'nope'), 1)).rejects.toThrow('unknown project');
		expect(w.count('listProjects')).toBe(2);
		w.advance(1);
		await expect(w.rt.keyOf(seen(w, 'nope'), 1)).rejects.toThrow('unknown project');
		expect(w.count('listProjects')).toBe(3);
	});

	test('offers: скрытый — без запроса; новый и возвращённый из архива находятся; чужой id — не чаще окна', async () => {
		const w = timed();
		expect(await w.rt.offers('p-hidden')).toBe(false);
		expect(w.plane.calls).toEqual([]);
		expect(await w.rt.offers('p1')).toBe(true);
		expect(w.count('listProjects')).toBe(1);
		w.plane.server.addProject(fresh);
		expect(await w.rt.offers('p9')).toBe(true);
		expect(w.count('listProjects')).toBe(2);
		w.advance(1000);
		w.plane.server.projects.get('p-arch')!.archived_at = null;
		expect(await w.rt.offers('p-arch')).toBe(true);
		expect(w.count('listProjects')).toBe(3);
		expect(await w.rt.offers('nope')).toBe(false);
		expect(w.count('listProjects')).toBe(3);
		w.advance(1000);
		expect(await w.rt.offers('nope')).toBe(false);
		expect(w.count('listProjects')).toBe(4);
	});

	test('offers: архивный проект не предлагается и после свежего списка', async () => {
		const w = timed();
		expect(await w.rt.offers('p-arch')).toBe(false);
	});

	test('search: задача скрытого или архивного проекта не отдаётся и список не перечитывает', async () => {
		const w = timed();
		await w.rt.projects();
		seedItem(w.plane, 'wh', { projectId: 'p-hidden', name: 'насос скрытый' });
		seedItem(w.plane, 'wa', { projectId: 'p-arch', name: 'насос архивный' });
		expect(await w.rt.search('насос')).toEqual([]);
		expect(w.count('listProjects')).toBe(1);
	});

	test('search: проект новее списка — список спрошен ещё раз; чужой проект — не чаще окна', async () => {
		const w = timed();
		await w.rt.projects();
		seedItem(w.plane, 'w1', { name: 'насос' });
		expect((await w.rt.search('насос')).map((h) => h.id)).toEqual(['w1']);
		expect(w.count('listProjects')).toBe(1);
		w.plane.server.addProject(fresh);
		seedItem(w.plane, 'wn', { projectId: 'p9', sequenceId: 1, name: 'насос новый' });
		expect((await w.rt.search('насос')).map((h) => h.id).toSorted()).toEqual(['w1', 'wn']);
		expect(w.count('listProjects')).toBe(2);
		// a project that search names and the list does not
		w.plane.server.addProject({ id: 'p-none', identifier: 'NONE' });
		const all = w.plane.listProjects.bind(w.plane);
		w.plane.listProjects = async () => (await all()).filter((p) => p.id !== 'p-none');
		seedItem(w.plane, 'wx', { projectId: 'p-none', name: 'насос чужой' });
		w.advance(999);
		expect((await w.rt.search('насос')).map((h) => h.id).toSorted()).toEqual(['w1', 'wn']);
		expect(w.count('listProjects')).toBe(2);
		w.advance(1);
		await w.rt.search('насос');
		expect(w.count('listProjects')).toBe(3);
	});

	test('state: по проекту и id; новое спрошено ещё раз, чужой id — не чаще окна', async () => {
		const w = world();
		const p1 = seen(w, 'p1');
		expect(await w.rt.state(p1, 's-started')).toEqual({
			id: 's-started',
			name: 'In Progress',
			group: 'started',
		});
		await w.rt.state(p1, 's-started');
		expect(w.plane.calls).toEqual(['listStates']);
		w.plane.server.addState({ id: 's-new', project: 'p1', name: 'Review', group: 'started' });
		expect((await w.rt.state(p1, 's-new'))?.name).toBe('Review');
		expect(w.plane.calls).toHaveLength(2);
		expect(await w.rt.state(p1, 'nope')).toBeNull();
		expect(w.plane.calls).toHaveLength(2);
	});

	test('memberNames: имена в порядке id, неизвестные пропущены; промах — не чаще окна', async () => {
		const w = world();
		expect(await w.rt.memberNames(['u2', 'ghost', 'u1'])).toEqual(['Борис', 'Аня']);
		expect(await w.rt.memberNames([])).toEqual([]);
		// The first miss on a cold cache asks twice; the next one inside the gap does not ask.
		expect(w.plane.calls).toEqual(['listMembers', 'listMembers']);
		await w.rt.memberNames(['ghost']);
		expect(w.plane.calls).toHaveLength(2);
	});

	test('по умолчанию строит PlaneClient и MiroClient с токеном команды из Store', async () => {
		const w = world();
		const calls: string[] = [];
		const store = new Store(':memory:');
		const rt = createRuntime(w.tenant, {
			planeUrl: 'https://plane.example.com',
			store,
			fetch: async (url, init) => {
				calls.push(`${init.method} ${url} ${new Headers(init.headers).get('authorization')}`);
				if (url.endsWith('/auth/o/token/'))
					return Response.json({ access_token: 'bot', expires_in: 3600 });
				if (url.startsWith('https://api.miro.com/'))
					return Response.json({ id: 'b', name: 'Доска' });
				return Response.json([]);
			},
		});
		await expect(rt.miro.getBoard('b')).rejects.toThrow('not connected');
		store.putMiroToken(w.tenant.miroTeamId, '42', 'miro-token');
		expect(await rt.miro.getBoard('b')).toEqual({ id: 'b', name: 'Доска', teamId: null });
		expect(calls.at(-1)).toBe('GET https://api.miro.com/v2/boards/b Bearer miro-token');
		await rt.projects();
		expect(calls.some((c) => c.includes('example-ws') && c.endsWith('Bearer bot'))).toBe(true);
	});

	test('PlaneClient получает секреты и установку тенанта; часы runtime доходят до токена', async () => {
		const w = world();
		const seen: Array<{ url: string; auth: string | null; body: string }> = [];
		let tokens = 0;
		let now = 0;
		const rt = createRuntime(w.tenant, {
			planeUrl: 'https://plane.example.com',
			store: new Store(':memory:'),
			now: () => now,
			fetch: async (url, init) => {
				seen.push({
					url,
					auth: new Headers(init.headers).get('authorization'),
					body: String(init.body ?? ''),
				});
				if (url.endsWith('/auth/o/token/')) {
					tokens++;
					return Response.json({ access_token: `bot-${tokens}`, expires_in: 3600 });
				}
				if (url.includes('/members/') || url.includes('/projects/')) return Response.json([]);
				return Response.json({ id: w.tenant.auth.appInstallationId, app_bot: 'bot-user' });
			},
		});
		expect(await rt.plane.botUserId()).toBe('bot-user');
		const basic = Buffer.from(`${w.tenant.auth.clientId}:${w.tenant.auth.clientSecret}`).toString(
			'base64',
		);
		expect(seen[0]?.auth).toBe(`Basic ${basic}`);
		expect(new URLSearchParams(seen[0]?.body).get('app_installation_id')).toBe(
			w.tenant.auth.appInstallationId,
		);
		expect(new URLSearchParams(seen[0]?.body).get('scope')).toBe(PLANE_SCOPES.join(' '));
		expect(seen[1]?.url).toBe(
			`https://plane.example.com/auth/o/app-installation/?id=${w.tenant.auth.appInstallationId}`,
		);
		expect(seen[1]?.auth).toBe('Bearer bot-1');
		// 3600 s lifetime minus the renewal margin: still cached at 2999 s, renewed at 3000 s
		now = 2_999_000;
		await rt.projects();
		expect(tokens).toBe(1);
		now = 3_000_000;
		await rt.memberNames(['ghost']);
		expect(tokens).toBe(2);
	});
});

describe('what the board may not see', () => {
	/** world(): p1 visible, p-hidden hidden by the tenant, p-arch archived, p-none unknown to Plane. */
	const seeded = () => {
		const w = world();
		seedItem(w.plane, 'w1', { name: 'pump' });
		seedItem(w.plane, 'wh', { projectId: 'p-hidden', sequenceId: 3, name: 'pump hidden' });
		seedItem(w.plane, 'wa', { projectId: 'p-arch', sequenceId: 1, name: 'pump archived' });
		return w;
	};
	const pass = (w: { rt: TenantRuntime }, projectId: string): VisibleProject => {
		const project = w.rt.project(projectId);
		if (project === null) throw new Error('hidden');
		return project;
	};

	test('project: a pass for what the tenant does not hide, without asking Plane', () => {
		const w = world();
		for (const id of ['p1', 'p-arch', 'p-none'])
			expect<object | null>(w.rt.project(id)).toEqual({ projectId: id });
		expect(w.rt.project('p-hidden')).toBeNull();
		expect(w.plane.calls).toEqual([]);
	});

	test('visible: the same object, null in a hidden project', () => {
		const w = world();
		for (const projectId of ['p1', 'p-arch', 'p-none']) {
			const item = { id: 'w1', projectId };
			expect<object | null>(w.rt.visible(item)).toBe(item);
		}
		expect(w.rt.visible({ id: 'w1', projectId: 'p-hidden' })).toBeNull();
		expect(w.plane.calls).toEqual([]);
	});

	test('offers and projects: neither hidden nor archived nor unknown', async () => {
		const w = world();
		expect(await w.rt.offers('p-hidden')).toBe(false);
		expect(w.plane.calls).toEqual([]);
		expect(await w.rt.offers('p1')).toBe(true);
		expect(await w.rt.offers('p-arch')).toBe(false);
		expect(await w.rt.offers('p-none')).toBe(false);
		expect((await w.rt.projects()).map((p) => p.id)).toEqual(['p1']);
	});

	test('search by key and by text: only the items of an offered project', async () => {
		const w = seeded();
		expect((await w.rt.search('LAB-7')).map((h) => h.id)).toEqual(['w1']);
		expect(await w.rt.search('HID-3')).toEqual([]);
		expect(await w.rt.search('OLD-1')).toEqual([]);
		expect((await w.rt.search('pump')).map((h) => h.id)).toEqual(['w1']);
	});

	test('keyOf: from the full project list; a project Plane does not have throws', async () => {
		const w = world();
		expect(await w.rt.keyOf(seen(w, 'p1'), 7)).toBe('LAB-7');
		expect(await w.rt.keyOf(seen(w, 'p-arch'), 1)).toBe('OLD-1');
		await expect(w.rt.keyOf(seen(w, 'p-none'), 1)).rejects.toBeInstanceOf(UnknownProject);
	});

	test('read: the item as Plane has it, null when gone or when the answer names a hidden project', async () => {
		const w = seeded();
		const p1 = pass(w, 'p1');
		expect<object | null>(await w.rt.read(p1, 'w1')).toEqual({
			id: 'w1',
			projectId: 'p1',
			sequenceId: 7,
			name: 'pump',
			stateId: 's-backlog',
			assignees: [],
			descriptionHtml: '<p>Было</p>',
		});
		archive(w.plane, 'wa');
		expect(await w.rt.read(pass(w, 'p-arch'), 'wa')).toBeNull();
		const hidden = await w.plane.getWorkItem('p-hidden', 'wh');
		w.plane.getWorkItem = async () => hidden;
		expect(await w.rt.read(p1, 'w1')).toBeNull();
	});

	test.failing('read: a work item Plane does not have is null (DX-330)', async () => {
		const w = seeded();
		expect(await w.rt.read(pass(w, 'p1'), 'nope')).toBeNull();
	});

	test('rt.plane has the six methods, each given the ids of the pass', async () => {
		const w = world();
		expect(Object.keys(w.rt.plane).sort()).toEqual([
			'botUserId',
			'createComment',
			'createLink',
			'createWorkItem',
			'findCommentByExternalId',
			'updateDescription',
		]);
		const asked: unknown[][] = [];
		const spy =
			<T>(result: T) =>
			async (...args: unknown[]) => {
				asked.push(args);
				return result;
			};
		w.plane.createWorkItem = spy({ id: 'n', created: true });
		w.plane.createLink = spy('created' as const);
		w.plane.updateDescription = spy(undefined);
		w.plane.findCommentByExternalId = spy(null);
		w.plane.createComment = spy({ id: 'c', created: true });
		const project = pass(w, 'p-arch');
		const item = seen(w, 'p1');
		const link = { url: 'https://example.com/a', title: 'a' };
		const fresh = { name: 'n', description_html: '', external_id: 'e', external_source: 's' };
		const comment = { comment_html: '', external_id: 'e', external_source: 's' };
		await w.rt.plane.createWorkItem(project, fresh);
		await w.rt.plane.createLink(item, link);
		await w.rt.plane.updateDescription(item, '<p>x</p>');
		await w.rt.plane.findCommentByExternalId(item, 'miro', ['k']);
		await w.rt.plane.createComment(item, comment);
		expect(asked).toEqual([
			['p-arch', fresh],
			['p1', 'w1', link],
			['p1', 'w1', '<p>x</p>'],
			['p1', 'w1', 'miro', ['k']],
			['p1', 'w1', comment],
		]);
		expect(await w.rt.plane.botUserId()).toBe(w.plane.server.botId);
	});

	test('a plain object is not a pass', () => {
		const item = { id: 'w1', projectId: 'p1' };
		const snapshot = { ...item, sequenceId: 7, name: 'n', stateId: 's', assignees: [] };
		const fresh = { name: 'n', description_html: '', external_id: 'e', external_source: 's' };
		const calls = (rt: TenantRuntime, project: VisibleProject) => [
			// @ts-expect-error a project id is not a pass
			() => rt.plane.createWorkItem({ projectId: 'p1' }, fresh),
			// @ts-expect-error a work item nobody checked
			() => rt.plane.createLink(item, { url: 'https://example.com/a', title: 'a' }),
			// @ts-expect-error an event's snapshot is not a pass
			() => faceOf(rt, snapshot),
			// @ts-expect-error a visible project is not a visible item
			() => rt.keyOf(project, 1),
			// @ts-expect-error a visible project and a raw id are not a visible item
			() => rt.keyOf({ ...project, id: 'w1' }, 1),
			// @ts-expect-error the raw read is not there
			() => rt.plane.getWorkItem('p1', 'w1'),
		];
		expect(calls).toBeFunction();
	});
});
