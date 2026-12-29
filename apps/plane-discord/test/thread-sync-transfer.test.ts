// A message in the thread of a work item whose transfer the service did not hear of, or that no project shows.
import { PlaneApiError } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import { DiscordApiError } from '../src/discord/rest.ts';
import { CACHE_TTL_MS } from '../src/runtime.ts';
import { archive, FakePlane } from './fake-plane.ts';
import {
	ITEM,
	MSG,
	PARENT,
	P_ENG,
	P_HIDDEN,
	P_LAB,
	SECRET_TEXT,
	THREAD,
	message,
	setup,
	tenant,
} from './thread-sync-world.ts';

type World = ReturnType<typeof setup>;

describe('перенос задачи без события', () => {
	const skipped = {
		event: 'sync.skipped',
		tenant: 'initech',
		thread: THREAD,
		message: MSG,
		reason: 'hidden',
	};
	const moved = { event: 'thread.moved', tenant: 'initech', item: ITEM, threads: 1 };
	const done = {
		event: 'sync.done',
		tenant: 'initech',
		thread: THREAD,
		message: MSG,
		created: true,
	};
	const recorded = (w: World) =>
		w.links.projectOf(
			{ locate: async () => null },
			{ tenant: 'initech', workItemId: ITEM, channelId: PARENT, threadId: THREAD },
		);
	const postedTo = (w: World) => w.plane.server.createdComments.map((c) => c.project);
	/**
	 * What the former project answers the first read with: 403, and 404 when it had read the item shortly before the
	 * transfer (measured on a live Plane).
	 */
	const ANSWERS = [403, 404] as const;
	/** A transfer the service heard nothing of. */
	const transfer = (w: World, project: string, id = ITEM, answer: 403 | 404 = 403) => {
		w.plane.server.addState({ id: `s-${project}`, project, name: 'Todo', group: 'unstarted' });
		if (answer === 404) w.plane.server.noteRead(id);
		w.plane.server.transfer(id, project);
	};

	test.each([
		['project', 403],
		['project', 404],
		['intake', 403],
		['intake', 404],
	] as const)(
		'задача перенесена → комментарий в новом проекте, он записан за тредом (createIn %s, %i)',
		async (createIn, answer) => {
			const w = setup();
			w.tenant.createIn = createIn;
			transfer(w, P_LAB, ITEM, answer);
			await expect(w.plane.getWorkItem(P_ENG, ITEM)).rejects.toMatchObject({ status: answer });
			await w.sync(message());
			expect(postedTo(w)).toEqual([P_LAB]);
			expect(w.plane.server.commentsOf(ITEM)).toHaveLength(1);
			expect(await recorded(w)).toBe(P_LAB);
			expect(w.logs).toEqual([moved, done]);
		},
	);

	test.each(ANSWERS)(
		'перенесена (%i) → новый проект записан и за сообщением, из которого задача, и за её заявкой',
		async (answer) => {
			const w = setup();
			w.store.putDiscordItem('initech', 'msg-1', P_ENG, ITEM);
			w.store.intakeRequests.file(
				{
					tenant: 'initech',
					workItemId: ITEM,
					projectId: P_ENG,
					channelId: PARENT,
					messageId: 'msg-1',
				},
				1,
			);
			transfer(w, P_LAB, ITEM, answer);
			await w.sync(message());
			expect(await recorded(w)).toBe(P_LAB);
			expect(w.store.getDiscordItem('initech', 'msg-1')?.projectId).toBe(P_LAB);
			expect(w.store.intakeRequests.due('initech', 5).map((r) => r.projectId)).toEqual([P_LAB]);
		},
	);

	test.each(ANSWERS)(
		'перенесена в скрытый проект (%i) → комментария нет нигде, следующее сообщение Plane не спрашивает',
		async (answer) => {
			const w = setup();
			transfer(w, P_HIDDEN, ITEM, answer);
			await w.sync(message({ content: SECRET_TEXT }));
			expect(postedTo(w)).toEqual([]);
			expect(await recorded(w)).toBe(P_HIDDEN);
			expect(w.logs).toEqual([moved, skipped]);
			w.plane.calls.length = 0;
			await w.sync(message({ content: SECRET_TEXT }));
			expect(w.plane.calls).toEqual([]);
			expect(postedTo(w)).toEqual([]);
		},
	);

	test.each(ANSWERS)(
		'перенесена под скрытую метку нового проекта (%i) → комментария нет нигде',
		async (answer) => {
			const w = setup();
			w.tenant.hiddenLabels = [{ projectId: P_LAB, labelId: 'label-1' }];
			transfer(w, P_LAB, ITEM, answer);
			w.plane.server.items.get(ITEM)!.labels = ['label-1'];
			await w.sync(message({ content: SECRET_TEXT }));
			expect(postedTo(w)).toEqual([]);
			expect(w.logs).toEqual([moved, skipped]);
		},
	);

	test('в архиве (404, обход не находит) → комментарий через записанный проект', async () => {
		const w = setup();
		archive(w.plane, ITEM);
		await w.sync(message());
		expect(postedTo(w)).toEqual([P_ENG]);
		expect(await recorded(w)).toBe(P_ENG);
		expect(w.logs).toEqual([done]);
	});

	test.each(ANSWERS)('%i, а обход называет записанный проект → это не перенос', async (answer) => {
		const w = setup();
		w.plane.failNext('getWorkItem', new PlaneApiError(answer, 'GET', '/x/'));
		await w.sync(message());
		expect(postedTo(w)).toEqual([P_ENG]);
		expect(w.logs).toEqual([done]);
	});

	test.each([
		['без скрытых меток', []],
		['со скрытой меткой в проекте', [{ projectId: P_ENG, labelId: 'label-1' }]],
	])('задача на месте, %s → одно чтение задачи, обхода нет', async (_name, hiddenLabels) => {
		const w = setup();
		w.tenant.hiddenLabels = hiddenLabels;
		w.plane.server.items.get(ITEM)!.labels = [];
		await w.sync(message());
		expect(w.plane.calls).toEqual(['getWorkItem', 'findCommentByExternalId', 'createComment']);
	});

	test.each([
		['без скрытых меток', []],
		['со скрытой меткой в проекте', [{ projectId: P_ENG, labelId: 'label-1' }]],
	])(
		'заявка без решения, %s → по id не видна нигде, комментарий в записанном проекте',
		async (_name, hiddenLabels) => {
			const w = setup();
			w.tenant.createIn = 'intake';
			w.tenant.hiddenLabels = hiddenLabels;
			w.plane.server.projects.get(P_ENG)!.intake_view = true;
			w.plane.server.items.delete(ITEM);
			w.plane.server.addState({ id: 't', project: P_ENG, name: 'Triage', group: 'triage' });
			w.plane.server.addRequest({ id: ITEM, project: P_ENG, name: 'Заявка', labels: [] });
			await w.sync(message());
			expect(postedTo(w)).toEqual([P_ENG]);
			expect(w.logs).toEqual([done]);
			// The walk over the three projects; the record of Intake only for the labels, after it.
			expect(w.plane.calls).toEqual([
				'getWorkItem',
				'listProjects',
				'getWorkItem',
				'getWorkItem',
				'getWorkItem',
				...(hiddenLabels.length === 0 ? [] : ['getWorkItem', 'getIntakeItem']),
				'findCommentByExternalId',
				'createComment',
			]);
		},
	);

	test.each([
		['the record of the former project', 403],
		['the record of the former project', 404],
		['a 403', 403],
		['a 403', 404],
	] as const)(
		'перенесена, а Intake прежнего проекта отвечает: %s → комментарий в новом проекте (%i)',
		async (answer, former) => {
			const w = setup();
			w.tenant.createIn = 'intake';
			// From a world of its own: a read in this one would make its former project answer 404.
			const stale = await setup().plane.getWorkItem(P_ENG, ITEM);
			transfer(w, P_LAB, ITEM, former);
			await expect(w.plane.getWorkItem(P_ENG, ITEM)).rejects.toMatchObject({ status: former });
			w.plane.getIntakeItem = async () => {
				if (answer === 'a 403') throw new PlaneApiError(403, 'GET', '/intake-issues/');
				return { status: 'accepted', duplicateOf: null, item: stale };
			};
			await w.sync(message());
			expect(postedTo(w)).toEqual([P_LAB]);
			expect(w.plane.server.commentsOf(ITEM)).toHaveLength(1);
			expect(w.logs).toEqual([moved, done]);
		},
	);

	test('чтение в найденном проекте ответило 404 → ошибка наружу, Intake не спрошен, комментария нет', async () => {
		const w = setup();
		w.tenant.createIn = 'intake';
		transfer(w, P_LAB);
		const ask = w.plane.getWorkItem.bind(w.plane);
		let shown = 0;
		w.plane.getWorkItem = async (projectId, workItemId) => {
			// The search is answered; the read that follows it is refused.
			if (projectId === P_LAB && ++shown === 2) throw new PlaneApiError(404, 'GET', '/x/');
			return ask(projectId, workItemId);
		};
		await expect(w.sync(message())).rejects.toMatchObject({ status: 404 });
		expect(w.plane.calls).not.toContain('getIntakeItem');
		expect(postedTo(w)).toEqual([]);
	});

	test('в архиве под скрытыми метками проекта → метки не прочесть, ошибка 404 наружу, комментария нет', async () => {
		const w = setup();
		w.tenant.hiddenLabels = [{ projectId: P_ENG, labelId: 'label-1' }];
		archive(w.plane, ITEM);
		await expect(w.sync(message({ content: SECRET_TEXT }))).rejects.toMatchObject({ status: 404 });
		expect(postedTo(w)).toEqual([]);
		expect(w.logs).toEqual([]);
	});

	const gone = {
		'задача удалена': (w: World) => void w.plane.server.items.delete(ITEM),
		'бот больше не в проекте': (w: World) => void w.plane.server.forbidden.add(P_ENG),
		'перенесена в проект, где бота нет': (w: World) => {
			transfer(w, P_LAB);
			w.plane.server.forbidden.add(P_LAB);
		},
	};

	test.each(
		(Object.keys(gone) as (keyof typeof gone)[]).flatMap((what) => [
			[what, 'без скрытых меток', []] as const,
			[what, 'со скрытой меткой в проекте', [{ projectId: P_ENG, labelId: 'label-1' }]] as const,
		]),
	)(
		'%s, %s → обход ничего не находит, 403 наружу, комментария нет; следующее сообщение без обхода',
		async (what, _labels, hiddenLabels) => {
			const w = setup();
			w.tenant.hiddenLabels = [...hiddenLabels];
			gone[what](w);
			await expect(w.sync(message({ content: SECRET_TEXT }))).rejects.toMatchObject({
				status: 403,
			});
			expect(w.plane.calls).toContain('listProjects');
			expect(w.plane.calls).not.toContain('createComment');
			w.plane.calls.length = 0;
			await expect(w.sync(message({ content: SECRET_TEXT }))).rejects.toMatchObject({
				status: 403,
			});
			expect(w.plane.calls).toEqual([
				'getWorkItem',
				hiddenLabels.length === 0 ? 'findCommentByExternalId' : 'getWorkItem',
			]);
			expect(postedTo(w)).toEqual([]);
			expect(await recorded(w)).toBe(P_ENG);
			expect(w.logs).toEqual([]);
		},
	);

	test.each([401, 500])(
		'чтение ответило %i → ошибка наружу, комментария и обхода нет',
		async (status) => {
			const w = setup();
			w.plane.failNext('getWorkItem', new PlaneApiError(status, 'GET', '/x/'));
			await expect(w.sync(message())).rejects.toMatchObject({ status });
			expect(postedTo(w)).toEqual([]);
			expect(w.plane.calls).toEqual(['getWorkItem']);
			expect(w.logs).toEqual([]);
		},
	);

	test.each(ANSWERS)('%i не от Plane → ошибка наружу, обхода нет', async (status) => {
		const w = setup();
		const foreign = Object.assign(new Error('not plane'), { status });
		w.plane.failNext('getWorkItem', foreign);
		await expect(w.sync(message())).rejects.toBe(foreign);
		expect(postedTo(w)).toEqual([]);
		expect(w.plane.calls).toEqual(['getWorkItem']);
	});

	test('тред отвязан, пока искали задачу → thread.moved не пишется, комментарий доходит', async () => {
		const w = setup();
		transfer(w, P_LAB);
		const ask = w.plane.getWorkItem.bind(w.plane);
		w.plane.getWorkItem = async (projectId, workItemId) => {
			const link = w.links.incoming(message());
			if (link !== null)
				w.links.dropIfGone(link, new DiscordApiError(400, 'GET', '/channels/:id', 10003));
			return ask(projectId, workItemId);
		};
		await w.sync(message());
		expect(postedTo(w)).toEqual([P_LAB]);
		expect(w.logs).toEqual([done]);
	});

	describe('поиск ничего не нашёл', () => {
		/** Reads of the item since the last count. */
		const reads = (plane: FakePlane) => {
			const count = plane.calls.filter((c) => c === 'getWorkItem').length;
			plane.calls.length = 0;
			return count;
		};
		const WALK = 3;
		const restore = (w: World) => {
			w.plane.server.items.get(ITEM)!.archived_at = null;
		};
		/** An item no project shows, already searched for; its message went through P_ENG. */
		async function searched() {
			const w = setup();
			archive(w.plane, ITEM);
			await w.sync(message({ id: '1' }));
			expect(postedTo(w)).toEqual([P_ENG]);
			expect(reads(w.plane)).toBe(1 + WALK);
			return w;
		}

		test('десять сообщений в треде заявки без решения → один обход проектов', async () => {
			const w = setup();
			w.tenant.createIn = 'intake';
			w.plane.server.projects.get(P_ENG)!.intake_view = true;
			w.plane.server.items.delete(ITEM);
			w.plane.server.addState({ id: 't', project: P_ENG, name: 'Triage', group: 'triage' });
			w.plane.server.addRequest({ id: ITEM, project: P_ENG, name: 'Заявка', labels: [] });
			for (let i = 1; i <= 10; i++) await w.sync(message({ id: `${i}` }));
			expect(postedTo(w)).toEqual(Array.from({ length: 10 }, () => P_ENG));
			expect(reads(w.plane)).toBe(10 + WALK);
		});

		test.each(ANSWERS)(
			'пока срок не вышел, обхода нет (%i); вышел → обход находит новый проект',
			async (answer) => {
				const w = await searched();
				restore(w);
				transfer(w, P_LAB, ITEM, answer);
				w.advance(CACHE_TTL_MS - 1);
				const early = w.sync(message({ id: '2' }));
				// A 403 former project lists no comments, so nothing goes through it; a 404 one still takes the comment.
				if (answer === 403) await expect(early).rejects.toMatchObject({ status: 403 });
				else await early;
				expect(reads(w.plane)).toBe(1);
				w.advance(1);
				await w.sync(message({ id: '3' }));
				expect(postedTo(w)).toEqual(answer === 403 ? [P_ENG, P_LAB] : [P_ENG, P_ENG, P_LAB]);
				expect(await recorded(w)).toBe(P_LAB);
			},
		);

		test('после срока снова ничего → следующий обход опять не раньше, чем через срок', async () => {
			const w = await searched();
			w.advance(CACHE_TTL_MS);
			await w.sync(message({ id: '2' }));
			expect(reads(w.plane)).toBe(1 + WALK);
			w.advance(CACHE_TTL_MS - 1);
			await w.sync(message({ id: '3' }));
			expect(reads(w.plane)).toBe(1);
		});

		test('записанный проект снова показал задачу → пустой поиск забыт', async () => {
			const w = await searched();
			restore(w);
			await w.sync(message({ id: '2' }));
			transfer(w, P_LAB);
			await w.sync(message({ id: '3' }));
			expect(postedTo(w)).toEqual([P_ENG, P_ENG, P_LAB]);
		});

		test('с тех пор записан другой проект → пустой поиск не в счёт', async () => {
			const w = await searched();
			restore(w);
			transfer(w, P_LAB);
			w.store.moveItem('initech', ITEM, P_LAB);
			transfer(w, P_ENG);
			await w.sync(message({ id: '2' }));
			expect(await recorded(w)).toBe(P_ENG);
			expect(w.plane.server.commentsOf(ITEM)).toHaveLength(2);
		});

		test('пустой поиск одной задачи не мешает искать другую', async () => {
			const w = await searched();
			const other = { id: '00000000-0000-4000-8000-000000000102', thread: '222222222222222228' };
			w.plane.server.addItem({ id: other.id, project: P_ENG, name: 'Другая', state: 's' });
			w.links.bind({
				tenant: 'initech',
				workItemId: other.id,
				channelId: PARENT,
				threadId: other.thread,
				projectId: P_ENG,
			});
			transfer(w, P_LAB, other.id);
			await w.sync(message({ id: '2', channelId: other.thread }));
			expect(w.plane.server.commentsOf(other.id)).toHaveLength(1);
		});

		test('пустой поиск одного сервера не мешает искать другому', async () => {
			const w = await searched();
			const plane = new FakePlane(w.plane.server);
			const thread = '222222222222222229';
			w.runtimes.set('umbrella', w.runtimeOf({ ...tenant(), id: 'umbrella' }, plane));
			w.links.bind({
				tenant: 'umbrella',
				workItemId: ITEM,
				channelId: PARENT,
				threadId: thread,
				projectId: P_ENG,
			});
			await w.sync(message({ id: '2', channelId: thread }));
			expect(reads(plane)).toBe(1 + WALK);
		});

		test('обход оборвался на сбое Plane → это не пустой поиск, повтор ищет снова', async () => {
			const w = setup();
			transfer(w, P_LAB);
			const ask = w.plane.getWorkItem.bind(w.plane);
			let failed = false;
			w.plane.getWorkItem = async (projectId, workItemId) => {
				if (projectId === P_LAB && !failed) {
					failed = true;
					throw new PlaneApiError(503, 'GET', '/x/');
				}
				return ask(projectId, workItemId);
			};
			await expect(w.sync(message())).rejects.toMatchObject({ status: 503 });
			await w.sync(message());
			expect(postedTo(w)).toEqual([P_LAB]);
		});
	});
});
