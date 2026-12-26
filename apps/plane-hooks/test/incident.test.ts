import { PlaneApiError } from '@alxwlw/plane-app/http';
import { beforeEach, describe, expect, test } from 'bun:test';
import {
	createIncidentReporter,
	type IncidentReporter,
	type IncidentSignal,
} from '../src/incident.ts';
import { FakePlane, commentsIn, itemsOf, labelsOf } from './fake-plane.ts';

type Firing = Extract<IncidentSignal, { status: 'firing' }>;
type Resolved = Extract<IncidentSignal, { status: 'resolved' }>;

const T0 = '2026-10-06T10:00:00Z';
const T1 = '2026-10-06T11:00:00Z';
const DEPLOY_KEY = 'deploy:prj_terminal:production:main';

function firing(overrides: Partial<Firing> = {}): Firing {
	return {
		status: 'firing',
		source: 'grafana',
		key: 'fp1',
		occurrence: T0,
		at: T0,
		title: '[prod] ServiceDown',
		bodyHtml: '<p>body</p>',
		noteHtml: '<p>Сработал</p>',
		priority: 'urgent',
		label: 'alert',
		...overrides,
	};
}

function resolved(overrides: Partial<Resolved> = {}): Resolved {
	return {
		status: 'resolved',
		source: 'grafana',
		key: 'fp1',
		occurrence: T0,
		at: '2026-10-06T10:05:00Z',
		noteHtml: '<p>Погас</p>',
		...overrides,
	};
}

const deployFiring = (occurrence: string) =>
	firing({
		source: 'vercel',
		key: DEPLOY_KEY,
		occurrence,
		label: 'deploy-failed',
		priority: 'high',
	});
const deployResolved = () => resolved({ source: 'vercel', key: DEPLOY_KEY, occurrence: undefined });

class LostAckPlane extends FakePlane {
	loseNextCommentAck = false;
	override async createComment(...args: Parameters<FakePlane['createComment']>) {
		const result = await super.createComment(...args);
		if (this.loseNextCommentAck) {
			this.loseNextCommentAck = false;
			throw new PlaneApiError(504, 'POST', '/comments/');
		}
		return result;
	}
}

class LostUnarchiveAckPlane extends FakePlane {
	loseNextAck = false;
	override async unarchiveWorkItem(...args: Parameters<FakePlane['unarchiveWorkItem']>) {
		await super.unarchiveWorkItem(...args);
		if (this.loseNextAck) {
			this.loseNextAck = false;
			throw new PlaneApiError(504, 'DELETE', '/unarchive/');
		}
	}
}

class NoDefaultStatePlane extends FakePlane {
	override async listStates(...args: Parameters<FakePlane['listStates']>) {
		return (await super.listStates(...args)).map((state) => ({ ...state, default: false }));
	}
}

let plane: FakePlane;
let incidents: IncidentReporter;

/** A comment on the work item as it was at `created_at`; `null` — a person's, without an external id. */
function seedComment(issue: string, externalId: string | null, created_at: string): void {
	const external_source = externalId === null ? null : 'seed';
	plane.server.addComment({ issue, external_id: externalId, external_source, created_at });
}

const isArchived = (id: string) => plane.server.items.get(id)?.archived_at !== null;

beforeEach(() => {
	plane = new FakePlane();
	incidents = createIncidentReporter({ plane, projectId: 'p-ops' });
});

