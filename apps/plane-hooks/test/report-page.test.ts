import { describe, expect, test } from 'bun:test';

import type { Counts, Digest, PersonDigest, ProjectDigest } from '../src/report/digest.ts';
import type { ModuleOrder, ModuleRef } from '../src/report/modules.ts';
import { pageHtml, pageTitle } from '../src/report/page.ts';
import { weekOf } from '../src/report/week.ts';

const week = weekOf('2026-12-21', 'Europe/Kyiv');
const opts = {
	planeUrl: 'https://plane.example.com',
	workspace: 'example-ws',
	locale: 'ru' as const,
	timeZone: 'Europe/Kyiv',
	builtAt: Date.parse('2026-12-28T04:00:00Z'),
	incidentProject: 'INC',
	modules: null,
};

const counts = (given: Partial<Counts> = {}): Counts => ({
	closed: 0,
	cancelled: 0,
	moved: 0,
	commented: 0,
	created: 0,
	...given,
});
const ref = (key: string, name = `task ${key}`) => ({ key, name });
const project = (identifier: string, given: Partial<ProjectDigest> = {}): ProjectDigest => ({
	identifier,
	name: identifier.toLowerCase(),
	closed: [],
	cancelled: 0,
	created: 0,
	started: [],
	...given,
});
const person = (name: string, given: Partial<PersonDigest> = {}): PersonDigest => ({
	name,
	counts: counts(),
	token: counts(),
	closed: [],
	cancelled: [],
	moved: [],
	commented: [],
	created: [],
	stale: [],
	...given,
});
const digestWith = (given: Partial<Digest> = {}): Digest => ({
	week,
	projects: [],
	people: [],
	services: [],
	marked: true,
	...given,
});

const anna = { kind: 'person' as const, name: 'Anna', token: false };

const digest = digestWith({
	projects: [
		project('APP', {
			closed: [
				{ ...ref('APP-598'), by: { kind: 'service', name: 'plane-hooks' } },
				{ ...ref('APP-617'), by: { ...anna, token: true } },
			],
			cancelled: 1,
			created: 12,
			started: [
				{ ...ref('APP-640'), staleDays: 16 },
				{ ...ref('APP-641'), staleDays: null },
				{ ...ref('APP-642'), staleDays: null },
			],
		}),
		project('INC', {
			closed: [{ ...ref('INC-7'), by: anna }],
			cancelled: 4,
			created: 20,
			started: [
				{ ...ref('INC-9'), staleDays: null },
				{ ...ref('INC-10'), staleDays: null },
			],
		}),
		project('WEB', {
			closed: [{ ...ref('WEB-12'), by: anna }],
			created: 6,
			started: [
				{ ...ref('WEB-13'), staleDays: null },
				{ ...ref('WEB-14'), staleDays: null },
			],
		}),
	],
	people: [
		person('Anna', {
			counts: counts({ closed: 2, cancelled: 1, moved: 4, commented: 3, created: 5 }),
			token: counts({ closed: 22, cancelled: 6, moved: 41, commented: 57, created: 11 }),
			closed: [ref('APP-601'), ref('APP-611')],
			cancelled: [ref('APP-612')],
			moved: [{ ...ref('APP-640'), from: 'Todo', to: 'In Progress' }],
			commented: [ref('APP-601'), ref('WEB-183')],
			created: [ref('APP-650')],
		}),
		person('Boris', { stale: [{ ...ref('WEB-171'), staleDays: 30 }] }),
	],
	services: [{ name: 'plane-hooks', counts: counts({ moved: 31, commented: 64 }) }],
});

const a = (key: string) =>
	`<a href="https://plane.example.com/example-ws/browse/${key}/">${key}</a>`;
const t = (key: string) => `${a(key)} task ${key}`;
const li = (...items: string[]) =>
	`<ul>${items.map((item) => `<li><p>${item}</p></li>`).join('')}</ul>`;
const row = (tag: 'th' | 'td', ...cells: Array<string | number>) =>
	`<tr>${cells.map((cell) => `<${tag}><p>${cell}</p></${tag}>`).join('')}</tr>`;
const table = (...rows: string[]) => `<table><tbody>${rows.join('')}</tbody></table>`;
const head = row('th', 'Проект', 'Закрыто', 'Отменено', 'Заведено', 'В работе');
const footnote =
	'<p>Собрано 28.12.2026 06:00. Удалённые задачи не видны; названия и исполнители — на момент сборки.</p>';

