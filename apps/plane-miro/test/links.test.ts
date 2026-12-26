import { PlaneApiError } from '@alxwlw/plane-app/http';
import { readDelivery } from '@alxwlw/plane-app/webhook';
import { describe, expect, test } from 'bun:test';

import { convertItems } from '../src/convert.ts';
import { handleCommentLinks, handleLinkCreated } from '../src/links.ts';
import { MiroApiError, MiroNotConnected } from '../src/miro/rest.ts';
import { type PlaneEvent, parsePlaneDelivery } from '../src/plane/webhook.ts';
import { fixture } from './fixtures.ts';
import {
	BOARD,
	cardUrl,
	gateCreateAppCard,
	seedItem,
	synced,
	world,
	linksOf,
	archive,
} from './world.ts';

type Commented = Extract<PlaneEvent, { kind: 'comment.created' }>;
type Linked = Extract<PlaneEvent, { kind: 'link.created' }>;
const BOARD2 = 'uXjVb2=';

const commented = (html: string | null, over: Partial<Commented> = {}): Commented => ({
	kind: 'comment.created',
	tenant: 'acme',
	eventKey: 'c1',
	actorId: 'u1',
	projectId: 'p1',
	workItemId: 'w1',
	commentId: 'cm1',
	commentHtml: html,
	...over,
});
const linked = (url: string, over: Partial<Linked> = {}): Linked => ({
	kind: 'link.created',
	tenant: 'acme',
	eventKey: 'l1',
	actorId: 'u1',
	projectId: 'p1',
	workItemId: 'w1',
	url,
	...over,
});
const href = (board: string, item?: string) =>
	`<p><a href="https://miro.com/app/board/${board}/${item === undefined ? '' : `?moveToWidget=${item}&amp;cot=14`}">x</a></p>`;

/** The key of the work item whose card it is, as the card viewer of the front answers. */
async function keyOfCard(w: ReturnType<typeof world>, cardId: string): Promise<unknown> {
	const query = `board=${encodeURIComponent(BOARD)}&item=${cardId}`;
	const res = await w.call('GET', `/miro/api/card?${query}`);
	return ((await res.json()) as { key?: unknown }).key;
}
const updates = (w: ReturnType<typeof world>) =>
	w.miro.calls.filter((c) => c === 'updateAppCard').length;

function setup() {
	const w = world();
	w.miro.addBoard(BOARD2, 'Вторая');
	seedItem(w.plane, 'w1', { name: 'Задача', stateId: 's-started' });
	return w;
}
const parsed = (name: string): PlaneEvent => {
	const fx = fixture(name);
	return parsePlaneDelivery(readDelivery('acme', new Headers(fx.headers), fx.raw)) as PlaneEvent;
};

