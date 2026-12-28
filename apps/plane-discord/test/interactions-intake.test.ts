// The message command of a tenant that files into Intake.
import { PlaneAuthError } from '@alxwlw/plane-app';
import { PlaneApiError } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import { DiscordApiError } from '../src/discord/rest.ts';
import { messages } from '../src/i18n.ts';
import {
	FORUM,
	GUILD,
	MAPPED,
	MSG,
	msg,
	open,
	P_ENG,
	P_LAB,
	PLANE_URL,
	setup,
	submitCreate,
	THREAD,
	UNMAPPED,
	type World,
} from './interactions-world.ts';

const TITLE = 'Починить вход';
const URL_1 = `${PLANE_URL}/example-ws/browse/LAB-1/`;
const REPLY = `→ [\`LAB-1\` «${TITLE}»](<${URL_1}>) · в Intake: решение придёт сюда`;
const EXISTS = `Уже есть: [\`LAB-1\`](<${URL_1}>) «${TITLE}»`;

/** The command on a message of `channel`, then its form sent. */
async function file(
	w: World,
	channel: Record<string, unknown> = { id: MAPPED, type: 0 },
	selects?: Record<string, string[]>,
) {
	const message = msg({
		attachments: [{ url: 'https://cdn.example.com/a.png', filename: 'a.png' }],
	});
	const { customId } = await open(w, { channel, message });
	await submitCreate(w, customId, { title: TITLE, description: 'Подробности' }, selects);
	await w.settle();
}

const answers = (w: World) =>
	w.discord.callsOf('editOriginal').map(([, body]) => (body as { content: string }).content);
const replies = (w: World) =>
	w.discord.callsOf('sendMessage').map(([channel, body]) => [channel, body]);
const filed = (w: World) => w.store.intakeRequests.due('initech', 10);
/** The work items behind the requests Plane holds, in the order they were filed. */
const requested = (w: World) => [...w.plane.server.intakes.keys()];

/** Holds the first filing of a request until the returned call; it then fails with `error`, when one is given. */
function holdFiling(w: World, error?: Error): () => void {
	const gate = Promise.withResolvers<void>();
	const real = w.plane.createIntakeItem.bind(w.plane);
	let held = false;
	w.plane.createIntakeItem = async (project, item) => {
		if (!held) {
			held = true;
			await gate.promise;
			if (error !== undefined) throw error;
		}
		return real(project, item);
	};
	return () => gate.resolve();
}