describe('срабатывание', () => {
	test('первое создаёт задачу с меткой и маркер', async () => {
		const result = await incidents.report(firing());
		expect(result.action).toBe('created');
		expect(itemsOf(plane)).toHaveLength(1);
		const item = itemsOf(plane)[0];
		expect(item).toMatchObject({
			project: 'p-ops',
			name: '[prod] ServiceDown',
			description_html: '<p>body</p>',
			priority: 'urgent',
			external_id: 'fp1',
			external_source: 'grafana',
		});
		const alertLabel = labelsOf(plane, 'p-ops').find((l) => l.name === 'alert');
		expect(alertLabel).toBeDefined();
		expect(item?.labels).toStrictEqual([alertLabel!.id]);
		expect(result.workItemId).toBe(item?.id as string);
		expect(
			plane.server
				.commentsOf(item?.id as string)
				.map((c) => [c.external_id, c.external_source, c.comment_html]),
		).toEqual([['fp1:2026-10-06T10:00:00Z:firing', 'grafana', '<p>Сработал</p>']]);
	});

	test('повтор того же срабатывания ничего не меняет', async () => {
		await incidents.report(firing());
		const again = await incidents.report(firing());
		expect(again.action).toBe('noop');
		expect(itemsOf(plane)).toHaveLength(1);
		expect(commentsIn(plane)).toHaveLength(1);
	});

	test('новое срабатывание открытой задачи — комментарий без смены состояния', async () => {
		await incidents.report(firing());
		const next = await incidents.report(firing({ occurrence: T1, at: T1 }));
		expect(next.action).toBe('commented');
		expect(commentsIn(plane)).toHaveLength(2);
		expect(itemsOf(plane)[0]?.state).toBe('st-backlog');
		expect(plane.calls).not.toContain('setWorkItemState');
	});

	test.each(['st-done', 'st-cancelled'])(
		'новое срабатывание задачи в %s — переоткрытие',
		async (closed) => {
			await incidents.report(firing());
			(itemsOf(plane)[0] as { state: string }).state = closed;
			const next = await incidents.report(firing({ occurrence: T1, at: T1 }));
			expect(next.action).toBe('reopened');
			expect(itemsOf(plane)[0]?.state).toBe('st-backlog');
		},
	);

	test('метка находится по имени и не создаётся заново', async () => {
		plane.server.addLabel({ id: 'l-existing', project: 'p-ops', name: 'alert' });
		await incidents.report(firing());
		await incidents.report(firing({ key: 'fp2' }));
		expect(itemsOf(plane).map((w) => w.labels)).toEqual([['l-existing'], ['l-existing']]);
		expect(plane.calls).not.toContain('createLabel');
		expect(plane.calls.filter((c) => c === 'listLabels')).toHaveLength(1);
	});

	test('неизвестное состояние считается открытым', async () => {
		await incidents.report(firing());
		(itemsOf(plane)[0] as { state: string }).state = 'st-unknown';
		const next = await incidents.report(firing({ occurrence: T1, at: T1 }));
		expect(next.action).toBe('commented');
		expect(plane.calls).not.toContain('setWorkItemState');
	});

	test('деплой: метка deploy-failed и приоритет из сигнала', async () => {
		const result = await incidents.report(deployFiring('dpl_1'));
		expect(itemsOf(plane)).toHaveLength(1);
		const item = itemsOf(plane)[0];
		expect(item?.priority).toBe('high');
		const deployFailedLabel = labelsOf(plane, 'p-ops').find((l) => l.name === 'deploy-failed');
		expect(deployFailedLabel).toBeDefined();
		expect(item?.labels).toStrictEqual([deployFailedLabel!.id]);
	});
});