describe('handleCommentLinks', () => {
	test('ссылка на элемент → карточка справа от него, ссылка «Miro: Доска / Фрейм» в задаче', async () => {
		const w = setup();
		await handleCommentLinks(w.rt, w.store, commented(href(BOARD, '101')), w.log);
		const cards = w.miro.cardsOn(BOARD);
		expect(cards).toHaveLength(1);
		expect(cards[0]?.place).toEqual({ x: 10 + 100 + 40 + 160, y: 20, parentId: '77' });
		expect(cards[0]?.card.title).toBe('LAB-7 Задача');
		const cardId = cards[0]?.id as string;
		expect(linksOf(w.plane, 'w1')).toEqual([
			{ url: cardUrl(BOARD, cardId), title: 'Miro: Доска / Фрейм' },
		]);
		expect(await keyOfCard(w, cardId)).toBe('LAB-7');
		expect(w.logs).toContainEqual({
			event: 'link.card_placed',
			tenant: 'acme',
			boardId: BOARD,
			cardId,
		});
		// the card is on record as showing the item: the sync of an unchanged item skips it
		await synced(w, 'w1');
		expect(updates(w)).toBe(0);
	});

	test('ссылка на фрейм → название фрейма берётся у самого фрейма', async () => {
		const w = setup();
		await handleCommentLinks(w.rt, w.store, commented(href(BOARD, '77')), w.log);
		expect(linksOf(w.plane, 'w1')?.[0]?.title).toBe('Miro: Доска / Фрейм');
		expect(w.miro.cardsOn(BOARD)[0]?.place.parentId).toBeNull();
	});

	test('ссылка на доску без элемента → карточка в центре доски', async () => {
		const w = setup();
		await handleCommentLinks(w.rt, w.store, commented(href(BOARD2)), w.log);
		expect(w.miro.cardsOn(BOARD2)[0]?.place).toEqual({ x: 0, y: 0, parentId: null });
		expect(linksOf(w.plane, 'w1')?.[0]?.title).toBe('Miro: Вторая');
	});

	test('элемент не найден → центр доски', async () => {
		const w = setup();
		await handleCommentLinks(w.rt, w.store, commented(href(BOARD, '999')), w.log);
		expect(w.miro.cardsOn(BOARD)[0]?.place).toEqual({ x: 0, y: 0, parentId: null });
		expect(linksOf(w.plane, 'w1')?.[0]?.title).toBe('Miro: Доска');
	});

	test('две ссылки на разные доски → две карточки, на одну доску дважды → одна', async () => {
		const w = setup();
		await handleCommentLinks(
			w.rt,
			w.store,
			commented(href(BOARD) + href(BOARD2) + href(BOARD)),
			w.log,
		);
		expect(w.miro.cardsOn(BOARD)).toHaveLength(1);
		expect(w.miro.cardsOn(BOARD2)).toHaveLength(1);
	});

	test('у задачи уже есть карточка на этой доске → новая не ставится, ссылка уже есть', async () => {
		const w = setup();
		await handleCommentLinks(w.rt, w.store, commented(href(BOARD, '101')), w.log);
		const before = w.miro.calls.filter((c) => c === 'createAppCard').length;
		await handleCommentLinks(w.rt, w.store, commented(href(BOARD, '102')), w.log);
		expect(before).toBe(1);
		expect(w.miro.calls.filter((c) => c === 'createAppCard')).toHaveLength(1);
		expect(w.miro.cardsOn(BOARD)).toHaveLength(1);
		expect(linksOf(w.plane, 'w1')).toHaveLength(1);
	});

	test('на доске, где карточку задачи поставил convert, обновляется она, вторая не ставится', async () => {
		const w = setup();
		const request = { boardId: BOARD, boardName: 'Доска', projectId: 'p1', author: 'Аня' };
		await convertItems(w.rt, w.store, { ...request, itemIds: ['101'] }, w.log);
		w.plane.server.items.get('fake-w-1')!.state = 's-started';
		await handleCommentLinks(
			w.rt,
			w.store,
			commented(href(BOARD), { workItemId: 'fake-w-1' }),
			w.log,
		);
		expect(w.miro.calls.filter((c) => c === 'createAppCard')).toHaveLength(1);
		expect(w.miro.cardsOn(BOARD).map((c) => c.card.fields[0]?.value)).toEqual(['In Progress']);
	});

	test('повтор после сбоя createLink → вторая карточка не ставится, ссылка создаётся', async () => {
		const w = setup();
		w.plane.failNext('createLink', new PlaneApiError(503, 'POST', '/links/'));
		const ev = commented(href(BOARD, '101'));
		await expect(handleCommentLinks(w.rt, w.store, ev, w.log)).rejects.toThrow();
		expect(w.miro.cardsOn(BOARD)).toHaveLength(1);
		expect(linksOf(w.plane, 'w1')).toEqual([]);
		await handleCommentLinks(w.rt, w.store, ev, w.log);
		expect(w.miro.cardsOn(BOARD)).toHaveLength(1);
		const cardId = w.miro.cardsOn(BOARD)[0]?.id as string;
		expect(linksOf(w.plane, 'w1')).toEqual([
			{ url: cardUrl(BOARD, cardId), title: 'Miro: Доска / Фрейм' },
		]);
	});

	test('комментарий бота приложения → ничего', async () => {
		const w = setup();
		await handleCommentLinks(
			w.rt,
			w.store,
			commented(href(BOARD, '101'), { actorId: w.plane.server.botId }),
			w.log,
		);
		expect(w.miro.calls).toEqual([]);
		expect(w.plane.server.createdComments).toEqual([]);
		expect(w.plane.server.links.size).toBe(0);
	});

	test('скрытый проект → ничего', async () => {
		const w = setup();
		await handleCommentLinks(
			w.rt,
			w.store,
			commented(href(BOARD, '101'), { projectId: 'p-hidden' }),
			w.log,
		);
		expect(w.miro.calls).toEqual([]);
		expect(w.plane.calls).not.toContain('getWorkItem');
	});

	test('без ссылок или с пустым телом → ничего', async () => {
		const w = setup();
		await handleCommentLinks(w.rt, w.store, commented('<p>просто текст</p>'), w.log);
		await handleCommentLinks(w.rt, w.store, commented(null), w.log);
		expect(w.miro.calls).toEqual([]);
		expect(w.plane.calls).not.toContain('getWorkItem');
	});

	test.failing('задача не найдена → ничего (DX-330)', async () => {
		const w = setup();
		await handleCommentLinks(
			w.rt,
			w.store,
			commented(href(BOARD, '101'), { workItemId: 'nope' }),
			w.log,
		);
		expect(w.miro.calls).toEqual([]);
	});

	test('задача в архиве → ничего', async () => {
		const w = setup();
		archive(w.plane, 'w1');
		await handleCommentLinks(w.rt, w.store, commented(href(BOARD, '101')), w.log);
		expect(w.miro.calls).toEqual([]);
	});

	test('доска не видна служебному аккаунту → лог link.board_no_access, без исключения', async () => {
		const w = setup();
		w.miro.noAccess.add(BOARD);
		await handleCommentLinks(w.rt, w.store, commented(href(BOARD, '101')), w.log);
		expect(w.logs).toContainEqual({
			event: 'link.board_no_access',
			level: 'warn',
			tenant: 'acme',
			boardId: BOARD,
		});
		expect(w.miro.calls).not.toContain('createAppCard');
		expect(w.plane.server.links.size).toBe(0);
	});

	test('доска другой команды Miro → лог link.board_other_team, ни карточки, ни ссылки в задаче', async () => {
		const w = setup();
		w.miro.addBoard('uXjVforeign=', 'Чужая', '3458764500000000777');
		await handleCommentLinks(w.rt, w.store, commented(href('uXjVforeign=', '1')), w.log);
		expect(w.logs).toEqual([
			{ event: 'link.board_other_team', level: 'warn', tenant: 'acme', boardId: 'uXjVforeign=' },
		]);
		expect(w.miro.calls).toEqual(['getBoard']);
		expect(w.miro.cardsOn('uXjVforeign=')).toEqual([]);
		expect(w.plane.server.links.size).toBe(0);
	});

	test('в ответе о доске нет команды → то же, что чужая команда', async () => {
		const w = setup();
		w.miro.addBoard('uXjVnoteam=', 'Без команды', null);
		await handleLinkCreated(
			w.rt,
			w.store,
			linked('https://miro.com/app/board/uXjVnoteam=/'),
			w.log,
		);
		expect(w.logs).toEqual([
			{ event: 'link.board_other_team', level: 'warn', tenant: 'acme', boardId: 'uXjVnoteam=' },
		]);
		expect(w.miro.calls).toEqual(['getBoard']);
		expect(w.plane.server.links.size).toBe(0);
	});

	test('Miro не подключён → лог miro.not_connected, без исключения', async () => {
		const w = setup();
		w.miro.failNext('getBoard', new MiroNotConnected());
		await handleCommentLinks(w.rt, w.store, commented(href(BOARD, '101')), w.log);
		expect(w.logs).toContainEqual({ event: 'miro.not_connected', level: 'error', tenant: 'acme' });
	});

	test('Miro не подключён, ссылок три → одна строка miro.not_connected', async () => {
		const w = setup();
		w.miro.addBoard('uXjVb3=', 'Третья');
		for (let i = 0; i < 3; i++) w.miro.failNext('getBoard', new MiroNotConnected());
		const html = href(BOARD) + href(BOARD2) + href('uXjVb3=');
		await handleCommentLinks(w.rt, w.store, commented(html), w.log);
		expect(w.logs).toEqual([{ event: 'miro.not_connected', level: 'error', tenant: 'acme' }]);
		expect(w.miro.calls).toEqual(['getBoard']);
	});

	test('ответ Miro без id карточки → link.card_failed, вторая доска получает карточку', async () => {
		const w = setup();
		const path = '/v2/boards/{board}/app_cards';
		w.miro.failNext('createAppCard', new MiroApiError(201, 'POST', path, 'response has no id'));
		await handleCommentLinks(w.rt, w.store, commented(href(BOARD) + href(BOARD2)), w.log);
		expect(w.logs).toContainEqual({
			event: 'link.card_failed',
			level: 'error',
			tenant: 'acme',
			boardId: BOARD,
			status: 201,
		});
		expect(w.miro.cardsOn(BOARD2)).toHaveLength(1);
	});

	test.failing(
		'задача пропала, пока ставилась карточка → строки link.card_placed нет, исключения нет (DX-330)',
		async () => {
			const w = setup();
			// after the link: Plane refuses the link of a deleted item too, and this is about the read
			const link = w.plane.createLink.bind(w.plane);
			w.plane.createLink = async (projectId, workItemId, body) => {
				const made = await link(projectId, workItemId, body);
				w.plane.server.items.delete('w1');
				return made;
			};
			await handleCommentLinks(w.rt, w.store, commented(href(BOARD)), w.log);
			expect(w.logs).toEqual([]);
		},
	);

	test('задача ушла в архив, пока ставилась карточка → строки link.card_placed нет, исключения нет', async () => {
		const w = setup();
		const gate = gateCreateAppCard(w.miro);
		const pending = handleCommentLinks(w.rt, w.store, commented(href(BOARD)), w.log);
		await gate.entered;
		archive(w.plane, 'w1');
		gate.open();
		await pending;
		expect(w.logs).toEqual([]);
	});

	test('повторяемая ошибка Miro на первой ссылке: вторая доска получает карточку, ошибка уходит наружу', async () => {
		const w = setup();
		w.miro.failNext('createAppCard', new MiroApiError(503, 'POST', '/v2/boards/{board}/app_cards'));
		await expect(
			handleCommentLinks(w.rt, w.store, commented(href(BOARD) + href(BOARD2)), w.log),
		).rejects.toBeInstanceOf(MiroApiError);
		expect(w.miro.cardsOn(BOARD)).toEqual([]);
		expect(w.miro.cardsOn(BOARD2)).toHaveLength(1);
		// nothing is on record for the first board: a change of the item updates the second card only
		w.plane.server.items.get('w1')!.state = 's-backlog';
		await synced(w, 'w1');
		expect(updates(w)).toBe(1);
		expect(w.logs.filter((l) => l.event === 'card.gone')).toEqual([]);
	});

	test('неповторяемая ошибка Miro на первой ссылке → лог link.card_failed, вторая доска получает карточку', async () => {
		const w = setup();
		w.miro.failNext('createAppCard', new MiroApiError(403, 'POST', '/v2/boards/{board}/app_cards'));
		await handleCommentLinks(w.rt, w.store, commented(href(BOARD) + href(BOARD2)), w.log);
		expect(w.logs).toContainEqual({
			event: 'link.card_failed',
			level: 'error',
			tenant: 'acme',
			boardId: BOARD,
			status: 403,
		});
		expect(w.miro.cardsOn(BOARD)).toHaveLength(0);
		expect(w.miro.cardsOn(BOARD2)).toHaveLength(1);
	});

	test('чужая ошибка (не Miro, не повторяемая) уходит сразу', async () => {
		const w = setup();
		w.miro.failNext('createAppCard', new RangeError('boom'));
		await expect(
			handleCommentLinks(w.rt, w.store, commented(href(BOARD) + href(BOARD2)), w.log),
		).rejects.toBeInstanceOf(RangeError);
		expect(w.miro.cardsOn(BOARD2)).toHaveLength(0);
	});

	test('фикстура пробы plane-comment-miro-link.json → карточка на доске из ссылки', async () => {
		const w = setup();
		w.miro.addBoard('uXjVexample1=', 'Проба');
		const event = parsed('plane-comment-miro-link') as Commented;
		expect(event.kind).toBe('comment.created');
		await handleCommentLinks(w.rt, w.store, { ...event, projectId: 'p1', workItemId: 'w1' }, w.log);
		expect(w.miro.cardsOn('uXjVexample1=')).toHaveLength(1);
		// the item 3458764500000000001 is not on the fake board → centre
		expect(w.miro.cardsOn('uXjVexample1=')[0]?.place).toEqual({ x: 0, y: 0, parentId: null });
		expect(linksOf(w.plane, 'w1')?.[0]?.title).toBe('Miro: Проба');
	});

	test('фикстура с дублем ссылки (plane-comment-miro-link-dup.json) → одна карточка', async () => {
		const w = setup();
		w.miro.addBoard('uXjVexample1=', 'Проба');
		const event = parsed('plane-comment-miro-link-dup') as Commented;
		await handleCommentLinks(w.rt, w.store, { ...event, projectId: 'p1', workItemId: 'w1' }, w.log);
		expect(w.miro.cardsOn('uXjVexample1=')).toHaveLength(1);
	});
});

