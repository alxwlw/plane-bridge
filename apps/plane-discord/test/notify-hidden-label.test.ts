import { PlaneApiError } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import {
	agentMention,
	ALICE,
	BOB,
	comment,
	created,
	D_BOB,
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
} from './notify-world.ts';

const LABEL = ID(40);
const channels = [route(TEXT)];
const world = () =>
	setup(channels, {
		...tenantOf(channels),
		hiddenLabels: [{ projectId: PROJECT, labelId: LABEL }],
	});
type World = ReturnType<typeof world>;
const label = (w: World, labels: string[]) => {
	w.plane.items.get(ITEM)!.labels = labels;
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
		expect(w.plane.activities).toEqual([]);
	});
});