/** Lets the deferred work run until `done`; the timeout of the test runner is the only limit. */
async function until(done: () => boolean): Promise<void> {
	while (!done()) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Two forms of one message, both sent while the first filing is still running. */
async function sendTwice(w: World, error?: Error): Promise<void> {
	const release = holdFiling(w, error);
	const first = await open(w);
	const second = await open(w);
	await submitCreate(w, first.customId, { title: TITLE });
	await submitCreate(w, second.customId, { title: TITLE });
	release();
	await w.settle();
}

describe('a channel that files into Intake', () => {
	test('the message becomes a request, answered in its channel, threaded and put on record', async () => {
		const w = await setup({ intake: true });
		await file(w);

		const [id] = requested(w);
		expect(requested(w)).toHaveLength(1);
		expect(w.plane.server.createdItems).toEqual([]);
		expect(w.plane.server.intakes.get(id!)?.project).toBe(P_LAB);
		const item = w.plane.server.items.get(id!)!;
		expect(item.name).toBe(TITLE);
		expect(item.external_id ?? null).toBeNull();
		expect(item.description_html).toContain(
			`https://discord.com/channels/${GUILD}/${MAPPED}/${MSG}`,
		);
		expect(item.description_html).toContain('Подробности');
		expect(item.description_html).toContain('Мира');
		expect(item.description_html).toContain('<a href="https://cdn.example.com/a.png">a.png</a>');

		expect(replies(w)).toEqual([[MAPPED, { content: REPLY, replyTo: MSG }]]);
		expect(w.discord.callsOf('startThreadFromMessage')).toEqual([[MAPPED, 'd1', `LAB-1 ${TITLE}`]]);
		expect(w.links.ofItem('initech', id!)).toEqual([
			{ tenant: 'initech', workItemId: id!, channelId: MAPPED, threadId: 'd2' },
		]);
		expect(filed(w)).toEqual([
			{ tenant: 'initech', workItemId: id!, projectId: P_LAB, channelId: MAPPED, messageId: MSG },
		]);
		expect(w.store.getDiscordItem('initech', MSG)).toEqual({ projectId: P_LAB, workItemId: id! });
	});

	test('the description of a request is that of a work item', async () => {
		const asked = await setup({ intake: true });
		await file(asked);
		const made = await setup();
		await file(made);
		const described = asked.plane.server.items.get(requested(asked)[0]!)!.description_html;
		expect(described).toBe(made.plane.server.createdItems[0]!.description_html);
	});

	test('a channel on `project` of a tenant on Intake creates the work item as before', async () => {
		const w = await setup({ intake: true });
		await file(w, { id: FORUM, type: 0 });
		expect(w.plane.server.createdItems.map((i) => i.project)).toEqual([P_ENG]);
		expect(requested(w)).toEqual([]);
		expect(filed(w)).toEqual([]);
		expect(replies(w)).toEqual([
			[
				FORUM,
				{
					content: `→ [\`ENG-1\` «${TITLE}»](<${PLANE_URL}/example-ws/browse/ENG-1/>)`,
					replyTo: MSG,
				},
			],
		]);
	});

	test('a channel without a project files into the chosen one, by the setting of the tenant', async () => {
		const w = await setup({ intake: true });
		await file(w, { id: UNMAPPED, type: 0 }, { project: [P_ENG] });
		expect(w.plane.server.createdItems).toEqual([]);
		const [id] = requested(w);
		expect(filed(w)).toEqual([
			{ tenant: 'initech', workItemId: id!, projectId: P_ENG, channelId: UNMAPPED, messageId: MSG },
		]);
	});

	test('the same message again files nothing, before a decision and after a refusal', async () => {
		const w = await setup({ intake: true });
		await file(w);
		await file(w);
		expect(answers(w)).toEqual([EXISTS]);
		w.plane.server.decide(requested(w)[0]!, -1);
		await file(w);
		expect(answers(w)).toEqual([EXISTS, EXISTS]);
		expect(requested(w)).toHaveLength(1);
		expect(filed(w)).toHaveLength(1);
		expect(replies(w)).toHaveLength(1);
	});

	/** A deleted work item or request: Plane refuses its id with 403. */
	const remove = (w: World, id: string) => {
		w.plane.server.items.delete(id);
		w.plane.server.intakes.delete(id);
	};

	test('a deleted request is filed again', async () => {
		const w = await setup({ intake: true });
		await file(w);
		const [gone] = requested(w);
		remove(w, gone!);
		await file(w);

		const [id] = requested(w);
		expect(requested(w)).toHaveLength(1);
		expect(id).not.toBe(gone);
		expect(replies(w)).toHaveLength(2);
		expect(replies(w)[1]).toEqual([
			MAPPED,
			{ content: REPLY.replaceAll('LAB-1', 'LAB-2'), replyTo: MSG },
		]);
		expect(filed(w).map((r) => r.workItemId)).toContain(id!);
		expect(w.store.getDiscordItem('initech', MSG)).toEqual({ projectId: P_LAB, workItemId: id! });
		expect(answers(w)).toEqual([]);
	});

	test('a 403 for a request of another project files nothing', async () => {
		const w = await setup({ intake: true });
		const channel = { id: UNMAPPED, type: 0 };
		await file(w, channel, { project: [P_LAB] });
		w.plane.server.forbidden.add(P_LAB);
		await file(w, channel, { project: [P_ENG] });
		expect(answers(w)).toEqual(['Не получилось: Plane ответил 403.']);
		expect(requested(w)).toHaveLength(1);
		expect(filed(w)).toHaveLength(1);
		expect(replies(w)).toHaveLength(1);
	});

	test('a project the bot has lost refuses the lookup too, and nothing is filed', async () => {
		const w = await setup({ intake: true });
		await file(w);
		const before = w.store.getDiscordItem('initech', MSG);
		w.plane.server.forbidden.add(P_LAB);
		w.planeCalls.length = 0;
		await file(w);
		expect(answers(w)).toEqual(['Не получилось: Plane ответил 403.']);
		expect(w.planeCalls).toContain('findWorkItemByExternalId');
		expect(w.planeCalls).not.toContain('createIntakeItem');
		expect(requested(w)).toHaveLength(1);
		expect(w.store.getDiscordItem('initech', MSG)).toEqual(before);
	});

	test('a read that Plane fails otherwise does not file the message again', async () => {
		const w = await setup({ intake: true });
		await file(w);
		w.plane.failNext('getWorkItem');
		await file(w);
		expect(answers(w)).toEqual(['Не получилось: Plane ответил 500.']);
		expect(requested(w)).toHaveLength(1);
		expect(replies(w)).toHaveLength(1);
	});

	test('a channel on `project` answers a deleted item as before', async () => {
		const w = await setup({ intake: true });
		const channel = { id: FORUM, type: 0 };
		await file(w, channel);
		const [made] = w.plane.server.createdItems;
		remove(w, made!.id);
		await file(w, channel);
		expect(answers(w)).toEqual(['Не получилось: Plane ответил 403.']);
		expect(w.plane.server.createdItems).toHaveLength(1);
		expect(replies(w)).toHaveLength(1);
	});

	test('two forms of one message sent together file one request', async () => {
		const w = await setup({ intake: true });
		await sendTwice(w);
		expect(requested(w)).toHaveLength(1);
		expect(filed(w)).toHaveLength(1);
		expect(answers(w)).toEqual([EXISTS]);
	});

	test('a form that failed does not hold back the next one of the message', async () => {
		const w = await setup({ intake: true });
		await sendTwice(w, new PlaneApiError(500, 'POST', '/intake-issues/'));
		expect(requested(w)).toHaveLength(1);
		expect(answers(w)).toEqual(['Не получилось: Plane ответил 500.']);
		expect(replies(w)).toHaveLength(1);
	});

	test('a third form waits for the second, which is still filing when the first has failed', async () => {
		const w = await setup({ intake: true });
		const releaseSecond = holdFiling(w);
		const releaseFirst = holdFiling(w, new PlaneApiError(500, 'POST', '/intake-issues/'));
		const forms = [await open(w), await open(w), await open(w)];
		await submitCreate(w, forms[0]!.customId, { title: TITLE });
		await submitCreate(w, forms[1]!.customId, { title: TITLE });
		releaseFirst();
		// The first form's answer is the sign that its turn is over.
		await until(() => answers(w).length === 1);
		await submitCreate(w, forms[2]!.customId, { title: TITLE });
		releaseSecond();
		await w.settle();
		expect(requested(w)).toHaveLength(1);
		expect(answers(w)).toEqual(['Не получилось: Plane ответил 500.', EXISTS]);
	});

	test('a comment on the message does not wait for its filing', async () => {
		const w = await setup({ intake: true });
		w.plane.server.addItem({ id: 'w50', project: P_LAB, sequence_id: 50, name: 'Old' });
		const release = holdFiling(w);
		const create = await open(w);
		await submitCreate(w, create.customId, { title: TITLE });
		const append = await open(w, { name: messages('ru').appendCommand });
		await submitCreate(w, append.customId, { key: 'LAB-50', text: 'x' });
		await until(() => answers(w).length === 1);
		expect(answers(w)).toEqual([
			`→ комментарий в [\`LAB-50\`](<${PLANE_URL}/example-ws/browse/LAB-50/>)`,
		]);
		release();
		await w.settle();
		expect(requested(w)).toHaveLength(1);
	});

	test('two forms of a channel on `project` do not wait for each other', async () => {
		const w = await setup({ intake: true });
		const gate = Promise.withResolvers<void>();
		const real = w.plane.createWorkItem.bind(w.plane);
		let held = false;
		w.plane.createWorkItem = async (project, item) => {
			if (!held) {
				held = true;
				await gate.promise;
			}
			return real(project, item);
		};
		const channel = { id: FORUM, type: 0 };
		const first = await open(w, { channel });
		const second = await open(w, { channel });
		await submitCreate(w, first.customId, { title: TITLE });
		await submitCreate(w, second.customId, { title: TITLE });
		await until(() => replies(w).length === 1);
		expect(replies(w)).toHaveLength(1);
		gate.resolve();
		await w.settle();
		expect(w.plane.server.createdItems).toHaveLength(1);
	});

	test('a token request refused with 400 is not told as a refused request', async () => {
		const w = await setup({ intake: true });
		w.plane.failNext('createIntakeItem', new PlaneAuthError(400));
		await file(w);
		expect(answers(w)).toEqual(['Не получилось: внутренняя ошибка.']);
		expect(filed(w)).toEqual([]);
	});

	test('a message that already has a work item of the project files no request', async () => {
		const w = await setup({ intake: true });
		w.plane.server.addItem({
			id: 'w-old',
			project: P_LAB,
			sequence_id: 1,
			name: TITLE,
			external_id: MSG,
			external_source: 'discord',
		});
		await file(w);
		expect(answers(w)).toEqual([EXISTS]);
		expect(requested(w)).toEqual([]);
		expect(filed(w)).toEqual([]);
	});

	test('called in a thread: no new thread, and the record names the thread', async () => {
		const w = await setup({ intake: true });
		await file(w, { id: THREAD, type: 11, parent_id: MAPPED });
		expect(w.discord.callsOf('startThreadFromMessage')).toEqual([]);
		expect(filed(w).map((r) => [r.channelId, r.messageId])).toEqual([[THREAD, MSG]]);
	});

	test('a request Plane refuses with 400 is told as that, and nothing is recorded', async () => {
		const w = await setup({ intake: true });
		w.plane.server.projects.get(P_LAB)!.intake_view = false;
		await file(w);
		expect(answers(w)).toEqual([
			'Не получилось: Plane не принял запрос, проверь, включён ли Intake в проекте.',
		]);
		expect(w.logs.find((l) => l.event === 'ix.failed')).toMatchObject({
			error: 'PlaneApiError',
			status: 400,
		});
		expect(replies(w)).toEqual([]);
		expect(w.store.getDiscordItem('initech', MSG)).toBeNull();
		expect(filed(w)).toEqual([]);
	});

	test('another refusal keeps the text of its status', async () => {
		const w = await setup({ intake: true });
		w.plane.failNext('createIntakeItem', new PlaneApiError(403, 'POST', '/intake-issues/'));
		await file(w);
		expect(answers(w)).toEqual(['Не получилось: Plane ответил 403.']);
		expect(filed(w)).toEqual([]);
	});

	test('a read that fails after filing leaves the request on record', async () => {
		const w = await setup({ intake: true });
		w.plane.failNext('getIntakeItem');
		await file(w);
		expect(answers(w)).toEqual(['Не получилось: Plane ответил 500.']);
		expect(filed(w).map((r) => r.workItemId)).toEqual(requested(w));
		expect(w.store.getDiscordItem('initech', MSG)?.workItemId).toBe(requested(w)[0]!);
	});

	test('a reply Discord refuses is told as before, and the request stays on record', async () => {
		const w = await setup({ intake: true });
		w.discord.failures.set('sendMessage', new DiscordApiError(403, 'POST', '/messages', 50_001));
		await file(w);
		expect(answers(w)).toEqual([
			`Задача создана: [\`LAB-1\`](<${URL_1}>) «${TITLE}» — нет прав писать в канал.`,
		]);
		expect(filed(w)).toHaveLength(1);
	});

	test('an English tenant reads both texts in English', async () => {
		const w = await setup({ intake: true, locale: 'en' });
		await file(w);
		expect(replies(w)).toEqual([
			[
				MAPPED,
				{
					content: `→ [\`LAB-1\` “${TITLE}”](<${URL_1}>) · in Intake: the decision will come here`,
					replyTo: MSG,
				},
			],
		]);
		w.plane.server.projects.get(P_ENG)!.intake_view = false;
		const { customId } = await open(w, {
			channel: { id: UNMAPPED, type: 0 },
			name: messages('en').createCommand,
			message: msg({ id: '444444444444444442' }),
		});
		await submitCreate(w, customId, { title: TITLE }, { project: [P_ENG] });
		await w.settle();
		expect(answers(w)).toEqual([
			'Failed: Plane did not take the request, check that Intake is on in the project.',
		]);
	});
});
