import { PlaneApiError } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import { bindItem, type BindRequest, convertItems } from '../src/convert.ts';
import { MiroApiError } from '../src/miro/rest.ts';
import { FakePlane } from './fake-plane.ts';
import {
	BOARD,
	cardUrl,
	gateCreateAppCard,
	MIRO_WRITES,
	seedItem,
	sticky,
	synced,
	world,
	linksOf,
	archive,
} from './world.ts';

const bind = (over: Partial<BindRequest> = {}): BindRequest => ({
	boardId: BOARD,
	boardName: 'Доска',
	itemId: '101',
	workItemId: 'w-ex',
	projectId: 'p1',
	author: 'Аня',
	...over,
});
const withItem = (over: Parameters<typeof world>[0] = {}) => {
	const w = world({ keepSource: false, ...over });
	seedItem(w.plane, 'w-ex', { assignees: ['u1'], stateId: 's-started' });
	return w;
};

describe('bindItem', () => {
	test('привязка: карточка задачи на месте стикера, текст — комментарием, ссылка в задаче, стикер удалён', async () => {
		const w = withItem();
		const r = await bindItem(w.rt, w.store, bind(), w.log);
		expect(r).toMatchObject({ itemId: '101', ok: true, key: 'LAB-7' });
		const cardId = (r as { cardId: string }).cardId;
		expect(w.miro.cardsOn(BOARD).find((c) => c.id === cardId)).toEqual({
			id: cardId,
			place: { x: 10, y: 20, parentId: '77' },
			card: {
				title: 'LAB-7 Существующая',
				status: 'connected',
				fields: [
					{ value: 'In Progress', fillColor: '#fff3bf', textColor: '#1a1a1a' },
					{ value: 'Аня' },
				],
			},
		});
		expect(w.plane.server.createdItems).toEqual([]);
		expect(
			w.plane.server.createdComments.map((c) => [
				c.issue,
				{
					comment_html: c.comment_html,
					external_id: c.external_id,
					external_source: c.external_source,
				},
			]),
		).toEqual([
			[
				'w-ex',
				{
					comment_html: '<p>С доски Miro (Аня):</p><p>Первый стикер</p>',
					external_source: 'miro',
					external_id: 'w-ex:uXjVb1=:101',
				},
			],
		]);
		expect(linksOf(w.plane, 'w-ex')).toEqual([
			{ url: cardUrl(BOARD, cardId), title: 'Miro: Доска / Фрейм' },
		]);
		expect(w.miro.item(BOARD, '101')).toBeNull();
		expect(w.miro.connector('c1')?.startItemId).toBe(cardId);
		expect(w.store.getSource('acme', BOARD, '101')).toMatchObject({
			workItemId: 'w-ex',
			projectId: 'p1',
			key: 'LAB-7',
		});
		expect(w.miro.cardsOn(BOARD).map((c) => c.id)).toEqual([cardId]);
		const viewed = await w.call('GET', `/miro/api/card?board=${BOARD}&item=${cardId}`);
		expect(await viewed.json()).toMatchObject({ key: 'LAB-7' });
	});

	test('комментарий: несколько абзацев и экранирование автора и текста', async () => {
		const w = withItem();
		await bindItem(w.rt, w.store, bind({ itemId: '102', author: 'А<б>' }), w.log);
		expect(w.plane.server.createdComments[0]?.comment_html).toBe(
			'<p>С доски Miro (А&lt;б&gt;):</p><p>Второй</p><p>стикер</p>',
		);
	});

	test('bind comment in English', async () => {
		const w = withItem({ locale: 'en' });
		await bindItem(w.rt, w.store, bind({ itemId: '101' }), w.log);
		expect(w.plane.server.createdComments[0]?.comment_html).toBe(
			'<p>From the Miro board (Аня):</p><p>Первый стикер</p>',
		);
		const x = withItem({ locale: 'en' });
		await bindItem(x.rt, x.store, bind({ itemId: '102', author: 'А<б>' }), x.log);
		expect(x.plane.server.createdComments[0]?.comment_html).toBe(
			'<p>From the Miro board (А&lt;б&gt;):</p><p>Второй</p><p>стикер</p>',
		);
	});

	test('повтор привязки — комментарий и ссылка не дублируются', async () => {
		const w = withItem();
		w.miro.failNext('deleteItem', new MiroApiError(503, 'DELETE', '/x'));
		expect((await bindItem(w.rt, w.store, bind(), w.log)).ok).toBe(false);
		expect((await bindItem(w.rt, w.store, bind(), w.log)).ok).toBe(true);
		expect(w.plane.server.createdComments).toHaveLength(1);
		expect(linksOf(w.plane, 'w-ex')).toHaveLength(1);
		expect(w.miro.cardsOn(BOARD)).toHaveLength(1);
		expect(w.miro.item(BOARD, '101')).toBeNull();
	});

	test('комментарий уже есть в Plane с прежним external_id (без задачи) → второй не создаётся', async () => {
		const w = withItem();
		w.plane.server.addComment({
			id: 'c-old',
			issue: 'w-ex',
			comment_html: '<p>x</p>',
			external_source: 'miro',
			external_id: `${BOARD}:101`,
		});
		expect((await bindItem(w.rt, w.store, bind(), w.log)).ok).toBe(true);
		expect(w.plane.server.createdComments).toEqual([]);
	});

	test('база потеряна, стикер привязан к другой задаче → текст есть в обеих, стикер удалён', async () => {
		const before = withItem({ keepSource: true });
		await bindItem(before.rt, before.store, bind(), before.log);
		// the database is new, the Plane is the same
		const after = world({ keepSource: false }, { plane: new FakePlane(before.plane.server) });
		seedItem(after.plane, 'w-two', { sequenceId: 8 });
		expect(
			(await bindItem(after.rt, after.store, bind({ workItemId: 'w-two' }), after.log)).ok,
		).toBe(true);
		expect([...after.plane.server.comments.values()].map((c) => [c.issue, c.comment_html])).toEqual(
			[
				['w-ex', '<p>С доски Miro (Аня):</p><p>Первый стикер</p>'],
				['w-two', '<p>С доски Miro (Аня):</p><p>Первый стикер</p>'],
			],
		);
		expect(after.miro.item(BOARD, '101')).toBeNull();
	});

	test('база потеряна, стикер привязан к той же задаче → второго комментария нет', async () => {
		const before = withItem({ keepSource: true });
		await bindItem(before.rt, before.store, bind(), before.log);
		const after = world({ keepSource: false }, { plane: new FakePlane(before.plane.server) });
		expect((await bindItem(after.rt, after.store, bind(), after.log)).ok).toBe(true);
		expect(after.plane.server.comments.size).toBe(1);
		expect(after.miro.item(BOARD, '101')).toBeNull();
	});

	test('стикер уже стал другой задачей → already_linked, ничего не меняется', async () => {
		const w = withItem({ keepSource: true });
		await convertItems(
			w.rt,
			w.store,
			{ boardId: BOARD, boardName: 'Доска', projectId: 'p1', author: 'Аня', itemIds: ['101'] },
			w.log,
		);
		const source = w.store.getSource('acme', BOARD, '101');
		const planeCalls = w.plane.calls.length;
		const cards = w.miro.cardsOn(BOARD);
		w.miro.calls.length = 0;
		expect(await bindItem(w.rt, w.store, bind(), w.log)).toEqual({
			itemId: '101',
			ok: false,
			error: 'already_linked',
		});
		expect(w.store.getSource('acme', BOARD, '101')).toEqual(source);
		expect(w.miro.cardsOn(BOARD)).toEqual(cards);
		expect(w.plane.server.createdComments).toEqual([]);
		// no Plane read at all: the answer comes from the recorded source
		expect(w.plane.calls).toHaveLength(planeCalls);
		expect(w.miro.calls.filter((c) => MIRO_WRITES.includes(c))).toEqual([]);
	});

	test('повторная привязка к той же задаче — успех без новых карточек', async () => {
		const w = withItem({ keepSource: true });
		const first = await bindItem(w.rt, w.store, bind(), w.log);
		const again = await bindItem(w.rt, w.store, bind(), w.log);
		expect(again).toEqual(first);
		expect(w.miro.cardsOn(BOARD)).toHaveLength(1);
	});

	test('пустой стикер привязывается без комментария', async () => {
		const w = withItem();
		w.board.items.set('109', sticky('109', '<p></p>', 1, 2));
		const r = await bindItem(w.rt, w.store, bind({ itemId: '109' }), w.log);
		expect(r.ok).toBe(true);
		expect(w.plane.server.createdComments).toEqual([]);
		expect(w.plane.calls).not.toContain('findCommentByExternalId');
		expect(w.miro.item(BOARD, '109')).toBeNull();
	});

	test.failing(
		'задачи нет (или она в другом проекте) → not_found, на доске ничего (DX-330)',
		async () => {
			const w = withItem();
			for (const over of [{ workItemId: 'nope' }, { projectId: 'p-arch' }]) {
				expect(await bindItem(w.rt, w.store, bind(over), w.log)).toEqual({
					itemId: '101',
					ok: false,
					error: 'not_found',
				});
			}
			expect(w.store.getSource('acme', BOARD, '101')).toBeNull();
			expect(w.miro.calls.filter((c) => MIRO_WRITES.includes(c))).toEqual([]);
		},
	);

	test('запрос называет скрытый проект → unknown_project, Plane и теги не спрашивают', async () => {
		const w = withItem();
		const refused = { itemId: '101', ok: false, error: 'unknown_project' } as const;
		expect(await bindItem(w.rt, w.store, bind({ projectId: 'p-hidden' }), w.log)).toEqual(refused);
		expect(
			await convertItems(
				w.rt,
				w.store,
				{ ...bind({ projectId: 'p-hidden' }), itemIds: ['101'] },
				w.log,
			),
		).toEqual([refused]);
		expect(w.plane.calls).toEqual([]);
		expect(w.miro.calls).not.toContain('getItemTags');
		expect(w.miro.calls.filter((c) => MIRO_WRITES.includes(c))).toEqual([]);
	});

	test('записанная живая задача выигрывает, какой бы проект ни назвал запрос', async () => {
		const w = withItem({ keepSource: true });
		const first = await bindItem(w.rt, w.store, bind(), w.log);
		expect(first.ok).toBe(true);
		expect(await bindItem(w.rt, w.store, bind({ projectId: 'p-hidden' }), w.log)).toEqual(first);
		expect(
			await convertItems(
				w.rt,
				w.store,
				{ ...bind({ projectId: 'p-hidden' }), itemIds: ['101'] },
				w.log,
			),
		).toEqual([first]);
	});

	test('нет стикера → not_found, фрейм → unsupported_type, Plane не спрашивают', async () => {
		const w = withItem();
		expect(await bindItem(w.rt, w.store, bind({ itemId: '999' }), w.log)).toMatchObject({
			error: 'not_found',
		});
		expect(await bindItem(w.rt, w.store, bind({ itemId: '77' }), w.log)).toMatchObject({
			error: 'unsupported_type',
		});
		expect(w.plane.calls).toEqual([]);
	});

	test('задача в архиве → not_found, на доске ничего', async () => {
		const w = withItem();
		archive(w.plane, 'w-ex');
		for (const over of [{}]) {
			expect(await bindItem(w.rt, w.store, bind(over), w.log)).toEqual({
				itemId: '101',
				ok: false,
				error: 'not_found',
			});
		}
		expect(w.store.getSource('acme', BOARD, '101')).toBeNull();
		expect(w.miro.calls.filter((c) => MIRO_WRITES.includes(c))).toEqual([]);
	});

	test('запрос называет скрытый проект → unknown_project, Plane и теги не спрашивают', async () => {
		const w = withItem();
		const refused = { itemId: '101', ok: false, error: 'unknown_project' } as const;
		expect(await bindItem(w.rt, w.store, bind({ projectId: 'p-hidden' }), w.log)).toEqual(refused);
		expect(
			await convertItems(
				w.rt,
				w.store,
				{ ...bind({ projectId: 'p-hidden' }), itemIds: ['101'] },
				w.log,
			),
		).toEqual([refused]);
		expect(w.plane.calls).toEqual([]);
		expect(w.miro.calls).not.toContain('getItemTags');
		expect(w.miro.calls.filter((c) => MIRO_WRITES.includes(c))).toEqual([]);
	});

	test('записанная живая задача выигрывает, какой бы проект ни назвал запрос', async () => {
		const w = withItem({ keepSource: true });
		const first = await bindItem(w.rt, w.store, bind(), w.log);
		expect(first.ok).toBe(true);
		expect(await bindItem(w.rt, w.store, bind({ projectId: 'p-hidden' }), w.log)).toEqual(first);
		expect(
			await convertItems(
				w.rt,
				w.store,
				{ ...bind({ projectId: 'p-hidden' }), itemIds: ['101'] },
				w.log,
			),
		).toEqual([first]);
	});

	test('нет стикера → not_found, фрейм → unsupported_type, Plane не спрашивают', async () => {
		const w = withItem();
		expect(await bindItem(w.rt, w.store, bind({ itemId: '999' }), w.log)).toMatchObject({
			error: 'not_found',
		});
		expect(await bindItem(w.rt, w.store, bind({ itemId: '77' }), w.log)).toMatchObject({
			error: 'unsupported_type',
		});
		expect(w.plane.calls).toEqual([]);
	});

	test('keepSource: комментарий и ссылка есть, стикер и стрелка на месте, карточка справа', async () => {
		const w = withItem({ keepSource: true });
		const r = await bindItem(w.rt, w.store, bind(), w.log);
		const cardId = (r as { cardId: string }).cardId;
		expect(w.miro.cardsOn(BOARD)[0]?.place).toEqual({ x: 310, y: 20, parentId: '77' });
		expect(w.miro.item(BOARD, '101')).not.toBeNull();
		expect(w.miro.connector('c1')?.startItemId).toBe('101');
		expect(w.plane.server.createdComments).toHaveLength(1);
		expect(linksOf(w.plane, 'w-ex')?.[0]?.url).toBe(cardUrl(BOARD, cardId));
	});

	test.failing('источник есть, задача удалена в Plane → not_found (DX-330)', async () => {
		// keepSource: the sticker stays, so the second bind reads the recorded work item
		const w = withItem({ keepSource: true });
		await bindItem(w.rt, w.store, bind(), w.log);
		w.plane.server.items.delete('w-ex');
		expect(await bindItem(w.rt, w.store, bind(), w.log)).toMatchObject({
			ok: false,
			error: 'not_found',
		});
	});

	test('источник есть, задача в архиве → not_found', async () => {
		// keepSource: the sticker stays, so the second bind reads the recorded work item
		const w = withItem({ keepSource: true });
		await bindItem(w.rt, w.store, bind(), w.log);
		archive(w.plane, 'w-ex');
		expect(await bindItem(w.rt, w.store, bind(), w.log)).toMatchObject({
			ok: false,
			error: 'not_found',
		});
	});

	test('ошибка комментария (Plane) → plane_failed, стикер остаётся, повтор доделывает', async () => {
		const w = withItem();
		w.plane.failNext('createComment', new PlaneApiError(500, 'POST', '/c'));
		expect(await bindItem(w.rt, w.store, bind(), w.log)).toMatchObject({
			ok: false,
			error: 'plane_failed',
		});
		expect(w.miro.item(BOARD, '101')).not.toBeNull();
		expect((await bindItem(w.rt, w.store, bind(), w.log)).ok).toBe(true);
		expect(w.plane.server.createdComments).toHaveLength(1);
		expect(w.miro.item(BOARD, '101')).toBeNull();
	});

	test('записанная задача стикера в скрытом проекте → unknown_project и при привязке к ней же', async () => {
		const w = withItem({ keepSource: true });
		seedItem(w.plane, 'w-hid', { projectId: 'p-hidden', sequenceId: 5 });
		w.store.putSource('acme', BOARD, '101', {
			workItemId: 'w-hid',
			projectId: 'p-hidden',
			key: 'HID-5',
		});
		expect(await bindItem(w.rt, w.store, bind({ workItemId: 'w-hid' }), w.log)).toEqual({
			itemId: '101',
			ok: false,
			error: 'unknown_project',
		});
		// the recorded project is refused before the sticker is called another item's source
		expect(await bindItem(w.rt, w.store, bind(), w.log)).toMatchObject({
			error: 'unknown_project',
		});
		expect(w.plane.calls).toEqual([]);
		expect(w.miro.calls.filter((c) => MIRO_WRITES.includes(c))).toEqual([]);
		expect(w.plane.server.createdComments).toEqual([]);
	});

	test('статус сменился, пока ставилась карточка (синхронизация её ещё не нашла) → карточка показывает новый статус', async () => {
		const w = world({ keepSource: true });
		seedItem(w.plane, 'w-ex', { stateId: 's-backlog' });
		const gate = gateCreateAppCard(w.miro);
		const pending = bindItem(w.rt, w.store, bind(), w.log);
		await gate.entered;
		const live = w.plane.server.items.get('w-ex');
		if (live === undefined) throw new Error('seed');
		live.state = 's-started';
		await synced(w, 'w-ex');
		// the sync came while the card was being made: no card row yet, nothing updated
		expect(w.miro.calls).not.toContain('updateAppCard');
		gate.open();
		expect(await pending).toMatchObject({ ok: true, key: 'LAB-7' });
		const cards = w.miro.cardsOn(BOARD);
		expect(cards).toHaveLength(1);
		expect(cards[0]?.card.fields[0]).toEqual({
			value: 'In Progress',
			fillColor: '#fff3bf',
			textColor: '#1a1a1a',
		});
		// the stored hash is the shown card's, so the next sync of an unchanged item skips it
		const updates = () => w.miro.calls.filter((c) => c === 'updateAppCard').length;
		expect(updates()).toBe(1);
		await synced(w, 'w-ex');
		expect(updates()).toBe(1);
	});

	test('лог привязки: ключ и id, без текста и автора', async () => {
		const w = withItem();
		await bindItem(w.rt, w.store, bind(), w.log);
		expect(w.logs).toEqual([
			{ event: 'convert.item', tenant: 'acme', board: BOARD, item: '101', ok: true, key: 'LAB-7' },
		]);
	});
});