describe('метки тенанта', () => {
	const reporterWith = (labels: readonly string[], on: FakePlane = plane) =>
		createIncidentReporter({ plane: on, projectId: 'p-ops', labels });
	/** The label names of the `index`-th work item, in the order of the request. */
	const namesOf = (index = 0, on: FakePlane = plane) =>
		itemsOf(on)[index]?.labels?.map(
			(id) => labelsOf(on, 'p-ops').find((label) => label.id === id)?.name,
		);
	const count = (method: string) => plane.calls.filter((call) => call === method).length;

	test('новая задача получает alert и метки тенанта', async () => {
		plane.server.addLabel({ id: 'l-b', project: 'p-ops', name: 'team-b' });
		await reporterWith(['team-b', 'team-a']).report(firing());
		expect(namesOf()).toStrictEqual(['alert', 'team-b', 'team-a']);
		expect(itemsOf(plane)[0]?.labels?.[1]).toBe('l-b');
	});

	test('метка тенанта, которой нет в проекте, создаётся один раз на два инцидента', async () => {
		const reporter = reporterWith(['team-a']);
		await Promise.all([reporter.report(firing()), reporter.report(firing({ key: 'fp2' }))]);
		expect(labelsOf(plane, 'p-ops').map((label) => label.name)).toEqual(['alert', 'team-a']);
		expect([count('listLabels'), count('createLabel')]).toEqual([2, 2]);
		expect([namesOf(0), namesOf(1)]).toEqual([
			['alert', 'team-a'],
			['alert', 'team-a'],
		]);
	});

	test('alert в метках тенанта не удваивается', async () => {
		const reporter = reporterWith(['team-a', 'alert']);
		await reporter.report(firing());
		await reporter.report(deployFiring('dpl_1'));
		expect(namesOf(0)).toStrictEqual(['alert', 'team-a']);
		// Another signal label: the tenant's `alert` is the same label, looked up once.
		expect(namesOf(1)).toStrictEqual(['deploy-failed', 'team-a', 'alert']);
		expect([count('listLabels'), count('createLabel')]).toEqual([3, 3]);
	});

	test('повторное срабатывание не меняет метки уже заведённой задачи', async () => {
		const reporter = reporterWith(['team-a']);
		await reporter.report(firing());
		(itemsOf(plane)[0] as { labels: string[] }).labels = ['l-manual'];
		plane.calls.length = 0;
		await reporter.report(firing({ occurrence: T1, at: T1 }));
		expect(itemsOf(plane)[0]?.labels).toStrictEqual(['l-manual']);
		expect(plane.calls).toEqual([
			'createWorkItem',
			'isWorkItemArchived',
			'listComments',
			'getWorkItem',
			'listStates',
			'createComment',
		]);
	});

	test('без labels тело создания прежнее', async () => {
		plane.server.addLabel({ id: 'l-alert', project: 'p-ops', name: 'alert' });
		const bodies: unknown[] = [];
		const create = plane.createWorkItem.bind(plane);
		plane.createWorkItem = (projectId, item) => {
			bodies.push(item);
			return create(projectId, item);
		};
		await incidents.report(firing());
		expect(bodies).toStrictEqual([
			{
				name: '[prod] ServiceDown',
				description_html: '<p>body</p>',
				priority: 'urgent',
				labels: ['l-alert'],
				external_id: 'fp1',
				external_source: 'grafana',
			},
		]);
	});

	test.each(['listLabels', 'createLabel'] as const)(
		'ошибка %s метки тенанта — проброс, задача не заведена, повтор заводит с меткой',
		async (method) => {
			// `alert` exists, so the failing call is the one for the tenant's label.
			plane.server.addLabel({ id: 'l-alert', project: 'p-ops', name: 'alert' });
			const failure = new PlaneApiError(500, 'FAKE', method);
			const original = plane[method].bind(plane) as (...args: string[]) => Promise<never>;
			let calls = 0;
			const failOn = method === 'listLabels' ? 2 : 1;
			Object.assign(plane, {
				[method]: (...args: string[]) =>
					++calls === failOn ? Promise.reject(failure) : original(...args),
			});
			const reporter = reporterWith(['team-a']);
			await expect(reporter.report(firing())).rejects.toBe(failure);
			expect(itemsOf(plane)).toHaveLength(0);
			expect(plane.calls).not.toContain('createWorkItem');
			await reporter.report(firing());
			expect(namesOf()).toStrictEqual(['alert', 'team-a']);
		},
	);
});