test('the whole page, section by section', () => {
	expect(pageHtml(digest, opts)).toBe(
		[
			'<h2>Итог</h2>',
			table(
				head,
				row('td', 'APP · app', 2, 1, 12, 3),
				row('td', 'INC · inc', 1, 4, 20, 2),
				row('td', 'WEB · web', 1, 0, 6, 2),
				row('td', 'Всего', 4, 5, 38, 7),
			),
			'<h2>Закрыто</h2>',
			'<h3>APP · app</h3>',
			li(`${t('APP-598')} — plane-hooks`, `${t('APP-617')} — Anna (через токен)`),
			'<h3>WEB · web</h3>',
			li(`${t('WEB-12')} — Anna`),
			'<h2>В работе на конец недели</h2>',
			li(
				`${t('APP-640')} — без движения 16 дней`,
				t('APP-641'),
				t('APP-642'),
				t('INC-9'),
				t('INC-10'),
				t('WEB-13'),
				t('WEB-14'),
			),
			'<h2>Anna</h2>',
			'<p>Закрыто: 2 · отменено: 1 · сменено состояний: 4 · комментариев: 3 · заведено: 5</p>',
			li(
				`Закрыто: ${t('APP-601')} · ${t('APP-611')}`,
				`Отменено: ${t('APP-612')}`,
				`Состояния: ${t('APP-640')} Todo → In Progress`,
				`Комментарии: ${a('APP-601')} · ${a('WEB-183')}`,
				`Заведено: ${t('APP-650')}`,
			),
			'<p>Через токен: закрыто 22, отменено 6, сменено состояний 41, комментариев 57, заведено 11</p>',
			'<h2>Boris</h2>',
			`<p>Назначено и без движения 14 дней и больше: ${t('WEB-171')}</p>`,
			'<h2>Сервисы</h2>',
			'<p>plane-hooks: сменено состояний 31, комментариев 64</p>',
			footnote,
		].join(''),
	);
});

test('a week with nothing in it is the totals of zero and the footnote', () => {
	expect(pageHtml(digestWith(), opts)).toBe(
		`<h2>Итог</h2>${table(head, row('td', 'Всего', 0, 0, 0, 0))}${footnote}`,
	);
});

test('a project with four zeros gets no row, any one number gives it one', () => {
	const html = pageHtml(
		digestWith({
			projects: [
				project('AAA'),
				project('BBB', { closed: [{ ...ref('BBB-1'), by: anna }] }),
				project('CCC', { cancelled: 1 }),
				project('DDD', { created: 1 }),
				project('EEE', { started: [{ ...ref('EEE-1'), staleDays: null }] }),
			],
		}),
		opts,
	);
	expect(html).toContain(
		table(
			head,
			row('td', 'BBB · bbb', 1, 0, 0, 0),
			row('td', 'CCC · ccc', 0, 1, 0, 0),
			row('td', 'DDD · ddd', 0, 0, 1, 0),
			row('td', 'EEE · eee', 0, 0, 0, 1),
			row('td', 'Всего', 1, 1, 1, 1),
		),
	);
	// Only the project with closed items has a heading among the closed ones.
	expect(html.match(/<h3>[^<]*<\/h3>/g)).toEqual(['<h3>BBB · bbb</h3>']);
});

test('closed items of the incident project alone give no section of closed ones', () => {
	const incidents = digestWith({
		projects: [project('INC', { closed: [{ ...ref('INC-7'), by: anna }] })],
	});
	expect(pageHtml(incidents, opts)).not.toContain('<h2>Закрыто</h2>');
	expect(pageHtml(incidents, { ...opts, incidentProject: null })).toContain(
		`<h2>Закрыто</h2><h3>INC · inc</h3>${li(`${t('INC-7')} — Anna`)}`,
	);
});

test('a person with acts through a token only has that line and no line of own numbers', () => {
	const html = pageHtml(
		digestWith({ people: [person('Anna', { token: counts({ commented: 2 }) })] }),
		opts,
	);
	expect(html).toContain(`<h2>Anna</h2><p>Через токен: комментариев 2</p>${footnote}`);
});

test('a week without marked tokens says so once and has no line of tokens', () => {
	const html = pageHtml(
		digestWith({
			marked: false,
			people: [person('Anna', { counts: counts({ commented: 2 }), commented: [ref('APP-1')] })],
		}),
		opts,
	);
	const note =
		'<p>Plane в ту неделю ещё не отмечал действия через токен: они не отделены от сделанного вручную.</p>';
	expect(html.split(note)).toHaveLength(2);
	expect(html).toEndWith(`${note}${footnote}`);
	expect(html).not.toContain('Через токен');
	expect(pageHtml(digest, opts)).not.toContain('не отмечал');
});

