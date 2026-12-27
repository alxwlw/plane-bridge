// The one page of a week: found, or built and created. The only write of the report is that creation.
import { buildReport, readAgain, type ReportDeps } from './collect.ts';
import { pageTitle } from './page.ts';
import type { Week } from './week.ts';

type RefusalReason =
	| 'collection_missing'
	| 'collection_open'
	| 'collection_members'
	| 'collection_readers';

/** Why no page was made; the message has no names. */
export class ReportRefused extends Error {
	override name = 'ReportRefused';

	constructor(readonly reason: RefusalReason) {
		super(`report refused: ${reason}`);
	}
}

/** The guard against a leak: a private collection that nobody but the readers and our bot has. */
async function guard(deps: ReportDeps): Promise<void> {
	const { plane } = deps;
	const { collection: id, readers } = deps.tenant.weeklyReport;
	const collection = await readAgain(deps, () => plane.collection(id));
	if (collection === null) throw new ReportRefused('collection_missing');
	if (!collection.private) throw new ReportRefused('collection_open');
	// Plane lists the owner of a private collection: a list without it is not the whole list.
	if (!collection.members.includes(collection.owner)) throw new ReportRefused('collection_members');
	const bot = await readAgain(deps, () => plane.botId());
	const allowed = new Set([...readers, bot]);
	if (!collection.members.every((member) => allowed.has(member)))
		throw new ReportRefused('collection_readers');
}

/** Finds the page of the week or builds and creates it. `over`: an archived page does not count as one. */
export async function publishReport(
	deps: ReportDeps,
	week: Week,
	opts: { over?: boolean } = {},
): Promise<{ kind: 'created' | 'exists'; pageId: string; items: number | null }> {
	const { plane, tenant } = deps;
	const { collection } = tenant.weeklyReport;
	// Plane keeps no second page of an external_id out: this search is the only guard.
	const title = pageTitle(week, tenant.locale);
	const find = async () => {
		const pages = await readAgain(deps, () => plane.findPages(collection, title));
		const page = pages.find((one) => !(opts.over && one.archived));
		return page && ({ kind: 'exists', pageId: page.id, items: null } as const);
	};
	const before = await find();
	if (before) return before;

	// Before the build, so that a refusal costs two reads; and again after it, for the build takes minutes.
	await guard(deps);
	const built = await buildReport(deps, week);
	// The command may have filed the week while this one was built.
	const meanwhile = await find();
	if (meanwhile) return meanwhile;
	// The guard is the last read before the write.
	await guard(deps);
	// Not repeated: the answer may be lost and the page made. The next call looks for it first.
	const { id } = await plane.createPage({
		title: built.title,
		html: built.html,
		collection,
		externalId: `weekly-report:${week.monday}`,
	});
	return { kind: 'created', pageId: id, items: built.items };
}
