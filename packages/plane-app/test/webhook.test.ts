import { createHash, createHmac } from 'node:crypto';

import type { LogEntry } from '@alxwlw/plane-kit/log';
import { Database } from 'bun:sqlite';
import { describe, expect, setSystemTime, test } from 'bun:test';

import {
	BadDelivery,
	Deliveries,
	MAX_PLANE_BODY,
	obj,
	type PlaneDelivery,
	planeWebhook,
	readDelivery,
	str,
} from '../src/webhook.ts';

const HOUR = 3_600_000;
const WORKSPACE = 'abcdef00-0000-4000-8000-000000000002';
const OTHER_WORKSPACE = 'abcdef00-0000-4000-8000-000000000003';
const SECRET = 'test-secret';
const ITEM = '00000000-0000-4000-8000-000000000009';
const URL_ = 'http://localhost/plane/webhook';

type Event = { kind: string; tenant: string; eventKey: string };

const parse = (d: PlaneDelivery): Event | null =>
	d.event === 'noise'
		? null
		: {
				kind: `${d.event}.${d.action}`,
				tenant: d.tenant,
				eventKey: str(obj(d.body, 'data', 'body'), 'id', 'data'),
			};

type Options = Parameters<typeof planeWebhook<Event>>[0];

function setup(over: Partial<Options> = {}, workspaceId: string = WORKSPACE) {
	const db = new Database(':memory:');
	const deliveries = new Deliveries(db);
	const accepted: Event[] = [];
	const logs: LogEntry[] = [];
	let clock = 1_000;
	const handler = planeWebhook<Event>({
		tenants: [
			{ id: 'initech', workspaceId, webhookSecret: SECRET },
			{ id: 'other', workspaceId: OTHER_WORKSPACE, webhookSecret: 'other-secret' },
		],
		deliveries,
		parse,
		accept: (event) => accepted.push(event),
		log: (entry) => logs.push(entry),
		now: () => (clock += 7),
		...over,
	});
	return { db, deliveries, handler, accepted, logs };
}

/** Whether the silence of a tenant, checked at `now` with a one-hour limit and this start, is reported. */
async function silentAt(
	deliveries: Deliveries,
	tenant: string,
	now: number,
	startedAt: number,
): Promise<boolean> {
	const lines: LogEntry[] = [];
	await deliveries.checkSilence({
		tenant,
		silenceHours: 1,
		now,
		startedAt,
		log: (entry) => lines.push(entry),
	});
	return lines.length === 1;
}

/** A tenant with no delivery counts from the start, which is the moment of the check: only a delivery is old. */
const delivered = (deliveries: Deliveries, tenant: string) =>
	silentAt(deliveries, tenant, 10 * HOUR, 10 * HOUR);

const body = (over: Record<string, unknown> = {}): string =>
	JSON.stringify({
		workspace_id: WORKSPACE,
		event: 'issue',
		action: 'created',
		data: { id: ITEM },
		...over,
	});
const sign = (raw: string | Uint8Array, secret = SECRET) =>
	createHmac('sha256', secret).update(raw).digest('hex');
const post = (
	raw: string | Uint8Array | ReadableStream<Uint8Array>,
	signature: string | null,
	headers: Record<string, string> = {},
) =>
	new Request(URL_, {
		method: 'POST',
		body: raw,
		duplex: 'half',
		headers: { ...(signature === null ? {} : { 'x-plane-signature': signature }), ...headers },
	} as RequestInit);
const signed = (raw: string, secret = SECRET) => post(raw, sign(raw, secret));
const answered = async (res: Response) => ({ status: res.status, text: await res.text() });
const OK = { status: 200, text: 'ok' };

const rejected = (reason: string, extra: Record<string, unknown> = {}) => ({
	event: 'plane.rejected',
	level: 'error' as const,
	reason,
	...extra,
});