test('titles and names from Plane are escaped everywhere', () => {
	const bad = '<b>"A" & B</b>';
	const shown = '&lt;b&gt;&quot;A&quot; &amp; B&lt;/b&gt;';
	const img = '<img src=x>';
	const item = ref('APP-1', bad);
	const html = pageHtml(
		digestWith({
			projects: [
				{
					...project('APP'),
					name: img,
					closed: [{ ...item, by: { kind: 'person', name: img, token: false } }],
					started: [{ ...item, staleDays: null }],
				},
			],
			people: [
				person(img, {
					counts: counts({ moved: 1 }),
					moved: [{ ...item, from: '<script>', to: img }],
					closed: [item],
					stale: [{ ...item, staleDays: 14 }],
				}),
			],
			services: [{ name: img, counts: counts({ created: 1 }) }],
		}),
		opts,
	);
	// In the closed ones, the started ones, and three lines of the person.
	expect(html.split(`${a('APP-1')} ${shown}`)).toHaveLength(6);
	expect(html).toContain('<h3>APP · &lt;img src=x&gt;</h3>');
	expect(html).toContain('<td><p>APP · &lt;img src=x&gt;</p></td>');
	expect(html).toContain(' — &lt;img src=x&gt;</p>');
	expect(html).toContain('<h2>&lt;img src=x&gt;</h2>');
	expect(html).toContain('&lt;script&gt; → &lt;img src=x&gt;');
	expect(html).toContain('<p>&lt;img src=x&gt;: заведено 1</p>');
	expect(html).not.toContain('<img');
	expect(html).not.toContain('<script');
	expect(html).not.toContain('<b>');
});

test('a quote in the address of Plane does not leave the href', () => {
	const html = pageHtml(digest, { ...opts, planeUrl: 'https://plane.example.com/"onclick="x' });
	expect(html).toContain(
		'href="https://plane.example.com/&quot;onclick=&quot;x/example-ws/browse/APP-617/"',
	);
});

test('an address that is not http gives the keys without links', () => {
	const html = pageHtml(digest, { ...opts, planeUrl: 'javascript:alert(1)//' });
	expect(html).toContain('<li><p>APP-617 task APP-617 — Anna (через токен)</p></li>');
	expect(html).not.toContain('href');
});

test('a member or a service with an empty name is shown as a question mark', () => {
	const html = pageHtml(
		digestWith({
			projects: [
				project('APP', {
					closed: [{ ...ref('APP-1'), by: { kind: 'person', name: '', token: false } }],
				}),
			],
			people: [person(' ', { counts: counts({ closed: 1 }) })],
			services: [{ name: '', counts: counts({ created: 1 }) }],
		}),
		opts,
	);
	expect(html).toContain(`${t('APP-1')} — ?</p>`);
	expect(html).toContain('<h2>?</h2>');
	expect(html).toContain('<p>?: заведено 1</p>');
});

test('an English page has no Cyrillic but the titles of the work items', () => {
	const html = pageHtml(
		{
			...digest,
			marked: false,
			projects: [
				...digest.projects,
				project('OPS', { closed: [{ ...ref('OPS-1', 'Задача'), by: { ...anna, token: true } }] }),
			],
		},
		{ ...opts, locale: 'en' },
	);
	expect(html.match(/\p{Script=Cyrillic}+/gu)).toEqual(['Задача']);
	for (const part of [
		'<h2>Summary</h2>',
		row('th', 'Project', 'Closed', 'Cancelled', 'Created', 'In progress'),
		'<p>Total</p>',
		'<h2>Closed</h2>',
		' — Anna (through a token)</p>',
		'<h2>In progress at the end of the week</h2>',
		' — no movement for 16 days</p>',
		'<p>Closed: 2 · cancelled: 1 · state changes: 4 · comments: 3 · created: 5</p>',
		'<li><p>States: ',
		'<li><p>Comments: ',
		'<p>Through a token: closed 22, cancelled 6, state changes 41, comments 57, created 11</p>',
		'<p>Assigned and without movement for 14 days or more: ',
		'<h2>Services</h2>',
		'<p>plane-hooks: state changes 31, comments 64</p>',
		'they are not told apart from the person’s own.</p>',
		'<p>Built 2026-12-28 06:00. Deleted work items are not seen; names and assignees are as of the build.</p>',
	]) {
		expect(html).toContain(part);
	}
});

