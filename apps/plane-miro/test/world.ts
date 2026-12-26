import { createHmac } from 'node:crypto';

import type { LogEntry } from '@alxwlw/plane-kit/log';

import type { Tenant } from '../src/config.ts';
import { createApp } from '../src/index.ts';
import type { TenantRuntime } from '../src/runtime.ts';
import { Store } from '../src/store.ts';
import { configOf } from './config-fixture.ts';
import { type FakeBoard, FakeMiro } from './fake-miro.ts';
import { FakePlane } from './fake-plane.ts';

export const BOARD = 'uXjVb1=';
export const NOW_SEC = 1_000_000;
/** Names of the MiroApi methods that change the board. */
export const MIRO_WRITES = ['createAppCard', 'updateAppCard', 'reattachConnector', 'deleteItem'];
/** The url a work item links its card with. */
export const cardUrl = (boardId: string, cardId: string): string =>
	`https://miro.com/app/board/${boardId}/?moveToWidget=${cardId}`;

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');

/** A signed Miro id token; `over` replaces claims, `secret` the signing key. */
export function jwt(over: Record<string, unknown> = {}, secret = 'miro-sec'): string {
	const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({
		iss: 'miro',
		sub: '3458764500000000099',
		exp: NOW_SEC + 600,
		team: '3458764500000000001',
		user: '42',
		...over,
	})}`;
	return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}

export type World = ReturnType<typeof world>;
/** Written out: `Pick<World, …>` would make the type of `world` depend on itself. */
type Shared = { store?: Store; plane?: FakePlane; miro?: FakeMiro };

function seededPlane(): FakePlane {
	const plane = new FakePlane();
	const { server } = plane;
	server.addProject({ id: 'p1', identifier: 'LAB', name: 'Лаборатория' });
	server.addProject({ id: 'p-hidden', identifier: 'HID', name: 'Скрытый' });
	server.addProject({
		id: 'p-arch',
		identifier: 'OLD',
		name: 'Архив',
		archived_at: '2026-10-01T00:00:00Z',
	});
	server.addState({ id: 's-backlog', project: 'p1', name: 'Backlog', group: 'backlog' });
	server.addState({ id: 's-started', project: 'p1', name: 'In Progress', group: 'started' });
	server.addState({ id: 's-odd', project: 'p1', name: 'Особый', group: 'weird' });
	server.addMember({ id: 'u1', display_name: 'Аня' });
	server.addMember({ id: 'u2', display_name: 'Борис' });
	return plane;
}

function seededMiro(): FakeMiro {
	const miro = new FakeMiro();
	const board = miro.addBoard(BOARD, 'Доска');
	board.items.set('77', frame('77', 'Фрейм'));
	board.items.set('101', sticky('101', '<p>Первый стикер</p>', 10, 20));
	board.items.set('102', sticky('102', '<p>Второй</p><p>стикер</p>', 300, 20));
	board.connectors.push(
		{ id: 'c1', startItemId: '101', endItemId: '102' },
		{ id: 'c3', startItemId: '500', endItemId: '501' },
	);
	return miro;
}

/**
 * One tenant with FakePlane, FakeMiro, an in-memory Store and the app of index.ts on top.
 * Board `uXjVb1=` ("Доска") holds frame 77 ("Фрейм") with stickers 101 and 102 inside, and connector c1 101 → 102.
 * Project p1 (LAB) is visible; p-hidden is hidden by the tenant config, p-arch is archived.
 * `shared`: the same database, Plane and board behind another config, as after a restart; they come as they are.
 */
export function world(over: Partial<Tenant> = {}, shared: Shared = {}) {
	const base = configOf();
	const tenant: Tenant = {
		...(base.tenants[0] as Tenant),
		hiddenProjects: ['p-hidden'],
		...over,
	};
	const config = { ...base, tenants: [tenant] };
	const plane = shared.plane ?? seededPlane();
	const miro = shared.miro ?? seededMiro();
	const board = miro.boards.get(BOARD) as FakeBoard;
	const store = shared.store ?? new Store(':memory:');
	const logs: LogEntry[] = [];
	const log = (e: LogEntry) => logs.push(e);
	const app = createApp(config, {
		store,
		web: () => null,
		log,
		now: () => NOW_SEC * 1000,
		plane: () => plane,
		miro: () => miro,
	});
	const rt = app.runtimes.get(tenant.id) as TenantRuntime;
	const call = async (
		method: string,
		path: string,
		opts: {
			body?: unknown;
			raw?: string;
			token?: string | null;
			headers?: Record<string, string>;
		} = {},
	) => {
		const token = opts.token === undefined ? jwt() : opts.token;
		return app.fetch(
			new Request(`http://x${path}`, {
				method,
				headers: {
					...(token === null ? {} : { authorization: `Bearer ${token}` }),
					...opts.headers,
				},
				...(opts.raw !== undefined
					? { body: opts.raw }
					: opts.body !== undefined
						? { body: JSON.stringify(opts.body) }
						: {}),
			}),
		);
	};
	return {
		tenant,
		config,
		plane,
		miro,
		board,
		store,
		logs,
		log,
		rt,
		fetch: app.fetch,
		idle: app.idle as () => Promise<void>,
		call,
	};
}

