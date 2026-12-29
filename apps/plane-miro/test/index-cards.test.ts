// The built application over a signed delivery: what a hidden project does to the card of its work item.
import { createHmac } from 'node:crypto';

import { PlaneApiError } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import { handleTransferred } from '../src/index.ts';
import { handleLinkCreated } from '../src/links.ts';
import { fixture } from './fixtures.ts';
import { BOARD, placed, seedItem, type World, world } from './world.ts';

const BOARD2 = 'uXjVb2=';

/**
 * A card of work item w1 put on the board while its project was visible, then the same database, Plane and board
 * behind a config that hides the project.
 */
async function hidden() {
	const before = world();
	seedItem(before.plane, 'w1');
	const cardId = await placed(before, 'w1');
	return { w: world({ hiddenProjects: ['p1'] }, before), cardId };
}
type Hidden = Awaited<ReturnType<typeof hidden>>['w'];

/** Delivers the fixture, addressed to the tenant and to w1, and waits for its job. */
async function deliver(w: Hidden, name: string, data: Record<string, unknown>) {
	const body = structuredClone(fixture(name).body) as {
		workspace_id: string;
		data: Record<string, unknown>;
	};
	body.workspace_id = w.tenant.workspaceId;
	Object.assign(body.data, { id: 'w1' }, data);
	const raw = JSON.stringify(body);
	const signature = createHmac('sha256', w.tenant.webhookSecret).update(raw).digest('hex');
	const res = await w.fetch(
		new Request('http://x/plane/webhook', {
			method: 'POST',
			body: raw,
			headers: { 'x-plane-event': 'issue', 'x-plane-signature': signature },
		}),
	);
	expect(res.status).toBe(200);
	await w.idle();
}

describe('a work item of a hidden project', () => {
	test('a change in a hidden project leaves its card alone', async () => {
		const { w } = await hidden();
		await deliver(w, 'plane-issue-state', { project: 'p1', state: { id: 's-started' } });
		expect(w.logs.find((e) => e.event === 'plane.accepted')).toMatchObject({
			kind: 'workitem.changed',
		});
		expect(w.logs.filter((e) => e.level === 'error' || e.level === 'warn')).toEqual([]);
		expect(w.plane.calls).toEqual([]);
		expect(w.miro.calls).toEqual([]);
	});

	test('a deleted item of a hidden project still turns its card disabled', async () => {
		const { w, cardId } = await hidden();
		await deliver(w, 'plane-issue-deleted', {});
		expect(w.miro.cardsOn(BOARD)[0]?.card.status).toBe('disabled');
		expect(w.store.cards.owner('acme', BOARD, cardId)).toBeNull();
	});
});

/** Delivers the webhook of a transfer of w1 and waits for its job; `delivery` is what tells two of them apart. */
async function transferred(w: World, projectId: string, delivery = 'd1') {
	const raw = JSON.stringify({
		event: 'issue',
		action: 'transferred',
		workspace_id: w.tenant.workspaceId,
		data: { id: 'w1', project: projectId },
	});
	const signature = createHmac('sha256', w.tenant.webhookSecret).update(raw).digest('hex');
	const res = await w.fetch(
		new Request('http://x/plane/webhook', {
			method: 'POST',
			body: raw,
			headers: {
				'x-plane-event': 'issue',
				'x-plane-signature': signature,
				'x-plane-delivery': delivery,
			},
		}),
	);
	expect(res.status).toBe(200);
	await w.idle();
}

/** A world with a second visible project p2 (WEB). */
function withSecondProject(over: Parameters<typeof world>[0] = {}) {
	const w = world(over);
	const { server } = w.plane;
	server.addProject({ id: 'p2', identifier: 'WEB', name: 'Web' });
	server.addState({ id: 's2-backlog', project: 'p2', name: 'Backlog', group: 'backlog' });
	return w;
}