describe('the days without movement take the right Russian form', () => {
	for (const [days, text] of [
		[14, '14 дней'],
		[21, '21 день'],
		[22, '22 дня'],
		[24, '24 дня'],
		[25, '25 дней'],
		[31, '31 день'],
		[111, '111 дней'],
		[112, '112 дней'],
		[114, '114 дней'],
		[121, '121 день'],
		[101, '101 день'],
		[102, '102 дня'],
		[122, '122 дня'],
	] as const) {
		test(text, () => {
			const html = pageHtml(
				digestWith({
					projects: [project('APP', { started: [{ ...ref('APP-1'), staleDays: days }] })],
				}),
				opts,
			);
			expect(html).toContain(` — без движения ${text}</p>`);
		});
	}
});

test('a week of 700 closed items keeps every link', () => {
	const closed = Array.from({ length: 700 }, (_, i) => ({ ...ref(`APP-${i + 1}`), by: anna }));
	const html = pageHtml(digestWith({ projects: [project('APP', { closed })] }), opts);
	expect(html.match(/<a href=/g)).toHaveLength(700);
	expect(html).toContain(a('APP-700'));
});

test('the time of the build is told in the zone of the tenant', () => {
	expect(pageHtml(digestWith(), { ...opts, timeZone: 'UTC' })).toContain(
		'Собрано 28.12.2026 04:00.',
	);
});

test('the title of a week names its Monday and Sunday', () => {
	expect(pageTitle(week, 'ru')).toBe('Неделя 21.12–27.12.2026');
	expect(pageTitle(week, 'en')).toBe('Week 2026-12-21 – 2026-12-27');
	const turn = weekOf('2026-12-28', 'UTC');
	expect(pageTitle(turn, 'ru')).toBe('Неделя 28.12.2026–03.01.2027');
	expect(pageTitle(turn, 'en')).toBe('Week 2026-12-28 – 2027-01-03');
});

const moduleRef = (id: string, name: string, identifier = 'APP'): ModuleRef => ({
	project: { id: `p-${identifier}`, identifier },
	id,
	name,
});
const order = (given: Partial<ModuleOrder> = {}): ModuleOrder => ({
	unfiledAfterDays: 7,
	unfiled: [],
	idle: [],
	leftovers: [],
	...given,
});
const fullOrder = order({
	unfiled: [
		{ ...ref('APP-312'), days: 56 },
		{ ...ref('WEB-88'), days: 9 },
	],
	idle: [moduleRef('m1', 'One'), moduleRef('m2', 'Two', 'WEB')],
	leftovers: [{ ...moduleRef('m3', 'Three'), open: [ref('APP-290'), ref('APP-301')] }],
});
const mod = (identifier: string, id: string, name: string) =>
	`${identifier} · <a href="https://plane.example.com/example-ws/projects/p-${identifier}/modules/${id}/">${name}</a>`;

test('the modules section stands after the started ones and before the first person', () => {
	const section = [
		'<h2>Порядок в модулях на момент сборки</h2>',
		'<h3>Без модуля дольше 7 дней: 2</h3>',
		li(`${t('APP-312')} — 56 дней`, `${t('WEB-88')} — 9 дней`),
		'<h3>Модуль открыт, а открытых задач в нём нет: 2</h3>',
		li(mod('APP', 'm1', 'One'), mod('WEB', 'm2', 'Two')),
		'<h3>Модуль закрыт, а в нём есть открытые задачи: 1</h3>',
		li(`${mod('APP', 'm3', 'Three')} — ${a('APP-290')}, ${a('APP-301')}`),
	].join('');
	const without = pageHtml(digest, opts);
	const before = `${t('WEB-14')}</p></li></ul>`;
	expect(without).toContain(`${before}<h2>Anna</h2>`);
	expect(pageHtml(digest, { ...opts, modules: fullOrder })).toBe(
		without.replace(`${before}<h2>Anna</h2>`, `${before}${section}<h2>Anna</h2>`),
	);
});