/** Puts the card of a work item of FakePlane on the board through the service's own code; its id. Leaves no calls and no logs behind. */
export async function placed(
	w: Pick<World, 'rt' | 'store' | 'miro' | 'plane' | 'log' | 'logs'>,
	workItemId: string,
	boardId: string = BOARD,
): Promise<string> {
	const traces = [w.miro.calls, w.plane.calls, w.logs].map(
		(list: unknown[]) => [list, list.length] as const,
	);
	const { server } = w.plane;
	const links = new Set(server.linksOf(workItemId).map((link) => link.id));
	const stored = server.items.get(workItemId);
	const project = stored === undefined ? null : w.rt.project(stored.project);
	const item = project === null ? null : await w.rt.read(project, workItemId);
	if (item === null) throw new Error(`placed: ${workItemId} cannot be read`);
	const boardName = w.miro.boards.get(boardId)?.name ?? '';
	const done = await w.store.cards.put(w.rt, item, { boardId, boardName, near: null }, w.log);
	if (done === null) throw new Error(`placed: no card for ${workItemId}`);
	// cut in place: a test may hold these arrays
	for (const [list, length] of traces) list.length = length;
	for (const link of server.linksOf(workItemId))
		if (!links.has(link.id)) server.links.delete(link.id);
	return done.cardId;
}

/** The webhook of a change of the work item, as FakePlane has it now. */
export async function synced(w: World, workItemId: string): Promise<void> {
	const row = w.plane.server.items.get(workItemId);
	if (row === undefined) throw new Error(`synced: no work item ${workItemId}`);
	const item = w.rt.visible({
		id: row.id,
		projectId: row.project,
		sequenceId: row.sequence_id,
		name: row.name,
		stateId: row.state,
		assignees: [...row.assignees],
	});
	if (item !== null) await w.store.cards.refresh(w.rt, item, w.log);
}

export function sticky(
	id: string,
	html: string,
	x: number,
	y: number,
	parentId: string | null = '77',
) {
	return { id, type: 'sticky_note', html, x, y, width: 200, height: 200, parentId };
}

export function frame(id: string, title: string) {
	return { id, type: 'frame', html: title, x: 0, y: 0, width: 800, height: 600, parentId: null };
}

/** Holds every createAppCard of `miro` until `open()`; `entered` settles once the first one is waiting. */
export function gateCreateAppCard(miro: FakeMiro): { entered: Promise<void>; open: () => void } {
	const entered = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const create = miro.createAppCard.bind(miro);
	miro.createAppCard = async (boardId, card, place) => {
		entered.resolve();
		await gate.promise;
		return create(boardId, card, place);
	};
	return { entered: entered.promise, open: () => gate.resolve() };
}

/** A work item seeded straight into FakePlane. */
export function seedItem(
	plane: FakePlane,
	id: string,
	over: Partial<{
		projectId: string;
		sequenceId: number;
		name: string;
		stateId: string;
		assignees: string[];
		descriptionHtml: string | null;
	}> = {},
): void {
	const {
		projectId = 'p1',
		sequenceId = 7,
		name = 'Существующая',
		stateId = 's-backlog',
		assignees = [],
		descriptionHtml = '<p>Было</p>',
	} = over;
	plane.server.addItem({
		id,
		project: projectId,
		sequence_id: sequenceId,
		name,
		state: stateId,
		assignees: [...assignees],
		description_html: descriptionHtml,
	});
}

/** The links of a work item as they were posted, oldest first. */
export const linksOf = ({ server }: FakePlane, workItemId: string) =>
	server.linksOf(workItemId).map(({ url, title }) => ({ url, title }));

/** Archives a work item: reads do not show it, a create still names it. */
export function archive({ server }: FakePlane, workItemId: string, at = true): void {
	if (at) return server.archive(workItemId);
	// The server has no method for the way back.
	const item = server.items.get(workItemId);
	if (item === undefined) throw new Error(`archive: no work item ${workItemId}`);
	item.archived_at = null;
}