/** Item w1 (LAB-7) with a card on the board, put for sticker 101. No calls left behind. */
async function converted(over: Parameters<typeof world>[0] = {}) {
	const w = withSecondProject(over);
	seedItem(w.plane, 'w1');
	const project = w.rt.project('p1');
	const item = project === null ? null : await w.rt.read(project, 'w1');
	const sticker = w.miro.item(BOARD, '101');
	if (item === null || sticker === null) throw new Error('converted: nothing to convert');
	const put = await w.store.cards.put(
		w.rt,
		item,
		{ boardId: BOARD, boardName: 'Board', sticker },
		w.log,
	);
	if (put === null) throw new Error('converted: no card');
	w.store.putSource('acme', BOARD, '101', { workItemId: 'w1', projectId: 'p1', key: 'LAB-7' });
	w.miro.calls.length = 0;
	w.plane.calls.length = 0;
	return { w, cardId: put.cardId };
}

const titles = (w: World) => w.miro.cardsOn(BOARD).map((c) => c.card.title);
const source = (w: World) => w.store.getSource('acme', BOARD, '101');
/** What the panel gets when it opens the card. */
async function panel(w: World, cardId: string, boardId = BOARD) {
	const query = `board=${encodeURIComponent(boardId)}&item=${cardId}`;
	const res = await w.call('GET', `/miro/api/card?${query}`);
	return { status: res.status, key: ((await res.json()) as { key?: unknown }).key };
}
const problems = (w: World) => w.logs.filter((e) => e.level === 'error' || e.level === 'warn');