describe('planeWebhook', () => {
	test('подписанная доставка → 200 ok, один accept, plane.accepted', async () => {
		const { deliveries, handler, accepted, logs } = setup();
		expect(await answered(await handler(signed(body())))).toEqual(OK);
		expect(accepted).toStrictEqual([{ kind: 'issue.created', tenant: 'initech', eventKey: ITEM }]);
		// the clock moves 7 ms per reading: start, touch, claim, end
		expect(logs).toStrictEqual([
			{
				event: 'plane.accepted',
				tenant: 'initech',
				kind: 'issue.created',
				eventKey: ITEM,
				ms: 21,
			},
		]);
		const touched = 1_000 + 7 * 2;
		expect(await silentAt(deliveries, 'initech', touched + HOUR, 0)).toBe(false);
		expect(await silentAt(deliveries, 'initech', touched + HOUR + 1, 0)).toBe(true);
		expect(await silentAt(deliveries, 'other', 500 + HOUR, 500)).toBe(false);
		expect(await silentAt(deliveries, 'other', 500 + HOUR + 1, 500)).toBe(true);
	});

	test('повтор → plane.duplicate, accept не вызван', async () => {
		const { handler, accepted, logs } = setup();
		await handler(signed(body()));
		logs.length = 0;
		expect(await answered(await handler(signed(body())))).toEqual(OK);
		expect(accepted).toHaveLength(1);
		expect(logs).toStrictEqual([
			{ event: 'plane.duplicate', tenant: 'initech', kind: 'issue.created', eventKey: ITEM },
		]);
	});

	test('тот же ключ у разных тенантов — две доставки', async () => {
		const { handler, accepted } = setup();
		await handler(signed(body()));
		await handler(signed(body({ workspace_id: OTHER_WORKSPACE }), 'other-secret'));
		expect(accepted.map((e) => [e.tenant, e.eventKey])).toEqual([
			['initech', ITEM],
			['other', ITEM],
		]);
	});

	test('ключ лежит в журнале как plane:<тенант>:<eventKey>', async () => {
		const { deliveries, handler } = setup();
		await handler(signed(body()));
		expect(deliveries.claim(`plane:initech:${ITEM}`, 0)).toBe(false);
		expect(deliveries.claim(`plane:other:${ITEM}`, 0)).toBe(true);
	});

	test('ключ записан со временем доставки: через 30 суток после claim он ещё цел', async () => {
		const { deliveries, handler } = setup();
		await handler(signed(body()));
		// the third reading of the clock: start, touch, claim
		const claimedAt = 1_000 + 7 * 3;
		deliveries.prune(claimedAt + 30 * 24 * HOUR);
		expect(deliveries.claim(`plane:initech:${ITEM}`, 0)).toBe(false);
	});

	test('неверная подпись → bad_signature, тенант не живой', async () => {
		const { deliveries, handler, accepted, logs } = setup();
		const raw = body();
		const wrong = [
			sign(raw, 'rotated-secret'),
			sign(raw, 'other-secret'),
			'',
			'zz',
			sign(raw).slice(2),
			// the right signature with something around it, and the right length without hex
			`${sign(raw)}00`,
			'z'.repeat(64),
			` ${sign(raw).slice(1)}`,
			null,
		];
		const requests = [
			...wrong.map((signature) => post(raw, signature)),
			post(`${raw} `, sign(raw)),
		];
		for (const req of requests) {
			logs.length = 0;
			expect(await answered(await handler(req))).toEqual(OK);
			expect(logs).toStrictEqual([rejected('bad_signature', { tenant: 'initech' })]);
		}
		expect(accepted).toEqual([]);
		expect(await delivered(deliveries, 'initech')).toBe(false);
	});

	test('подпись заглавными hex принята', async () => {
		const { handler, accepted } = setup();
		const raw = body();
		await handler(post(raw, sign(raw).toUpperCase()));
		expect(accepted).toHaveLength(1);
	});

	test('неизвестный workspace, workspace_id не строка и не JSON → unknown_workspace', async () => {
		const { handler, accepted, logs } = setup();
		const long = `WS-${'w'.repeat(100)}`;
		const cases: Array<[string | Uint8Array, string | undefined]> = [
			[body({ workspace_id: 'WS-Nobody' }), 'WS-Nobody'],
			[body({ workspace_id: long }), long.slice(0, 64)],
			[body({ workspace_id: 7 }), undefined],
			['not json', undefined],
			['null', undefined],
			['[]', undefined],
			['"x"', undefined],
			['{}', undefined],
			[body({ workspace_id: null }), undefined],
			['', undefined],
			[new Uint8Array([0xff, 0xfe, 0x00]), undefined],
		];
		for (const [raw, workspaceId] of cases) {
			logs.length = 0;
			expect(await answered(await handler(post(raw, sign(raw))))).toEqual(OK);
			expect(logs).toHaveLength(1);
			expect(logs[0]).toEqual(rejected('unknown_workspace', workspaceId ? { workspaceId } : {}));
			expect(logs[0]!.workspaceId).toBe(workspaceId);
		}
		expect(accepted).toEqual([]);
	});

	test('предел 4 MiB: ровно предел принят, больше — too_large без content-length и с объявленным', async () => {
		expect(MAX_PLANE_BODY).toBe(4_194_304);
		const { handler, accepted, logs } = setup();
		const exact = body({ pad: 'x'.repeat(MAX_PLANE_BODY - body({ pad: '' }).length) });
		expect(exact.length).toBe(MAX_PLANE_BODY);
		await handler(signed(exact));
		expect(accepted).toHaveLength(1);

		const over = `${exact} `;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(over));
				controller.close();
			},
		});
		const streamed = post(stream, sign(over));
		expect(streamed.headers.get('content-length')).toBeNull();
		const declared = post('tiny', null, { 'content-length': String(MAX_PLANE_BODY + 1) });
		expect(declared.headers.get('content-length')).toBe(String(MAX_PLANE_BODY + 1));
		for (const req of [streamed, declared]) {
			logs.length = 0;
			expect(await answered(await handler(req))).toEqual(OK);
			expect(logs).toStrictEqual([rejected('too_large')]);
		}
		expect(accepted).toHaveLength(1);
	});

	test('запрос без тела → unknown_workspace', async () => {
		const { handler, logs } = setup();
		expect(await answered(await handler(new Request(URL_, { method: 'POST' })))).toEqual(OK);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toEqual(rejected('unknown_workspace'));
	});

	test('подпись проверяется раньше разбора, и неподписанная копия не занимает ключ', async () => {
		const { handler, accepted, logs } = setup();
		for (const raw of [JSON.stringify({ workspace_id: WORKSPACE }), body({ data: { id: 5 } })]) {
			logs.length = 0;
			await handler(post(raw, sign(raw, 'wrong')));
			expect(logs).toStrictEqual([rejected('bad_signature', { tenant: 'initech' })]);
		}
		await handler(post(body(), sign(body(), 'wrong')));
		logs.length = 0;
		await handler(signed(body()));
		expect(logs.map((l) => l.event)).toEqual(['plane.accepted']);
		expect(accepted).toHaveLength(1);
	});

	test('BadDelivery из разбора → bad_payload с detail, тенант живой', async () => {
		const { deliveries, handler, accepted, logs } = setup();
		expect(await answered(await handler(signed(body({ data: { id: 5 } }))))).toEqual(OK);
		expect(logs).toStrictEqual([
			rejected('bad_payload', {
				tenant: 'initech',
				detail: 'data.id is not a string',
				on: 'issue',
				action: 'created',
				data: 'object (id)',
			}),
		]);
		expect(accepted).toEqual([]);
		expect(await delivered(deliveries, 'initech')).toBe(true);
	});

	/** The one line of a signed delivery whose parser wants `data.project`. */
	async function refused(over: Record<string, unknown>) {
		const { handler, logs } = setup({
			parse: (d) => {
				str(obj(d.body, 'data', 'body'), 'project', 'data');
				return null;
			},
		});
		expect(await answered(await handler(signed(body(over))))).toEqual(OK);
		expect(logs).toHaveLength(1);
		return logs[0];
	}

	test('отказ разбора называет событие, действие и поля data, но не их значения', async () => {
		const data = { id: ITEM, project_id: 'secret text', 'secret text': 1 };
		expect(await refused({ action: 'transferred', data })).toStrictEqual(
			rejected('bad_payload', {
				tenant: 'initech',
				detail: 'data.project is not a string',
				on: 'issue',
				action: 'transferred',
				data: 'object (id, project_id)',
			}),
		);
	});

	test.each([
		[['secret text'], 'array'],
		['secret text', 'string'],
		[undefined, 'missing'],
	])('data не объект (%j) → в bad_payload только её тип', async (data, type) => {
		expect(await refused({ data })).toStrictEqual(
			rejected('bad_payload', {
				tenant: 'initech',
				detail: 'body.data is not an object',
				on: 'issue',
				action: 'created',
				data: type,
			}),
		);
	});

	test('подписанное тело без event или action → bad_payload с формой тела', async () => {
		for (const [over, shape] of [
			[{ event: undefined }, 'event is missing, action is string'],
			[{ action: undefined }, 'event is string, action is missing'],
		] as const) {
			const { deliveries, handler, accepted, logs } = setup();
			expect(await answered(await handler(signed(body(over))))).toEqual(OK);
			const [line, ...rest] = logs;
			expect(rest).toEqual([]);
			// The shape of the body is in `detail` alone: no `on`, `action` or `data` beside it.
			expect(line).toStrictEqual(
				rejected('bad_payload', { tenant: 'initech', detail: expect.any(String) }),
			);
			expect(line?.detail).toStartWith(
				`event or action is not a string: ${shape}; body is object (`,
			);
			expect(accepted).toEqual([]);
			expect(await delivered(deliveries, 'initech')).toBe(true);
		}
	});

	test('форма тела — типы и имена полей: ни значений, ни имён, похожих на текст', () => {
		const shapeOf = (body: unknown) => {
			try {
				readDelivery('initech', new Headers(), JSON.stringify(body));
			} catch (error) {
				return (error as Error).message;
			}
			return 'accepted';
		};
		expect(
			shapeOf({
				event: { type: 'secret text', id: 7 },
				action: null,
				data: ['secret text'],
				'secret text': 1,
			}),
		).toBe(
			'event or action is not a string: event is object (id, type), action is null; body is object (action, data, event)',
		);
		const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`field_${i}`, i]));
		expect(shapeOf(many).match(/field_/g)).toHaveLength(20);
	});

	test('разбор вернул null → plane.ignored, accept не вызван', async () => {
		const { deliveries, handler, accepted, logs } = setup();
		expect(await answered(await handler(signed(body({ event: 'noise' }))))).toEqual(OK);
		expect(logs).toStrictEqual([
			{ event: 'plane.ignored', tenant: 'initech', on: 'noise', action: 'created' },
		]);
		expect(accepted).toEqual([]);
		expect(await delivered(deliveries, 'initech')).toBe(true);
	});

	test('plane.ignored называет событие и действие, но не значения тела', async () => {
		const { handler, logs } = setup({ parse: () => null });
		const raw = body({ action: 'transferred', data: { id: ITEM, name: 'secret text' } });
		expect(await answered(await handler(signed(raw)))).toEqual(OK);
		expect(logs).toStrictEqual([
			{ event: 'plane.ignored', tenant: 'initech', on: 'issue', action: 'transferred' },
		]);
	});

	test('имя события или действия длиннее 40 знаков в лог не попадает', async () => {
		const fits = 'a'.repeat(40);
		const long = 'a'.repeat(41);
		for (const [over, names] of [
			[{ action: long }, { on: 'issue' }],
			[{ event: long }, { action: 'created' }],
			[
				{ event: fits, action: fits },
				{ on: fits, action: fits },
			],
		] as const) {
			const { handler, logs } = setup({ parse: () => null });
			expect(await answered(await handler(signed(body(over))))).toEqual(OK);
			expect(logs).toStrictEqual([{ event: 'plane.ignored', tenant: 'initech', ...names }]);
			expect(await refused(over)).toStrictEqual(
				rejected('bad_payload', {
					tenant: 'initech',
					detail: 'data.project is not a string',
					...names,
					data: 'object (id)',
				}),
			);
		}
	});

	test('сбой журнала, разбора и accept → internal, текста ошибки в логе нет', async () => {
		const fail = () => {
			throw new Error('text of the delivery');
		};
		const broken = setup();
		broken.db.run('DROP TABLE seen');
		for (const { handler, logs } of [broken, setup({ parse: fail }), setup({ accept: fail })]) {
			expect(await answered(await handler(signed(body())))).toEqual(OK);
			expect(logs).toStrictEqual([rejected('internal', { tenant: 'initech' })]);
		}
		expect(broken.accepted).toEqual([]);
	});

	test('лог бросает → ответ 200', async () => {
		let calls = 0;
		const { handler, accepted } = setup({
			log: () => {
				calls++;
				throw new Error('EPIPE');
			},
		});
		const requests = [
			signed(body()),
			signed(body()),
			signed(body({ event: 'noise' })),
			post(body(), null),
			post('not json', null),
		];
		for (const req of requests) expect(await answered(await handler(req))).toEqual(OK);
		// one line each: a throwing sink is not answered with a second `internal` line
		expect(calls).toBe(requests.length);
		expect(accepted).toHaveLength(1);
	});

	test('workspaceId заглавными в списке тенантов и в доставке → принята', async () => {
		const spellings = [WORKSPACE, WORKSPACE.toUpperCase()];
		for (const configured of spellings)
			for (const sent of spellings) {
				const { handler, accepted } = setup({}, configured);
				await handler(signed(body({ workspace_id: sent })));
				expect(accepted.map((e) => e.tenant)).toEqual(['initech']);
			}
	});

	test('parse получает id из заголовка доставки, а без него — из сырого тела', async () => {
		const { handler, accepted, logs } = setup({
			parse: (d) => ({ kind: 'seen', tenant: d.tenant, eventKey: d.id }),
		});
		const raw = body();
		for (const id of ['d-1', 'd-2', 'd-1'])
			await handler(post(raw, sign(raw), { 'x-plane-delivery': id }));
		await handler(signed(raw));
		const digest = createHash('sha256').update(raw).digest('hex').slice(0, 32);
		expect(accepted.map((e) => e.eventKey)).toEqual(['d-1', 'd-2', digest]);
		expect(logs.map((l) => [l.event, l.eventKey])).toEqual([
			['plane.accepted', 'd-1'],
			['plane.accepted', 'd-2'],
			['plane.duplicate', 'd-1'],
			['plane.accepted', digest],
		]);
	});

	test('accept бросил → internal, повтор той же доставки — дубликат', async () => {
		let calls = 0;
		const { handler, logs } = setup({
			accept: () => {
				if (++calls === 1) throw new Error('queue is full');
			},
		});
		await handler(signed(body()));
		await handler(signed(body()));
		expect(logs).toStrictEqual([
			rejected('internal', { tenant: 'initech' }),
			{ event: 'plane.duplicate', tenant: 'initech', kind: 'issue.created', eventKey: ITEM },
		]);
		expect(calls).toBe(1);
	});

	test('now по умолчанию — Date.now', async () => {
		setSystemTime(new Date(5_000_000));
		try {
			const { deliveries, handler, logs } = setup({ now: undefined });
			await handler(signed(body()));
			expect(logs.map((l) => l.ms)).toEqual([0]);
			expect(await silentAt(deliveries, 'initech', 5_000_000 + HOUR, 0)).toBe(false);
			expect(await silentAt(deliveries, 'initech', 5_000_000 + HOUR + 1, 0)).toBe(true);
		} finally {
			setSystemTime();
		}
	});

	/** Two tenants of one workspace; the second spells its id in upper case. */
	const shared = (first = SECRET, second = SECRET) => [
		{ id: 'initech', workspaceId: WORKSPACE, webhookSecret: first },
		{ id: 'umbrella', workspaceId: WORKSPACE.toUpperCase(), webhookSecret: second },
	];
	const line = (event: string, tenant: string) => ({
		event,
		tenant,
		kind: 'issue.created',
		eventKey: ITEM,
	});

	test('два тенанта одного workspace → по accept на каждого, ответ один', async () => {
		const { deliveries, handler, accepted, logs } = setup({ tenants: shared() });
		expect(await answered(await handler(signed(body())))).toEqual(OK);
		expect(accepted).toStrictEqual([
			{ kind: 'issue.created', tenant: 'initech', eventKey: ITEM },
			{ kind: 'issue.created', tenant: 'umbrella', eventKey: ITEM },
		]);
		expect(logs.map((l) => [l.event, l.tenant])).toEqual([
			['plane.accepted', 'initech'],
			['plane.accepted', 'umbrella'],
		]);
		expect(await delivered(deliveries, 'initech')).toBe(true);
		expect(await delivered(deliveries, 'umbrella')).toBe(true);
	});

	test('повтор доставки двум тенантам → два plane.duplicate, accept не вызван', async () => {
		const { handler, accepted, logs } = setup({ tenants: shared() });
		await handler(signed(body()));
		accepted.length = 0;
		logs.length = 0;
		expect(await answered(await handler(signed(body())))).toEqual(OK);
		expect(accepted).toEqual([]);
		expect(logs).toStrictEqual([
			line('plane.duplicate', 'initech'),
			line('plane.duplicate', 'umbrella'),
		]);
	});

	test('подпись подходит одному из двух тенантов workspace → доставка только ему', async () => {
		for (const [secret, signedFor, other] of [
			['first-secret', 'initech', 'umbrella'],
			['second-secret', 'umbrella', 'initech'],
		] as const) {
			const { deliveries, handler, accepted, logs } = setup({
				tenants: shared('first-secret', 'second-secret'),
			});
			expect(await answered(await handler(signed(body(), secret)))).toEqual(OK);
			expect(accepted.map((e) => e.tenant)).toEqual([signedFor]);
			expect(logs.map((l) => [l.event, l.tenant])).toEqual([['plane.accepted', signedFor]]);
			expect(await delivered(deliveries, signedFor)).toBe(true);
			expect(await delivered(deliveries, other)).toBe(false);
		}
	});

	test('подпись не подходит никому → один bad_signature', async () => {
		const { deliveries, handler, accepted, logs } = setup({
			tenants: shared('first-secret', 'second-secret'),
		});
		expect(await answered(await handler(signed(body(), 'wrong')))).toEqual(OK);
		expect(logs).toStrictEqual([rejected('bad_signature', { tenant: 'initech' })]);
		expect(accepted).toEqual([]);
		expect(await delivered(deliveries, 'initech')).toBe(false);
		expect(await delivered(deliveries, 'umbrella')).toBe(false);
	});

	test('BadDelivery у одного тенанта не мешает другому', async () => {
		const { handler, accepted, logs } = setup({
			tenants: shared(),
			parse: (d) => {
				if (d.tenant === 'initech') throw new BadDelivery('data.id is not a string');
				return parse(d);
			},
		});
		expect(await answered(await handler(signed(body())))).toEqual(OK);
		expect(accepted.map((e) => e.tenant)).toEqual(['umbrella']);
		expect(logs.map((l) => [l.event, l.reason, l.tenant])).toEqual([
			['plane.rejected', 'bad_payload', 'initech'],
			['plane.accepted', undefined, 'umbrella'],
		]);
	});

	test('ignored или дубликат у одного тенанта не мешает другому', async () => {
		const ignoring = setup({
			tenants: shared(),
			parse: (d) => (d.tenant === 'initech' ? null : parse(d)),
		});
		await ignoring.handler(signed(body()));
		expect(ignoring.accepted.map((e) => e.tenant)).toEqual(['umbrella']);
		expect(ignoring.logs.map((l) => [l.event, l.tenant])).toEqual([
			['plane.ignored', 'initech'],
			['plane.accepted', 'umbrella'],
		]);

		const claimed = setup({ tenants: shared() });
		expect(claimed.deliveries.claim(`plane:initech:${ITEM}`, 0)).toBe(true);
		await claimed.handler(signed(body()));
		expect(claimed.accepted.map((e) => e.tenant)).toEqual(['umbrella']);
		expect(claimed.logs.map((l) => [l.event, l.tenant])).toEqual([
			['plane.duplicate', 'initech'],
			['plane.accepted', 'umbrella'],
		]);
	});

	test('сбой accept у одного тенанта → internal с его id, другой получает доставку', async () => {
		const got: string[] = [];
		const { handler, logs } = setup({
			tenants: shared(),
			accept: (event) => {
				if (event.tenant === 'initech') throw new Error('text of the delivery');
				got.push(event.tenant);
			},
		});
		expect(await answered(await handler(signed(body())))).toEqual(OK);
		expect(got).toEqual(['umbrella']);
		expect(logs).toStrictEqual([
			rejected('internal', { tenant: 'initech' }),
			{ ...line('plane.accepted', 'umbrella'), ms: expect.any(Number) },
		]);
	});
});

