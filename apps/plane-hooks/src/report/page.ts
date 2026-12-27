/// <reference lib="esnext.temporal" />
// The title and the HTML of the weekly page. Only the markup the editor of Plane was seen to keep.
import { esc, link, p } from '@alxwlw/plane-kit/html';
import { moduleUrl, workItemUrl } from '@alxwlw/plane-kit/links';
import type { Locale } from '@alxwlw/plane-kit/locale';

import { type Messages, messages } from '../i18n.ts';
import type { Counts, Digest, Doer, ItemRef, PersonDigest, ProjectDigest } from './digest.ts';
import type { ModuleOrder, ModuleRef } from './modules.ts';
import type { Week } from './week.ts';

/** The same for every build of a week: the page is also found by it. */
export function pageTitle(week: Week, locale: Locale): string {
	const sunday = Temporal.PlainDate.from(week.monday).add({ days: 6 }).toString();
	return messages(locale).reportTitle(week.monday, sunday);
}

type Page = {
	m: Messages;
	/** The key of the item as a link to it. */
	key: (ref: ItemRef) => string;
	/** The key and the name. */
	item: (ref: ItemRef) => string;
	/** The project and the name of the module as a link to it. */
	module: (ref: ModuleRef) => string;
};

const h2 = (text: string) => `<h2>${esc(text)}</h2>`;
const list = (rows: readonly string[]) =>
	`<ul>${rows.map((row) => `<li>${p(row)}</li>`).join('')}</ul>`;
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** A member of Plane may have no name. */
const named = (name: string) => esc(name.trim() || '?');
const projectName = (project: ProjectDigest) => `${esc(project.identifier)} · ${esc(project.name)}`;

function totals({ m }: Page, projects: readonly ProjectDigest[]): string {
	const row = (tag: 'th' | 'td', cells: ReadonlyArray<string | number>) =>
		`<tr>${cells.map((cell) => `<${tag}>${p(String(cell))}</${tag}>`).join('')}</tr>`;
	const columns: ReadonlyArray<(project: ProjectDigest) => number> = [
		(project) => project.closed.length,
		(project) => project.cancelled,
		(project) => project.created,
		(project) => project.started.length,
	];
	const rows = projects.map((project) => ({
		name: projectName(project),
		numbers: columns.map((of) => of(project)),
	}));
	const sum = columns.map((of) => projects.reduce((total, project) => total + of(project), 0));
	const body = [
		row('th', [
			m.reportProject,
			m.reportClosed,
			m.reportCancelled,
			m.reportCreated,
			m.reportStarted,
		]),
		...rows
			.filter((r) => r.numbers.some((n) => n > 0))
			.map((r) => row('td', [r.name, ...r.numbers])),
		row('td', [m.reportTotal, ...sum]),
	];
	return `${h2(m.reportSummary)}<table><tbody>${body.join('')}</tbody></table>`;
}

function doer({ m }: Page, by: Doer): string {
	const token = by.kind === 'person' && by.token ? ` (${m.reportToken})` : '';
	return `${named(by.name)}${token}`;
}

function closedOnes(
	page: Page,
	projects: readonly ProjectDigest[],
	incidentProject: string | null,
): string {
	const parts = projects
		.filter((project) => project.identifier !== incidentProject && project.closed.length > 0)
		.map(
			(project) =>
				`<h3>${projectName(project)}</h3>${list(
					project.closed.map((ref) => `${page.item(ref)} — ${doer(page, ref.by)}`),
				)}`,
		);
	return parts.length > 0 ? `${h2(page.m.reportClosed)}${parts.join('')}` : '';
}

function startedOnes(page: Page, projects: readonly ProjectDigest[]): string {
	const rows = projects
		.flatMap((project) => project.started)
		.map((ref) => {
			const stale = ref.staleDays === null ? '' : ` — ${page.m.reportStale(ref.staleDays)}`;
			return `${page.item(ref)}${stale}`;
		});
	return rows.length > 0 ? `${h2(page.m.reportStartedAtEnd)}${list(rows)}` : '';
}

