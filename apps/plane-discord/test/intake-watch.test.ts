// The round over the requests of Intake that wait for a decision: what is told, where, and when the row is closed.
import { PlaneAuthError } from '@alxwlw/plane-app';
import { PlaneApiError } from '@alxwlw/plane-app/http';
import type { LogEntry } from '@alxwlw/plane-kit/log';
import { describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config.ts';
import { createPoster } from '../src/discord/poster.ts';
import { deliveryNonce, DiscordApiError } from '../src/discord/rest.ts';
import { createApp } from '../src/index.ts';
import { createIntakeWatch } from '../src/intake-watch.ts';
import { createNotifier } from '../src/notify.ts';
import { createRuntime, type TenantRuntime } from '../src/runtime.ts';
import { Store } from '../src/store.ts';
import { ENV, TENANTS } from './index-world.ts';
import {
	LAB,
	MAPPED,
	MSG,
	OTHER_GUILD,
	P_ENG,
	P_HIDDEN,
	P_LAB,
	PLANE_URL,
	setup,
	tenant,
	THREAD,
} from './interactions-world.ts';

const WEB = 'https://web.example.com';
const NAME = 'Broken login';
const linkMd = (number: number, name: string, project = 'LAB') =>
	`[\`${project}-${number}\` «${name}»](<${WEB}/example-ws/browse/${project}-${number}/>)`;
const ACCEPTED = 1;
const DECLINED = -1;
const SNOOZED = 0;
const DUPLICATE = 2;

/** A tenant on Intake, its Plane and Discord, and a queue that runs a job only when the test says so. */
async function world() {
	const w = await setup({ intake: true });
	// Accepting moves the work item to the default state of its project.
	w.plane.server.states.get(`todo-${P_LAB}`)!.default = true;
	const jobs: { label: string; run: () => Promise<void> }[] = [];
	const runtimes = new Map<string, TenantRuntime>([['initech', w.rt]]);
	let clock = 5_000;
	let filedAt = 0;
	const round = createIntakeWatch({
		runtimes,
		requests: w.store.intakeRequests,
		links: w.links,
		discord: w.discord,
		push: (label, run) => void jobs.push({ label, run }),
		planeWebUrl: WEB,
		log: (entry) => void w.logs.push(entry),
		now: () => ++clock,
	});
	const log = (entry: LogEntry) => void w.logs.push(entry);
	const { applicationId } = w.discord;
	const notify = createNotifier({
		runtimes,
		links: w.links,
		store: w.store,
		poster: createPoster({ discord: w.discord, applicationId, links: w.links, log }),
		planeUrl: PLANE_URL,
		planeWebUrl: WEB,
		log,
	});
	const runJobs = async () => {
		for (const job of jobs.splice(0)) await job.run();
	};
	/** A request in Plane and its row. */
	const file = (
		over: { tenant?: string; name?: string; projectId?: string; labels?: string[] } = {},
	) => {
		const item = w.plane.server.addRequest({
			project: over.projectId ?? P_LAB,
			name: over.name ?? NAME,
			labels: over.labels ?? [],
		});
		const request = {
			tenant: over.tenant ?? 'initech',
			workItemId: item.id,
			projectId: over.projectId ?? P_LAB,
			channelId: MAPPED,
			messageId: MSG,
		};
		w.store.intakeRequests.file(request, ++filedAt);
		return request;
	};
	return {
		...w,
		jobs,
		runtimes,
		round,
		runJobs,
		file,
		tell: async () => {
			await round();
			await runJobs();
		},
		sent: () => w.discord.callsOf('sendMessage') as [string, Record<string, unknown>][],
		told: () =>
			(w.discord.callsOf('sendMessage') as [string, { content: string; replyTo?: string }][]).map(
				([channel, body]) => [channel, body.content, body.replyTo ?? null],
			),
		rows: (of = 'initech') => w.store.intakeRequests.due(of, 100).map((r) => r.workItemId),
		events: (name: string) => w.logs.filter((e) => e.event === name),
		asks: () => w.planeCalls.filter((c) => c === 'getIntakeItem').length,
		bind: (workItemId: string, channelId = MAPPED) =>
			w.links.bindOpened({
				tenant: 'initech',
				workItemId,
				channelId,
				threadId: THREAD,
				projectId: P_LAB,
			}),
		hideLabel: (labelId: string, projectId = P_LAB) =>
			void (w.rt.tenant = {
				...w.rt.tenant,
				hiddenLabels: [{ projectId, labelId }],
			}),
		/** What Plane's event about a transfer makes the service do; the transfer itself is made on `server`. */
		heardOfTransfer: async (workItemId: string, projectId: string) => {
			const deliveries = await notify({
				kind: 'workitem.transferred',
				tenant: 'initech',
				eventKey: `issue.transferred:${workItemId}:d1`,
				workItemId,
				projectId,
			});
			expect(deliveries).toEqual([]);
		},
	};
}

type World = Awaited<ReturnType<typeof world>>;

const apiError = (status: number) => new PlaneApiError(status, 'GET', '/intake-issues/');
const discordError = (status: number, code: number | null = null) =>
	new DiscordApiError(status, 'POST', '/messages', code);

describe('the decision on a request', () => {
	for (const [status, word, text] of [
		[ACCEPTED, 'accepted', `Запрос принят: ${linkMd(1, NAME)}`],
		[DECLINED, 'declined', `Запрос отклонён: ${linkMd(1, NAME)}`],
		[DUPLICATE, 'duplicate', `Запрос закрыт как дубликат: ${linkMd(1, NAME)}`],
	] as const)
		test(`${word} is told in the thread of the request, once`, async () => {
			const w = await world();
			const request = w.file();
			w.bind(request.workItemId);
			w.plane.server.decide(request.workItemId, status);
			await w.round();
			expect(w.jobs.map((j) => j.label)).toEqual([`intake:${request.workItemId}:${word}`]);
			await w.runJobs();
			expect(w.told()).toEqual([[THREAD, text, null]]);
			expect(w.rows()).toEqual([]);
			w.planeCalls.length = 0;
			await w.tell();
			expect(w.planeCalls).toEqual([]);
			expect(w.told()).toHaveLength(1);
		});

	test('a pending and a snoozed request say nothing and stay', async () => {
		const w = await world();
		const pending = w.file();
		const snoozed = w.file();
		w.plane.server.decide(snoozed.workItemId, SNOOZED);
		await w.tell();
		expect(w.asks()).toBe(2);
		expect(w.told()).toEqual([]);
		expect(w.rows()).toEqual([pending.workItemId, snoozed.workItemId]);
		expect(w.logs).toEqual([]);
	});

	test('an English tenant reads the decisions in English', async () => {
		const w = await world();
		w.setLocale('en');
		const request = w.file();
		w.plane.server.decide(request.workItemId, DECLINED);
		await w.tell();
		expect(w.told()).toEqual([
			[MAPPED, `Request declined: [\`LAB-1\` “${NAME}”](<${WEB}/example-ws/browse/LAB-1/>)`, MSG],
		]);
	});

	test('the name is escaped as a markdown label', async () => {
		const w = await world();
		const request = w.file({ name: 'a [b] *c*' });
		w.plane.server.decide(request.workItemId, ACCEPTED);
		await w.tell();
		expect(w.told()[0]![1]).toBe(`Запрос принят: ${linkMd(1, 'a \\[b\\] \\*c\\*')}`);
	});
});

describe('the original of a duplicate', () => {
	const duplicate = async (original: Record<string, unknown> = {}) => {
		const w = await world();
		const request = w.file();
		const of = w.plane.server.addItem({ project: P_LAB, name: 'Login fails', ...original });
		w.plane.server.decide(request.workItemId, DUPLICATE, of.id);
		return { w, request, of };
	};
	const BARE = `Запрос закрыт как дубликат: ${linkMd(1, NAME)}`;

	test('is named by key and name', async () => {
		const { w } = await duplicate();
		await w.tell();
		expect(w.told()).toEqual([[MAPPED, `${BARE} → ${linkMd(2, 'Login fails')}`, MSG]]);
	});

	test('is left out when the tenant hides it', async () => {
		const { w } = await duplicate({ labels: ['l-secret'] });
		w.hideLabel('l-secret');
		await w.tell();
		expect(w.told()).toEqual([[MAPPED, BARE, MSG]]);
	});

	for (const status of [403, 404])
		test(`is left out when Plane refuses it with ${status}`, async () => {
			const { w } = await duplicate();
			w.plane.failNext('getWorkItem', apiError(status));
			await w.tell();
			expect(w.told()).toEqual([[MAPPED, BARE, MSG]]);
			expect(w.rows()).toEqual([]);
		});

	test('is left out when Plane does not list its project', async () => {
		const { w } = await duplicate();
		const keyOf = w.rt.keyOf.bind(w.rt);
		w.rt.keyOf = async (item, sequenceId) => (sequenceId === 2 ? null : keyOf(item, sequenceId));
		await w.tell();
		expect(w.told()).toEqual([[MAPPED, BARE, MSG]]);
	});

	test('is not left out on a refused token request: the decision waits', async () => {
		const { w, request } = await duplicate();
		w.plane.failNext('getWorkItem', new PlaneAuthError(403));
		await w.tell();
		expect(w.told()).toEqual([]);
		expect(w.rows()).toEqual([request.workItemId]);
	});

	test('that Plane fails to read holds the decision back for the next round', async () => {
		const { w, request } = await duplicate();
		w.plane.failNext('getWorkItem', apiError(500));
		await w.tell();
		expect(w.told()).toEqual([]);
		expect(w.rows()).toEqual([request.workItemId]);
		expect(w.events('intake.check_failed')).toMatchObject([{ level: 'warn', status: 500 }]);
		await w.tell();
		expect(w.told()).toEqual([[MAPPED, `${BARE} → ${linkMd(2, 'Login fails')}`, MSG]]);
	});
});

describe('where the decision goes', () => {
	const accepted = async () => {
		const w = await world();
		const request = w.file();
		w.plane.server.decide(request.workItemId, ACCEPTED);
		return { w, request };
	};
	const TEXT = `Запрос принят: ${linkMd(1, NAME)}`;

	test('without a thread, a reply to the message', async () => {
		const { w } = await accepted();
		await w.tell();
		expect(w.told()).toEqual([[MAPPED, TEXT, MSG]]);
		expect(w.rows()).toEqual([]);
	});

	test('with a thread of another channel only, a reply to the message', async () => {
		const { w, request } = await accepted();
		w.bind(request.workItemId, '222222222222222229');
		await w.tell();
		expect(w.told()).toEqual([[MAPPED, TEXT, MSG]]);
	});

	test('a deleted thread is unbound and the message is answered, once', async () => {
		const { w, request } = await accepted();
		w.bind(request.workItemId);
		w.discord.failOnce.set('sendMessage', discordError(400, 10003));
		await w.tell();
		expect(w.told()).toEqual([
			[THREAD, TEXT, null],
			[MAPPED, TEXT, MSG],
		]);
		expect(w.links.ofItem('initech', request.workItemId)).toEqual([]);
		expect(w.rows()).toEqual([]);
		expect(w.events('intake.undelivered')).toEqual([]);
	});

	test('a thread that refuses the bot keeps its binding, and the message is answered', async () => {
		const { w, request } = await accepted();
		w.bind(request.workItemId);
		w.discord.failOnce.set('sendMessage', discordError(403, 50001));
		await w.tell();
		expect(w.told()).toEqual([
			[THREAD, TEXT, null],
			[MAPPED, TEXT, MSG],
		]);
		expect(w.links.ofItem('initech', request.workItemId)).toHaveLength(1);
		expect(w.rows()).toEqual([]);
	});

	test('a thread Discord did not answer for is tried again, not replaced by a reply', async () => {
		const { w, request } = await accepted();
		w.bind(request.workItemId);
		w.discord.failOnce.set('sendMessage', discordError(500));
		await w.round();
		const job = w.jobs[0]!;
		await expect(job.run()).rejects.toThrow('500');
		expect(w.rows()).toEqual([request.workItemId]);
		await job.run();
		expect(w.told()).toEqual([
			[THREAD, TEXT, null],
			[THREAD, TEXT, null],
		]);
		const nonce = deliveryNonce(`intake:${request.workItemId}:accepted`);
		expect(w.sent().map(([, body]) => body.nonce)).toEqual([nonce, nonce]);
		expect(w.rows()).toEqual([]);
	});

	for (const [reason, status, code] of [
		['no_channel', 404, 10003],
		['no_access', 403, 50001],
	] as const)
		test(`nowhere to write (${reason}): the row is closed and the loss is logged`, async () => {
			const { w, request } = await accepted();
			w.discord.failures.set('sendMessage', discordError(status, code));
			await w.tell();
			expect(w.rows()).toEqual([]);
			expect(w.events('intake.undelivered')).toEqual([
				{
					event: 'intake.undelivered',
					level: 'warn',
					tenant: 'initech',
					item: request.workItemId,
					channel: MAPPED,
					message: MSG,
					reason,
				},
			]);
		});

	for (const [what, code] of [
		['locked', 160005],
		['archived', 50083],
	] as const) {
		test(`a thread that is ${what} keeps its binding, and the message is answered`, async () => {
			const { w, request } = await accepted();
			w.bind(request.workItemId);
			w.discord.failOnce.set('sendMessage', discordError(400, code));
			await w.tell();
			expect(w.told()).toEqual([
				[THREAD, TEXT, null],
				[MAPPED, TEXT, MSG],
			]);
			expect(w.links.ofItem('initech', request.workItemId)).toHaveLength(1);
			expect(w.rows()).toEqual([]);
			expect(w.events('intake.undelivered')).toEqual([]);
		});

		// By the code, whatever the status: a 403 with it is told as locked too.
		for (const status of [400, 403])
			test(`a place of the reply that is ${what} (${status}) closes the row, once`, async () => {
				const { w, request } = await accepted();
				w.discord.failures.set('sendMessage', discordError(status, code));
				await w.tell();
				await w.tell();
				expect(w.told()).toHaveLength(1);
				expect(w.rows()).toEqual([]);
				expect(w.events('intake.undelivered')).toMatchObject([
					{ level: 'warn', item: request.workItemId, channel: MAPPED, reason: 'locked' },
				]);
			});
	}

	for (const [where, bound] of [
		['the thread', true],
		['the reply', false],
	] as const)
		test(`another refusal of ${where} leaves the row`, async () => {
			const { w, request } = await accepted();
			if (bound) w.bind(request.workItemId);
			w.discord.failures.set('sendMessage', discordError(400, 50035));
			await w.round();
			await expect(w.jobs[0]!.run()).rejects.toThrow('50035');
			expect(w.told()).toHaveLength(1);
			expect(w.rows()).toEqual([request.workItemId]);
			expect(w.events('intake.undelivered')).toEqual([]);
		});

	test('a reply Discord did not answer for leaves the row', async () => {
		const { w, request } = await accepted();
		w.discord.failOnce.set('sendMessage', discordError(500));
		await w.round();
		await expect(w.jobs[0]!.run()).rejects.toThrow('500');
		expect(w.rows()).toEqual([request.workItemId]);
		expect(w.events('intake.undelivered')).toEqual([]);
	});

	for (const [where, bound] of [
		['the thread', true],
		['the reply', false],
	] as const)
		test(`a failure of ${where} that is not a refusal of Discord keeps the row, whatever it carries`, async () => {
			const { w, request } = await accepted();
			if (bound) w.bind(request.workItemId);
			let sends = 0;
			w.discord.sendMessage = async () => {
				sends++;
				throw Object.assign(new Error('broken client'), { reason: 'no_access' });
			};
			await w.round();
			await expect(w.jobs[0]!.run()).rejects.toThrow('broken client');
			expect(sends).toBe(1);
			expect(w.rows()).toEqual([request.workItemId]);
			expect(w.events('intake.undelivered')).toEqual([]);
		});

	test('a job that failed for good is made again by the next round', async () => {
		const { w } = await accepted();
		w.discord.failOnce.set('sendMessage', discordError(400));
		await w.round();
		await expect(w.jobs.splice(0)[0]!.run()).rejects.toThrow('400');
		await w.tell();
		expect(w.told()).toHaveLength(2);
		expect(w.rows()).toEqual([]);
	});

	test('a decision queued twice is told once', async () => {
		const { w } = await accepted();
		await w.round();
		await w.round();
		expect(w.jobs).toHaveLength(2);
		await w.runJobs();
		expect(w.told()).toHaveLength(1);
	});
});

describe('a request the server may not see', () => {
	test('a request that is gone or hidden by a label stays, silently', async () => {
		const w = await world();
		const gone = w.file();
		w.plane.server.items.delete(gone.workItemId);
		w.plane.server.intakes.delete(gone.workItemId);
		const labelled = w.file({ labels: ['l-secret'] });
		w.hideLabel('l-secret');
		w.plane.server.decide(labelled.workItemId, ACCEPTED);
		await w.tell();
		expect(w.asks()).toBe(2);
		expect(w.told()).toEqual([]);
		expect(w.logs).toEqual([]);
		expect(w.rows()).toEqual([gone.workItemId, labelled.workItemId]);
	});

	test('a request of a hidden project is not asked about, and stays', async () => {
		const w = await world();
		const hidden = w.file({ projectId: P_HIDDEN });
		await w.tell();
		expect(w.planeCalls).toEqual([]);
		expect(w.logs).toEqual([]);
		expect(w.rows()).toEqual([hidden.workItemId]);
	});

	for (const [what, prepare] of [
		['of a hidden project', (w: World) => w.file({ projectId: P_HIDDEN })],
		[
			'hidden by a label',
			(w: World) => {
				w.hideLabel('l-secret');
				return w.file({ labels: ['l-secret'] });
			},
		],
		[
			'gone',
			(w: World) => {
				const request = w.file();
				w.plane.server.items.delete(request.workItemId);
				w.plane.server.intakes.delete(request.workItemId);
				return request;
			},
		],
	] as const)
		test(`a row whose request is ${what} goes to the back of the round`, async () => {
			const w = await world();
			const unseen = prepare(w);
			const later = w.file();
			await w.round();
			w.file();
			expect(w.rows().slice(1)).toEqual([unseen.workItemId, later.workItemId]);
		});

	test('a request whose project Plane does not list is left, and the failure is logged', async () => {
		const w = await world();
		const request = w.file();
		const later = w.file();
		w.plane.server.decide(request.workItemId, ACCEPTED);
		w.rt.keyOf = async () => null;
		await w.round();
		expect(w.jobs).toEqual([]);
		expect(w.events('intake.check_failed')).toEqual([
			{
				event: 'intake.check_failed',
				level: 'warn',
				tenant: 'initech',
				item: request.workItemId,
				reason: 'unknown_project',
			},
		]);
		w.file();
		expect(w.rows().slice(1)).toEqual([request.workItemId, later.workItemId]);
	});
});

describe('a request accepted and moved to another project', () => {
	const accepted = async () => {
		const w = await world();
		const { workItemId } = w.file();
		w.plane.server.decide(workItemId, ACCEPTED);
		return { w, workItemId };
	};
	const TEXT = `Запрос принят: ${linkMd(1, NAME, 'ENG')}`;

	test('is told with its new key, once', async () => {
		const { w, workItemId } = await accepted();
		w.plane.server.transfer(workItemId, P_ENG);
		await w.heardOfTransfer(workItemId, P_ENG);
		await w.tell();
		expect(w.told()).toEqual([[MAPPED, TEXT, MSG]]);
		expect(w.rows()).toEqual([]);
	});

	test('a hidden one: nothing is told and Plane is not asked', async () => {
		const { w, workItemId } = await accepted();
		w.plane.server.transfer(workItemId, P_HIDDEN);
		await w.heardOfTransfer(workItemId, P_HIDDEN);
		w.planeCalls.length = 0;
		await w.tell();
		expect(w.planeCalls).toEqual([]);
		expect(w.told()).toEqual([]);
		expect(w.logs).toEqual([]);
		expect(w.rows()).toEqual([workItemId]);
	});

	test('one where its label is hidden: nothing is told', async () => {
		const { w, workItemId } = await accepted();
		w.hideLabel('l-secret', P_ENG);
		w.plane.server.transfer(workItemId, P_ENG);
		w.plane.server.items.get(workItemId)!.labels = ['l-secret'];
		await w.heardOfTransfer(workItemId, P_ENG);
		await w.tell();
		expect(w.told()).toEqual([]);
		expect(w.logs).toEqual([]);
		expect(w.store.intakeRequests.due('initech', 5)).toMatchObject([
			{ workItemId, projectId: P_ENG },
		]);
	});

	for (const [what, project, later] of [
		['a visible', P_ENG, [[MAPPED, TEXT, MSG]]],
		['a hidden', P_HIDDEN, []],
	] as const)
		test(`${what} one, the decision queued before: the former key is not told`, async () => {
			const { w, workItemId } = await accepted();
			await w.round();
			expect(w.jobs).toHaveLength(1);
			w.plane.server.transfer(workItemId, project);
			await w.heardOfTransfer(workItemId, project);
			await w.runJobs();
			expect(w.told()).toEqual([]);
			expect(w.rows()).toEqual([workItemId]);
			await w.tell();
			expect(w.told()).toEqual(later.map((line) => [...line]));
		});
});

describe('a round', () => {
	/** A second tenant on Intake, over the same Plane. */
	const addUmbrella = async (w: World) => {
		const rt = createRuntime(
			{ ...tenant(true), id: 'umbrella', guildId: OTHER_GUILD },
			{ planeUrl: PLANE_URL, plane: w.plane },
		);
		await rt.warm();
		w.runtimes.set('umbrella', rt);
	};

	for (const [what, error] of [
		['no answer', apiError(0)],
		['429', apiError(429)],
		['500', apiError(500)],
		['a refused token request', new PlaneAuthError(401)],
	] as const)
		test(`${what} ends the round of that tenant only`, async () => {
			const w = await world();
			await addUmbrella(w);
			const first = w.file();
			const second = w.file();
			const theirs = w.file({ tenant: 'umbrella' });
			w.planeCalls.length = 0;
			w.plane.failNext('getIntakeItem', error);
			await w.round();
			expect(w.asks()).toBe(2);
			expect(w.events('intake.check_failed')).toEqual([
				expect.objectContaining({
					level: 'warn',
					tenant: 'initech',
					item: first.workItemId,
					error: error.name,
					...(error instanceof PlaneApiError ? { status: error.status } : {}),
				}),
			]);
			expect(JSON.stringify(w.logs)).not.toContain(NAME);
			// The failed row goes to the back; the one not reached stays ahead of a row filed now.
			const fresh = w.file();
			expect(w.rows()).toEqual([second.workItemId, fresh.workItemId, first.workItemId]);
			expect(w.rows('umbrella')).toEqual([theirs.workItemId]);
		});

	test('a row Plane always fails does not keep back the decision behind it', async () => {
		const w = await world();
		const broken = w.file();
		const decided = w.file();
		w.plane.server.decide(decided.workItemId, ACCEPTED);
		const ask = w.rt.request.bind(w.rt);
		w.rt.request = async (project, workItemId) => {
			if (workItemId === broken.workItemId) throw apiError(500);
			return ask(project, workItemId);
		};
		await w.tell();
		expect(w.told()).toEqual([]);
		await w.tell();
		expect(w.told()).toEqual([[MAPPED, `Запрос принят: ${linkMd(2, NAME)}`, MSG]]);
		expect(w.rows()).toEqual([broken.workItemId]);
	});

	test('another refusal is logged, the row goes to the back and the rest are asked about', async () => {
		const w = await world();
		await addUmbrella(w);
		const first = w.file();
		const second = w.file();
		w.file({ tenant: 'umbrella' });
		w.plane.server.decide(second.workItemId, ACCEPTED);
		w.planeCalls.length = 0;
		w.plane.failNext('getIntakeItem', apiError(403));
		await w.round();
		expect(w.asks()).toBe(3);
		expect(w.jobs).toHaveLength(1);
		expect(w.events('intake.check_failed')).toMatchObject([
			{ level: 'warn', tenant: 'initech', item: first.workItemId, status: 403 },
		]);
		w.file();
		expect(w.rows().slice(1)).toEqual([first.workItemId, second.workItemId]);
	});

	test('twenty rows a round, the rest first in the next one', async () => {
		const w = await world();
		const ids = Array.from({ length: 25 }, () => w.file().workItemId);
		w.planeCalls.length = 0;
		await w.round();
		expect(w.asks()).toBe(20);
		expect(w.rows().slice(0, 5)).toEqual(ids.slice(20));
		const decided = ids.slice(20);
		for (const id of decided) w.plane.server.decide(id, DECLINED);
		await w.round();
		expect(w.jobs.map((j) => j.label)).toEqual(decided.map((id) => `intake:${id}:declined`));
	});

	test('a tenant no longer on Intake is not asked about, and its rows stay', async () => {
		const w = await world();
		const request = w.file();
		w.plane.server.decide(request.workItemId, ACCEPTED);
		w.rt.tenant = tenant();
		w.planeCalls.length = 0;
		await w.tell();
		expect(w.planeCalls).toEqual([]);
		expect(w.told()).toEqual([]);
		expect(w.rows()).toEqual([request.workItemId]);
	});

	test('two rounds at once ask once', async () => {
		const w = await world();
		w.file();
		w.file();
		w.planeCalls.length = 0;
		await Promise.all([w.round(), w.round()]);
		expect(w.asks()).toBe(2);
		await w.round();
		expect(w.asks()).toBe(4);
	});

	test('a round that failed does not stop the next one', async () => {
		const w = await world();
		w.file();
		const requests = w.store.intakeRequests;
		const due = requests.due.bind(requests);
		requests.due = () => {
			requests.due = due;
			throw new Error('disk I/O error');
		};
		await expect(w.round()).rejects.toThrow('disk I/O error');
		w.planeCalls.length = 0;
		await w.round();
		expect(w.asks()).toBe(1);
	});
});

test('the service asks every 5 minutes and at the start, and tells the decision through its queue', async () => {
	const tenants = JSON.parse(TENANTS) as { tenants: Record<string, unknown>[] };
	tenants.tenants[0]!.createIn = 'intake';
	const config = loadConfig(ENV, () => JSON.stringify(tenants));
	const store = new Store(':memory:');
	const project = LAB.id;
	store.intakeRequests.file(
		{ tenant: 'acme', workItemId: 'w7', projectId: project, channelId: MAPPED, messageId: MSG },
		1,
	);
	// A second request, of a channel that refuses the bot.
	const refused = '222222222222222229';
	store.intakeRequests.file(
		{ tenant: 'acme', workItemId: 'w8', projectId: project, channelId: refused, messageId: MSG },
		2,
	);
	const posted: unknown[] = [];
	const logs: LogEntry[] = [];
	const answer = (body: unknown) => new Response(JSON.stringify(body));
	const app = createApp(config, {
		store,
		log: (entry) => void logs.push(entry),
		now: () => 1_800_000_000_000,
		gateway: () => ({ start: () => {}, stop: async () => {} }),
		fetch: async (url, init) => {
			const { host, pathname } = new URL(url);
			if (host === 'discord.com') {
				if (pathname.includes(refused)) return new Response('{}', { status: 403 });
				posted.push([pathname, JSON.parse(init.body as string)]);
				return answer({ id: 'm1' });
			}
			if (pathname === '/auth/o/token/') return answer({ access_token: 't', expires_in: 36_000 });
			if (pathname.endsWith('/projects/'))
				return answer({
					results: [{ id: project, identifier: 'LAB', name: 'Lab' }],
					next_page_results: false,
				});
			return answer({
				status: ACCEPTED,
				issue_detail: {
					id: 'w7',
					project,
					sequence_id: 7,
					name: NAME,
					state: { id: 's1' },
					priority: 'none',
					assignees: [],
					labels: [],
				},
			});
		},
	});
	const tick = app.ticks!.find((t) => t.name === 'intake')!;
	expect(tick).toMatchObject({ everyMs: 300_000, atStart: true });
	await tick.run();
	await app.idle!();
	expect(posted).toMatchObject([
		[
			`/api/v10/channels/${MAPPED}/messages`,
			{
				content: `Запрос принят: [\`LAB-7\` «${NAME}»](<https://plane.example.com/example-ws/browse/LAB-7/>)`,
				message_reference: { message_id: MSG },
			},
		],
	]);
	expect(logs.filter((e) => e.event === 'intake.undelivered')).toMatchObject([
		{ tenant: 'acme', item: 'w8', channel: refused },
	]);
	expect(store.intakeRequests.due('acme', 1)).toEqual([]);
	store.close();
});