describe('readDelivery', () => {
	test('поля доставки', () => {
		const raw = body({ action: 'updated' });
		const delivery = readDelivery('initech', new Headers({ 'x-plane-delivery': 'd-1' }), raw);
		expect(delivery).toStrictEqual({
			tenant: 'initech',
			event: 'issue',
			action: 'updated',
			body: JSON.parse(raw),
			id: 'd-1',
		});
	});

	test('без x-plane-delivery или с пустым — id из тела', () => {
		const digest = (raw: string) => createHash('sha256').update(raw).digest('hex').slice(0, 32);
		const raw = body();
		const changed = body({ action: 'deleted' });
		for (const headers of [new Headers(), new Headers({ 'x-plane-delivery': '' })]) {
			expect(readDelivery('initech', headers, raw).id).toBe(digest(raw));
			expect(readDelivery('initech', headers, changed).id).toBe(digest(changed));
		}
		expect(digest(changed)).not.toBe(digest(raw));
	});

	test('не объект → BadDelivery body is not an object', () => {
		for (const raw of ['[]', '1', 'null', 'not json']) {
			const read = () => readDelivery('initech', new Headers(), raw);
			expect(read).toThrow(BadDelivery);
			expect(read).toThrow('body is not an object');
		}
	});
});

describe('str и obj', () => {
	test('пустая строка, число и отсутствие поля отвергаются, сообщение называет поле, а не значение', () => {
		const data = { name: 'kept', empty: '', count: 41, list: [], none: null, inner: { a: 1 } };
		expect(str(data, 'name', 'data')).toBe('kept');
		expect(obj(data, 'inner', 'data')).toBe(data.inner);
		for (const key of ['empty', 'count', 'missing']) {
			const read = () => str(data, key, 'data');
			expect(read).toThrow(BadDelivery);
			expect(read).toThrow(new RegExp(`^data\\.${key} is not a string$`));
		}
		for (const key of ['name', 'count', 'list', 'none', 'missing']) {
			const read = () => obj(data, key, 'data');
			expect(read).toThrow(BadDelivery);
			expect(read).toThrow(new RegExp(`^data\\.${key} is not an object$`));
		}
	});
});