test('an empty list of the modules section is not printed', () => {
	const only = (given: Partial<ModuleOrder>) =>
		pageHtml(digestWith(), { ...opts, modules: order(given) });
	const around = (inner: string) =>
		`<h2>Итог</h2>${table(head, row('td', 'Всего', 0, 0, 0, 0))}<h2>Порядок в модулях на момент сборки</h2>${inner}${footnote}`;
	expect(only({ unfiled: fullOrder.unfiled.slice(1) })).toBe(
		around(`<h3>Без модуля дольше 7 дней: 1</h3>${li(`${t('WEB-88')} — 9 дней`)}`),
	);
	expect(only({ idle: [moduleRef('m1', 'One')] })).toBe(
		around(`<h3>Модуль открыт, а открытых задач в нём нет: 1</h3>${li(mod('APP', 'm1', 'One'))}`),
	);
	expect(only({ leftovers: fullOrder.leftovers })).toBe(
		around(
			`<h3>Модуль закрыт, а в нём есть открытые задачи: 1</h3>${li(`${mod('APP', 'm3', 'Three')} — ${a('APP-290')}, ${a('APP-301')}`)}`,
		),
	);
	expect(only({})).toBe(around('<p>Замечаний нет.</p>'));
});

test('the names of modules and of their projects are escaped, a blank one is a question mark', () => {
	const html = pageHtml(digestWith(), {
		...opts,
		modules: order({
			unfiled: [{ ...ref('APP-1', '<i>x</i>'), days: 8 }],
			idle: [moduleRef('m1', '<b>A&B</b>'), moduleRef('m2', '  ')],
			leftovers: [{ ...moduleRef('m3', '', '<i>'), open: [] }],
		}),
	});
	expect(html).toContain('/modules/m1/">&lt;b&gt;A&amp;B&lt;/b&gt;</a>');
	expect(html).toContain('/modules/m2/">?</a>');
	expect(html).toContain('&lt;i&gt; · <a href=');
	expect(html).toContain('/modules/m3/">?</a>');
	expect(html).toContain(`${a('APP-1')} &lt;i&gt;x&lt;/i&gt; — 8 дней`);
	expect(html).not.toContain('<b>');
	expect(html).not.toContain('<i>');
});

test('without a web address of Plane a module is named without a link', () => {
	const html = pageHtml(digestWith(), {
		...opts,
		planeUrl: 'javascript:alert(1)//',
		modules: order({ idle: [moduleRef('m1', '<b>')] }),
	});
	expect(html).toContain('<li><p>APP · &lt;b&gt;</p></li>');
	expect(html).not.toContain('href');
});

test('the modules section in English', () => {
	const html = pageHtml(digestWith(), {
		...opts,
		locale: 'en',
		modules: { ...fullOrder, unfiled: [{ ...ref('APP-312'), days: 1 }] },
	});
	for (const part of [
		'<h2>Modules at the time of the build</h2>',
		'<h3>In no module for more than 7 days: 1</h3>',
		' — 1 day</p>',
		'<h3>Open modules with no open work items: 2</h3>',
		'<h3>Closed modules with open work items: 1</h3>',
	]) {
		expect(html).toContain(part);
	}
	expect(
		pageHtml(digestWith(), { ...opts, locale: 'en', modules: order({ unfiledAfterDays: 1 }) }),
	).toContain('<p>Nothing to put in order.</p>');
	const one = order({ unfiledAfterDays: 1, unfiled: [{ ...ref('APP-1'), days: 2 }] });
	const short = pageHtml(digestWith(), { ...opts, locale: 'en', modules: one });
	expect(short).toContain('<h3>In no module for more than 1 day: 1</h3>');
	expect(short).toContain(' — 2 days</p>');
	expect(html.match(/\p{Script=Cyrillic}/u)).toBeNull();
});

describe('the modules section takes the right Russian form', () => {
	const unfiled = (days: number) =>
		pageHtml(digestWith(), {
			...opts,
			modules: order({ unfiledAfterDays: days, unfiled: [{ ...ref('APP-1'), days }] }),
		});
	for (const [days, than, of] of [
		[1, '1 дня', '1 день'],
		[2, '2 дней', '2 дня'],
		[5, '5 дней', '5 дней'],
		[11, '11 дней', '11 дней'],
		[12, '12 дней', '12 дней'],
		[20, '20 дней', '20 дней'],
		[21, '21 дня', '21 день'],
		[22, '22 дней', '22 дня'],
		[111, '111 дней', '111 дней'],
	] as const) {
		test(String(days), () => {
			expect(unfiled(days)).toContain(`<h3>Без модуля дольше ${than}: 1</h3>`);
			expect(unfiled(days)).toContain(` — ${of}</p>`);
		});
	}
});