describe('восстановление', () => {
	test('пишется один раз', async () => {
		await incidents.report(firing());
		expect((await incidents.report(resolved())).action).toBe('commented');
		expect((await incidents.report(resolved())).action).toBe('noop');
		expect(commentsIn(plane).map((c) => [c.external_id, c.comment_html])).toEqual([
			['fp1:2026-10-06T10:00:00Z:firing', '<p>Сработал</p>'],
			['fp1:2026-10-06T10:00:00Z:resolved', '<p>Погас</p>'],
		]);
	});

	test('без задачи — ничего', async () => {
		expect(await incidents.report(resolved())).toEqual({ action: 'noop', workItemId: null });
		expect(itemsOf(plane)).toHaveLength(0);
		expect(plane.calls).not.toContain('createComment');
	});

	test('Vercel: срабатывание выводится из маркеров, второй успех подряд — ничего', async () => {
		await incidents.report(deployFiring('dpl_1'));
		expect((await incidents.report(deployResolved())).action).toBe('commented');
		expect((await incidents.report(deployResolved())).action).toBe('noop');
		expect(commentsIn(plane).map((c) => c.external_id)).toEqual([
			`${DEPLOY_KEY}:dpl_1:firing`,
			`${DEPLOY_KEY}:dpl_1:resolved`,
		]);
	});

	test('Vercel: берётся самое позднее по created_at срабатывание, а не порядок списка', async () => {
		const item = plane.server.addItem({
			project: 'p-ops',
			external_id: DEPLOY_KEY,
			external_source: 'vercel',
		});
		seedComment(item.id, `${DEPLOY_KEY}:dpl_1:firing`, '2026-10-06T10:00:00Z');
		seedComment(item.id, `${DEPLOY_KEY}:dpl_3:firing`, '2026-10-06T12:00:00Z');
		seedComment(item.id, `${DEPLOY_KEY}:dpl_2:firing`, '2026-10-06T11:00:00Z');
		seedComment(item.id, `${DEPLOY_KEY}:dpl_1:resolved`, '2026-10-06T10:30:00Z');
		seedComment(item.id, `${DEPLOY_KEY}:dpl_2:resolved`, '2026-10-06T11:30:00Z');
		seedComment(item.id, null, '2026-10-06T13:00:00Z');
		// Plane lists the newest first: here the latest firing is neither the first nor the last of the list.
		const list = plane.listComments.bind(plane);
		plane.listComments = async (...args) =>
			(await list(...args)).toSorted((a, b) => a.id.localeCompare(b.id));
		expect((await incidents.report(deployResolved())).action).toBe('commented');
		expect(plane.server.createdComments.map((c) => c.external_id)).toEqual([
			`${DEPLOY_KEY}:dpl_3:resolved`,
		]);
	});

	test('Vercel: маркеров нет — ничего', async () => {
		plane.server.addItem({ project: 'p-ops', external_id: DEPLOY_KEY, external_source: 'vercel' });
		expect((await incidents.report(deployResolved())).action).toBe('noop');
		expect(plane.calls).not.toContain('createComment');
	});

	test('Vercel: последнее срабатывание уже разрешено — маркер восстановления не отправляется вовсе', async () => {
		const { workItemId } = await incidents.report(deployFiring('dpl_1'));
		await incidents.report(deployResolved());
		const posts = () => plane.calls.filter((call) => call === 'createComment').length;
		const before = posts();
		// Without the short-circuit Plane would answer 409 and the action would still read noop.
		expect(await incidents.report(deployResolved())).toEqual({ action: 'noop', workItemId });
		expect(posts()).toBe(before);
	});
});

