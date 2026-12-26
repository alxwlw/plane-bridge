import { PlaneApiError } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import {
	agentMention,
	ALICE,
	BOB,
	comment,
	created,
	D_BOB,
	FORUM,
	ID,
	ITEM,
	mentionHtml,
	PROJECT,
	route,
	runAll,
	S_DONE,
	S_STARTED,
	sent,
	setup,
	tenantOf,
	TEXT,
	updated,
	bindThread,
} from './notify-world.ts';

const LABEL = ID(40);
const NEUTRAL = 'Пересылка в Discord для этого проекта отключена';
const channels = [route(TEXT)];
const world = () =>
	setup(channels, {
		...tenantOf(channels),
		hiddenLabels: [{ projectId: PROJECT, labelId: LABEL }],
	});
type World = ReturnType<typeof world>;
const label = (w: World, labels: string[]) => {
	w.plane.server.items.get(ITEM)!.labels = labels;
};
const skipEntry = (eventKey: string) => ({
	event: 'notify.skip',
	level: undefined,
	tenant: 'initech',
	reason: 'hidden_label',
	eventKey,
});

describe('hiddenLabels: задача с меткой для сервера не существует', () => {
	test('created со скрытой меткой: ни канала, ни DM, notify.skip hidden_label', async () => {
		const w = world();
		label(w, [ID(41), LABEL]);
		expect(
			await w.notify(created({ assignees: [BOB], descriptionHtml: mentionHtml(ALICE) })),
		).toEqual([]);
		expect(w.discord.calls).toEqual([]);
		expect(w.logs).toEqual([skipEntry('issue.created:x')]);
	});

	test('updated со скрытой меткой: закрытие и новый исполнитель — ничего', async () => {
		const w = world();
		label(w, [LABEL]);
		expect(await w.notify(updated({ stateId: S_STARTED }, { stateId: S_DONE }))).toEqual([]);
		expect(await w.notify(updated({ assignees: [] }, { assignees: [BOB] }))).toEqual([]);
		expect(w.discord.calls).toEqual([]);
		expect(w.logs).toEqual([skipEntry('issue.updated:x'), skipEntry('issue.updated:x')]);
	});

	test('упоминание в комментарии задачи со скрытой меткой: DM нет', async () => {
		const w = world();
		label(w, [LABEL]);
		expect(await w.notify(comment(mentionHtml(BOB)))).toEqual([]);
		expect(w.logs).toEqual([skipEntry('comment.created:c1')]);
	});

	test('метку сняли: следующее событие приходит как обычно', async () => {
		const w = world();
		label(w, [LABEL]);
		expect(await w.notify(updated({ assignees: [] }, { assignees: [BOB] }))).toEqual([]);
		label(w, []);
		await runAll(await w.notify(updated({ assignees: [] }, { assignees: [BOB] })));
		expect(sent(w.discord).map(([channel]) => channel)).toEqual([`dm-${D_BOB}`]);
	});

	test('задача того же проекта без метки приходит', async () => {
		const w = world();
		label(w, [ID(41)]);
		await runAll(await w.notify(created()));
		expect(sent(w.discord).map(([channel]) => channel)).toEqual([TEXT]);
	});

	test('Plane не отдал задачу (500): ни одной доставки, ошибка уходит в очередь', async () => {
		const w = world();
		w.plane.getWorkItem = async () => {
			throw new PlaneApiError(500, 'GET', '/work-items/');
		};
		for (const event of [
			created({ assignees: [BOB] }),
			updated({ assignees: [] }, { assignees: [BOB] }),
			comment(mentionHtml(BOB)),
			agentMention(),
		]) {
			const error = await w.notify(event).then(
				() => null,
				(err: unknown) => err,
			);
			expect((error as PlaneApiError | null)?.status).toBe(500);
		}
		expect(w.discord.calls).toEqual([]);
		expect(w.plane.server.activities).toEqual([]);
	});

	/** The label is put on after the first read: the second answer of Plane carries it. */
	const labelAfterFirstRead = (w: World) => {
		const read = w.plane.getWorkItem.bind(w.plane);
		let reads = 0;
		w.plane.getWorkItem = async (projectId, id) => {
			const item = await read(projectId, id);
			return { ...item, labels: ++reads === 1 ? [] : [LABEL] };
		};
	};

	test('метка появилась между двумя чтениями: упоминание агента — один нейтральный ответ, в Discord ничего', async () => {
		const w = world();
		labelAfterFirstRead(w);
		await runAll(await w.notify(agentMention(null)));
		expect(w.discord.calls).toEqual([]);
		expect(w.plane.server.activities).toEqual([{ run: ID(300), body: NEUTRAL }]);
		expect(w.logs).toEqual([skipEntry('agent_run:r1')]);
	});

	test('метка появилась между двумя чтениями: комментарий — ни DM, ни сообщения в тред', async () => {
		const w = world();
		bindThread(w.links, FORUM, '140000000000000001');
		labelAfterFirstRead(w);
		await runAll(await w.notify(comment(mentionHtml(BOB))));
		expect(w.discord.calls).toEqual([]);
		expect(w.logs).toEqual([skipEntry('comment.created:c1')]);
	});

	const refuseRead = (w: World, error: Error) => {
		w.plane.getWorkItem = async () => {
			throw error;
		};
	};

	test('Plane отказал в чтении метки (404, 403): один нейтральный ответ, в Discord ничего', async () => {
		for (const status of [404, 403]) {
			const w = world();
			refuseRead(w, new PlaneApiError(status, 'GET', '/work-items/'));
			await runAll(await w.notify(agentMention()));
			expect(w.discord.calls).toEqual([]);
			expect(w.plane.server.activities).toEqual([{ run: ID(300), body: NEUTRAL }]);
			expect(w.logs).toEqual([
				{ ...skipEntry('agent_run:r1'), level: 'error', reason: 'label_unread', status },
			]);
		}
	});

	test('чтение метки, которое очередь повторит или не разберёт, — ошибка без ответа', async () => {
		for (const thrown of [
			new PlaneApiError(429, 'GET', '/work-items/'),
			new PlaneApiError(0, 'GET', '/work-items/'),
			new Error('Plane response: no integer field "sequence_id"'),
		]) {
			const w = world();
			refuseRead(w, thrown);
			const error = await w.notify(agentMention()).then(
				() => null,
				(err: unknown) => err,
			);
			expect(error).toBe(thrown);
			expect(w.plane.server.activities).toEqual([]);
		}
	});
});