function moduleOnes(page: Page, order: ModuleOrder | null): string {
	if (!order) return '';
	const { m } = page;
	const lists: ReadonlyArray<[string, string[]]> = [
		[
			m.reportUnfiled(order.unfiledAfterDays, order.unfiled.length),
			order.unfiled.map((ref) => `${page.item(ref)} — ${m.reportDays(ref.days)}`),
		],
		[m.reportIdle(order.idle.length), order.idle.map(page.module)],
		[
			m.reportLeftovers(order.leftovers.length),
			order.leftovers.map((ref) => `${page.module(ref)} — ${ref.open.map(page.key).join(', ')}`),
		],
	];
	const parts = lists
		.filter(([, rows]) => rows.length > 0)
		.map(([title, rows]) => `<h3>${esc(title)}</h3>${list(rows)}`);
	return `${h2(m.reportModules)}${parts.join('') || p(m.reportModulesClean)}`;
}

/** "closed 2", "comments 3": the kinds that happened, in one order. */
function numbers(m: Messages, counts: Counts, between: string): string[] {
	const words: ReadonlyArray<[string, number]> = [
		[m.reportClosedCount, counts.closed],
		[m.reportCancelledCount, counts.cancelled],
		[m.reportMovedCount, counts.moved],
		[m.reportCommentedCount, counts.commented],
		[m.reportCreatedCount, counts.created],
	];
	return words.filter(([, n]) => n > 0).map(([word, n]) => `${word}${between}${n}`);
}

function personPart(page: Page, person: PersonDigest): string {
	const { m, key, item } = page;
	const own = numbers(m, person.counts, ': ');
	const token = numbers(m, person.token, ' ');
	const lists: ReadonlyArray<[string, string[]]> = [
		[m.reportClosed, person.closed.map(item)],
		[m.reportCancelled, person.cancelled.map(item)],
		[m.reportStates, person.moved.map((ref) => `${item(ref)} ${esc(ref.from)} → ${esc(ref.to)}`)],
		[m.reportComments, person.commented.map(key)],
		[m.reportCreated, person.created.map(item)],
	];
	const rows = lists
		.filter(([, items]) => items.length > 0)
		.map(([label, items]) => `${label}: ${items.join(' · ')}`);
	return [
		`<h2>${named(person.name)}</h2>`,
		own.length > 0 ? p(capital(own.join(' · '))) : '',
		rows.length > 0 ? list(rows) : '',
		token.length > 0 ? p(`${capital(m.reportToken)}: ${token.join(', ')}`) : '',
		person.stale.length > 0
			? p(`${m.reportStaleAssigned}: ${person.stale.map(item).join(' · ')}`)
			: '',
	].join('');
}

function serviceOnes({ m }: Page, services: Digest['services']): string {
	const rows = services.map(({ name, counts }) =>
		p(`${named(name)}: ${numbers(m, counts, ' ').join(', ')}`),
	);
	return rows.length > 0 ? `${h2(m.reportServices)}${rows.join('')}` : '';
}

export function pageHtml(
	digest: Digest,
	opts: {
		planeUrl: string;
		workspace: string;
		locale: Locale;
		timeZone: string;
		/** ms; the time of the build in the last line, in the zone of the tenant. */
		builtAt: number;
		/** Identifier of the project whose closed items are counted, not listed. */
		incidentProject: string | null;
		/** null: the report of the tenant has no modules part. */
		modules: ModuleOrder | null;
	},
): string {
	const m = messages(opts.locale);
	const key = (ref: ItemRef) =>
		link(workItemUrl(opts.planeUrl, opts.workspace, ref.key), ref.key) ?? esc(ref.key);
	const module = ({ project, id, name }: ModuleRef) => {
		const shown = name.trim() || '?';
		const url = moduleUrl(opts.planeUrl, opts.workspace, project.id, id);
		return `${esc(project.identifier)} · ${link(url, shown) ?? esc(shown)}`;
	};
	const page: Page = { m, key, item: (ref) => `${key(ref)} ${esc(ref.name)}`, module };
	const builtAt = Temporal.Instant.fromEpochMilliseconds(opts.builtAt)
		.toZonedDateTimeISO(opts.timeZone)
		.toPlainDateTime()
		.toString({ smallestUnit: 'minute' })
		.replace('T', ' ');
	return [
		totals(page, digest.projects),
		closedOnes(page, digest.projects, opts.incidentProject),
		startedOnes(page, digest.projects),
		moduleOnes(page, opts.modules),
		...digest.people.map((person) => personPart(page, person)),
		serviceOnes(page, digest.services),
		digest.marked ? '' : p(m.reportUnmarked),
		p(m.reportFootnote(builtAt)),
	].join('');
}