describe('архивная задача (проверка дубля её видит, чтение по id — 404)', () => {
	const unarchives = () => plane.calls.filter((call) => call === 'unarchiveWorkItem').length;

	async function archivedIncident(): Promise<string> {
		const { workItemId } = await incidents.report(firing());
		const id = workItemId as string;
		(itemsOf(plane)[0] as { state: string }).state = 'st-done';
		await plane.archiveWorkItem('p-ops', id);
		return id;
	}

	test('срабатывание по архивной закрытой задаче: разархивирована, в состоянии по умолчанию, маркер, reopened', async () => {
		const id = await archivedIncident();
		const next = await incidents.report(firing({ occurrence: T1, at: T1 }));
		expect(next).toEqual({ action: 'reopened', workItemId: id });
		expect(isArchived(id)).toBe(false);
		expect(itemsOf(plane)).toHaveLength(1);
		expect(itemsOf(plane)[0]?.state).toBe('st-backlog');
		expect(plane.server.commentsOf(id).map((c) => c.external_id)).toEqual([
			'fp1:2026-10-06T10:00:00Z:firing',
			'fp1:2026-10-06T11:00:00Z:firing',
		]);
		expect(unarchives()).toBe(1);
	});

	test('повторная доставка того же срабатывания после разархивации — noop, без второго маркера', async () => {
		const id = await archivedIncident();
		await incidents.report(firing({ occurrence: T1, at: T1 }));
		const again = await incidents.report(firing({ occurrence: T1, at: T1 }));
		expect(again).toEqual({ action: 'noop', workItemId: id });
		expect(commentsIn(plane)).toHaveLength(2);
		expect(unarchives()).toBe(1);
	});

	test('архивная закрытая задача с маркером этой доставки: unarchive один раз раньше проверки маркера, noop', async () => {
		const id = await archivedIncident();
		const before = plane.calls.length;
		expect(await incidents.report(firing())).toEqual({ action: 'noop', workItemId: id });
		const calls = plane.calls.slice(before);
		expect(unarchives()).toBe(1);
		expect(calls.indexOf('unarchiveWorkItem')).toBeGreaterThan(-1);
		expect(calls.indexOf('unarchiveWorkItem')).toBeLessThan(calls.lastIndexOf('listComments'));
		expect(isArchived(id)).toBe(false);
	});

	test('ответ потерян после unarchive: повтор доставки доводит до reopened и одного маркера', async () => {
		plane = new LostUnarchiveAckPlane();
		incidents = createIncidentReporter({ plane, projectId: 'p-ops' });
		const id = await archivedIncident();
		(plane as LostUnarchiveAckPlane).loseNextAck = true;
		await expect(incidents.report(firing({ occurrence: T1, at: T1 }))).rejects.toBeInstanceOf(
			PlaneApiError,
		);
		expect(isArchived(id)).toBe(false);
		expect(commentsIn(plane)).toHaveLength(1);
		const retry = await incidents.report(firing({ occurrence: T1, at: T1 }));
		expect(retry).toEqual({ action: 'reopened', workItemId: id });
		expect(itemsOf(plane)[0]?.state).toBe('st-backlog');
		expect(plane.server.commentsOf(id).map((c) => c.external_id)).toEqual([
			'fp1:2026-10-06T10:00:00Z:firing',
			'fp1:2026-10-06T11:00:00Z:firing',
		]);
		expect(unarchives()).toBe(1);
	});

	test('погасание по архивной задаче: не разархивирует; маркер «Погас» или noop, не исключение', async () => {
		// Probe: an archived item takes comments (201), so the marker is written and the item stays archived.
		const id = await archivedIncident();
		expect(await incidents.report(resolved())).toEqual({ action: 'commented', workItemId: id });
		expect(isArchived(id)).toBe(true);
		expect(itemsOf(plane)[0]?.state).toBe('st-done');
		expect(unarchives()).toBe(0);
		expect(plane.server.commentsOf(id).map((c) => c.external_id)).toEqual([
			'fp1:2026-10-06T10:00:00Z:firing',
			'fp1:2026-10-06T10:00:00Z:resolved',
		]);
	});

	test('открытая неархивная задача: unarchive не вызывается', async () => {
		const { workItemId } = await incidents.report(firing());
		const next = await incidents.report(firing({ occurrence: T1, at: T1 }));
		expect(next).toEqual({ action: 'commented', workItemId });
		expect(plane.calls.filter((call) => call === 'isWorkItemArchived')).toHaveLength(1);
		expect(unarchives()).toBe(0);
	});
});