describe('a transferred work item', () => {
	test('its card shows the new key, and the card and the sticker record the new project', async () => {
		const { w, cardId } = await converted();
		w.plane.server.transfer('w1', 'p2');

		await transferred(w, 'p2');

		expect(titles(w)).toEqual(['WEB-1 Существующая']);
		expect(w.store.cards.owner('acme', BOARD, cardId)).toEqual({
			workItemId: 'w1',
			projectId: 'p2',
		});
		expect(source(w)).toEqual({ workItemId: 'w1', projectId: 'p2', key: 'WEB-1' });
		// nothing new is published: no card, no link, no comment, no work item
		expect(w.miro.calls).toEqual(['updateAppCard']);
		expect(w.plane.calls.filter((c) => /^(create|update)/.test(c))).toEqual([]);
		expect(problems(w)).toEqual([]);
	});

	test('a card without a sticker is re-read and rewritten too', async () => {
		const w = withSecondProject();
		seedItem(w.plane, 'w1');
		await placed(w, 'w1');
		w.plane.server.transfer('w1', 'p2');

		await transferred(w, 'p2');

		expect(titles(w)).toEqual(['WEB-1 Существующая']);
	});

	test('a sticker whose card is forgotten still gets the new project and key', async () => {
		const w = withSecondProject();
		seedItem(w.plane, 'w1');
		w.store.putSource('acme', BOARD, '101', { workItemId: 'w1', projectId: 'p1', key: 'LAB-7' });
		w.plane.server.transfer('w1', 'p2');

		await transferred(w, 'p2');

		expect(source(w)).toEqual({ workItemId: 'w1', projectId: 'p2', key: 'WEB-1' });
		expect(w.miro.calls).toEqual([]);
	});

	test('an item with neither a card nor a sticker costs no request to Plane', async () => {
		const w = withSecondProject();
		seedItem(w.plane, 'w1');
		w.plane.server.transfer('w1', 'p2');

		await transferred(w, 'p2');

		expect(w.logs.find((e) => e.event === 'plane.accepted')).toMatchObject({
			kind: 'workitem.transferred',
		});
		expect(w.plane.calls).toEqual([]);
		expect(w.miro.calls).toEqual([]);
		expect(problems(w)).toEqual([]);
	});

	test('into a hidden project: the card turns disabled, and nothing of the item reaches Miro', async () => {
		const { w, cardId } = await converted();
		w.plane.server.transfer('w1', 'p-hidden');

		await transferred(w, 'p-hidden');

		expect(w.miro.cardsOn(BOARD)[0]?.card.status).toBe('disabled');
		expect(titles(w)).toEqual(['LAB-7 Существующая']);
		expect(w.miro.calls).toEqual(['updateAppCard']);
		expect(w.plane.calls).toEqual([]);
		expect(w.store.cards.owner('acme', BOARD, cardId)).toBeNull();
		expect(source(w)).toEqual({ workItemId: 'w1', projectId: 'p-hidden', key: '' });
		const res = await w.call('POST', '/miro/api/convert', {
			body: { boardId: BOARD, projectId: 'p1', author: 'Ann', itemIds: ['101'] },
		});
		expect(await res.json()).toEqual({
			results: [{ itemId: '101', ok: false, error: 'unknown_project' }],
		});
		expect(w.plane.server.createdItems).toEqual([]);
	});

	// An archived item is 404 by id as well: nothing about the card follows from it.
	test('the new project does not show the item: no error, the card untouched, the key left empty', async () => {
		const { w, cardId } = await converted();
		w.plane.server.transfer('w1', 'p2');
		w.plane.server.archive('w1');

		await transferred(w, 'p2');

		expect(problems(w)).toEqual([]);
		expect(w.miro.calls).toEqual([]);
		expect(titles(w)).toEqual(['LAB-7 Существующая']);
		expect(w.store.cards.owner('acme', BOARD, cardId)?.projectId).toBe('p2');
		expect(source(w)).toEqual({ workItemId: 'w1', projectId: 'p2', key: '' });
	});

	test('a refused read fails the job, and the sticker no longer points at the former project', async () => {
		const { w } = await converted();
		w.plane.server.transfer('w1', 'p2');
		w.plane.server.forbidden.add('p2');

		await transferred(w, 'p2');

		expect(problems(w).map((e) => e.event)).toEqual(['job.dropped']);
		expect(source(w)).toEqual({ workItemId: 'w1', projectId: 'p2', key: '' });
		expect(w.miro.calls).toEqual([]);
	});

	test('a failed read comes out of the handler, and a repeated run finishes the job', async () => {
		const { w } = await converted();
		w.plane.server.transfer('w1', 'p2');
		const event = {
			kind: 'workitem.transferred',
			tenant: 'acme',
			eventKey: 'issue.transferred:w1:d1',
			workItemId: 'w1',
			projectId: 'p2',
		} as const;
		const run = () => handleTransferred(w.rt, w.store, event, w.log);
		w.plane.failNext('getWorkItem');

		await expect(run()).rejects.toMatchObject({ status: 500 });
		await run();

		expect(titles(w)).toEqual(['WEB-1 Существующая']);
		expect(source(w)).toEqual({ workItemId: 'w1', projectId: 'p2', key: 'WEB-1' });
	});

	test.each([
		[404, 'a second item is made', { ok: true }, 1],
		[403, 'it fails and nothing is made', { ok: false, error: 'plane_failed' }, 0],
	])(
		'its event lost, the former project answering %i: "To Plane" on its sticker, %s',
		async (answer, _name, result, made) => {
			// A sticker converted before, and nothing has read its item since: that is what a former project answers 403.
			const w = withSecondProject();
			seedItem(w.plane, 'w1');
			w.store.putSource('acme', BOARD, '101', { workItemId: 'w1', projectId: 'p1', key: 'LAB-7' });
			if (answer === 404) w.plane.server.noteRead('w1');
			w.plane.server.transfer('w1', 'p2');

			const res = await w.call('POST', '/miro/api/convert', {
				body: { boardId: BOARD, projectId: 'p1', author: 'Ann', itemIds: ['101'] },
			});

			expect(await res.json()).toMatchObject({ results: [{ itemId: '101', ...result }] });
			expect(w.plane.server.createdItems).toHaveLength(made);
		},
	);

	test('there and back: the second transfer is not a repeat of the first', async () => {
		const { w } = await converted();
		w.plane.server.transfer('w1', 'p2');
		await transferred(w, 'p2', 'd1');
		w.plane.server.transfer('w1', 'p1');
		await transferred(w, 'p1', 'd2');

		const key = `LAB-${w.plane.server.items.get('w1')?.sequence_id}`;
		expect(key).not.toBe('LAB-7');
		expect(titles(w)).toEqual([`${key} Существующая`]);
		expect(source(w)).toEqual({ workItemId: 'w1', projectId: 'p1', key });
	});

	test('then "To Plane" on its sticker makes no second item, and the panel reads the new key', async () => {
		const { w, cardId } = await converted();
		w.plane.server.transfer('w1', 'p2');
		await transferred(w, 'p2');

		const res = await w.call('POST', '/miro/api/convert', {
			body: { boardId: BOARD, projectId: 'p1', author: 'Ann', itemIds: ['101'] },
		});
		expect(await res.json()).toEqual({
			results: [{ itemId: '101', ok: true, key: 'WEB-1', cardId }],
		});
		expect(w.plane.server.createdItems).toEqual([]);
		expect(await panel(w, cardId)).toEqual({ status: 200, key: 'WEB-1' });
	});

	test('while its card is being put: the next "To Plane" records the new project, and the panel reads the card', async () => {
		const w = withSecondProject();
		seedItem(w.plane, 'w1');
		const create = w.miro.createAppCard.bind(w.miro);
		w.miro.createAppCard = async (boardId, card, place) => {
			w.miro.createAppCard = create;
			w.plane.server.transfer('w1', 'p2');
			// no row yet: the event finds no card to move
			await transferred(w, 'p2');
			return create(boardId, card, place);
		};
		const bound = await w.call('POST', '/miro/api/bind', {
			body: { boardId: BOARD, projectId: 'p1', author: 'Ann', itemId: '101', workItemId: 'w1' },
		});
		expect(await bound.json()).toEqual({
			result: { itemId: '101', ok: false, error: 'plane_failed' },
		});
		const cardId = w.miro.cardsOn(BOARD)[0]?.id as string;
		expect(w.store.cards.owner('acme', BOARD, cardId)?.projectId).toBe('p1');

		const again = await w.call('POST', '/miro/api/convert', {
			body: { boardId: BOARD, projectId: 'p1', author: 'Ann', itemIds: ['101'] },
		});
		expect(await again.json()).toEqual({
			results: [{ itemId: '101', ok: true, key: 'WEB-1', cardId }],
		});
		expect(await panel(w, cardId)).toEqual({ status: 200, key: 'WEB-1' });
	});

	// The former project answers 404 for a few minutes after it had read the item, as here, and 403 after that.
	test.each([
		[404, 404],
		[403, 502],
	])(
		'its event lost, the former project answering %i: the panel gets %i until a link to one board is added in the new project',
		async (answer, shown) => {
			const { w, cardId } = await converted();
			w.miro.addBoard(BOARD2, 'Second');
			const second = await placed(w, 'w1', BOARD2);
			w.plane.server.transfer('w1', 'p2');
			if (answer === 403) w.plane.failNext('getWorkItem', new PlaneApiError(403, 'GET', '/x/'));
			expect(await panel(w, cardId)).toMatchObject({ status: shown });

			await handleLinkCreated(
				w.rt,
				w.store,
				{
					kind: 'link.created',
					tenant: 'acme',
					eventKey: 'issue.link:w1:l1',
					actorId: 'u1',
					projectId: 'p2',
					workItemId: 'w1',
					url: `https://miro.com/app/board/${BOARD}/`,
				},
				w.log,
			);

			expect(w.miro.cardsOn(BOARD)).toHaveLength(1);
			expect(await panel(w, cardId)).toEqual({ status: 200, key: 'WEB-1' });
			expect(await panel(w, second, BOARD2)).toEqual({ status: 200, key: 'WEB-1' });
		},
	);
});