describe('handleLinkCreated', () => {
	test('ссылка из поля «Ссылки» (plane-issue-link-created.json) → карточка; та же ссылка от бота → ничего', async () => {
		const w = setup();
		w.miro.addBoard('uXjVexample1=', 'Проба');
		const event = parsed('plane-issue-link-created') as Linked;
		expect(event.kind).toBe('link.created');
		const mine = { ...event, projectId: 'p1', workItemId: 'w1' };
		await handleLinkCreated(w.rt, w.store, { ...mine, actorId: w.plane.server.botId }, w.log);
		expect(w.miro.calls).toEqual([]);
		await handleLinkCreated(w.rt, w.store, mine, w.log);
		expect(w.miro.cardsOn('uXjVexample1=')).toHaveLength(1);
		const bot = parsed('plane-issue-link-created-bot') as Linked;
		expect(bot.url).toContain('moveToWidget=3458764500000000001');
	});

	test('ссылка не на Miro → ничего', async () => {
		const w = setup();
		await handleLinkCreated(w.rt, w.store, linked('https://example.com/a'), w.log);
		expect(w.miro.calls).toEqual([]);
	});

	test('ссылка на элемент доски → карточка рядом', async () => {
		const w = setup();
		await handleLinkCreated(
			w.rt,
			w.store,
			linked(`https://miro.com/app/board/${BOARD}/?moveToWidget=102`),
			w.log,
		);
		expect(w.miro.cardsOn(BOARD)[0]?.place).toEqual({
			x: 300 + 100 + 40 + 160,
			y: 20,
			parentId: '77',
		});
	});
});