describe('гонки и сбои', () => {
	test('одновременные одинаковые срабатывания — одна задача и один маркер', async () => {
		const results = await Promise.all([incidents.report(firing()), incidents.report(firing())]);
		expect(results.map((r) => r.action).sort()).toEqual(['created', 'noop']);
		expect(itemsOf(plane)).toHaveLength(1);
		expect(commentsIn(plane)).toHaveLength(1);
	});

	test('одновременные разные срабатывания одного ключа — одна задача, два маркера', async () => {
		const results = await Promise.all([
			incidents.report(firing()),
			incidents.report(firing({ occurrence: T1, at: T1 })),
		]);
		expect(results.map((r) => r.action).sort()).toEqual(['commented', 'created']);
		expect(itemsOf(plane)).toHaveLength(1);
		expect(commentsIn(plane)).toHaveLength(2);
	});

	test('сбой посреди срабатывания: повтор доводит без дублей', async () => {
		plane.failNext('createComment');
		await expect(incidents.report(firing())).rejects.toBeInstanceOf(PlaneApiError);
		const retry = await incidents.report(firing());
		expect(retry.action).toBe('commented');
		expect(itemsOf(plane)).toHaveLength(1);
		expect(commentsIn(plane)).toHaveLength(1);
	});

	test('429 от Plane пробрасывается наружу, очередь ключа не блокируется', async () => {
		plane.failNext('createWorkItem', new PlaneApiError(429, 'POST', '/work-items/'));
		const err = await incidents.report(firing()).catch((e: unknown) => e);
		expect((err as PlaneApiError).status).toBe(429);
		expect((await incidents.report(firing())).action).toBe('created');
	});

	test('сбой переоткрытия: повтор переоткрывает', async () => {
		await incidents.report(firing());
		(itemsOf(plane)[0] as { state: string }).state = 'st-done';
		plane.failNext('setWorkItemState');
		await expect(incidents.report(firing({ occurrence: T1, at: T1 }))).rejects.toBeInstanceOf(
			PlaneApiError,
		);
		const retry = await incidents.report(firing({ occurrence: T1, at: T1 }));
		expect(retry.action).toBe('reopened');
		expect(itemsOf(plane)[0]?.state).toBe('st-backlog');
		expect(commentsIn(plane)).toHaveLength(2);
	});

	test('сбой чтения задачи кроме 404 (429) пробрасывается: маркер не пишется, задача не переоткрыта', async () => {
		const first = await incidents.report(firing());
		const id = first.workItemId as string;
		(itemsOf(plane)[0] as { state: string }).state = 'st-done';
		plane.failNext('getWorkItem', new PlaneApiError(429, 'GET', `/work-items/${id}/`));
		const err = await incidents.report(firing({ occurrence: T1, at: T1 })).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(PlaneApiError);
		expect((err as PlaneApiError).status).toBe(429);
		expect(commentsIn(plane)).toHaveLength(1);
		expect(itemsOf(plane)[0]?.state).toBe('st-done');
	});

	test('у проекта нет состояния по умолчанию: переоткрытие бросает, маркер не пишется', async () => {
		plane = new NoDefaultStatePlane();
		incidents = createIncidentReporter({ plane, projectId: 'p-ops' });
		await incidents.report(firing());
		(itemsOf(plane)[0] as { state: string }).state = 'st-done';
		await expect(incidents.report(firing({ occurrence: T1, at: T1 }))).rejects.toThrow(
			'Plane project p-ops has no default state',
		);
		expect(commentsIn(plane)).toHaveLength(1);
		expect(itemsOf(plane)[0]?.state).toBe('st-done');
	});

	test('потерянный ответ на маркер: повтор — noop, задача уже переоткрыта', async () => {
		plane = new LostAckPlane();
		incidents = createIncidentReporter({ plane, projectId: 'p-ops' });
		await incidents.report(firing());
		(itemsOf(plane)[0] as { state: string }).state = 'st-done';
		(plane as LostAckPlane).loseNextCommentAck = true;
		await expect(incidents.report(firing({ occurrence: T1, at: T1 }))).rejects.toBeInstanceOf(
			PlaneApiError,
		);
		const retry = await incidents.report(firing({ occurrence: T1, at: T1 }));
		expect(retry.action).toBe('noop');
		expect(itemsOf(plane)[0]?.state).toBe('st-backlog');
		expect(commentsIn(plane)).toHaveLength(2);
	});
});
