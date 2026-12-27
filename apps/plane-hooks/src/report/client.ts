// The Plane calls of the weekly report, under a token of its own.
import { installationBot } from '@alxwlw/plane-app';
import { num, optStr, path, type PlaneHttp, refIds, type Row, str } from '@alxwlw/plane-app/http';
import { isRecord } from '@alxwlw/plane-kit/record';

/** Scopes of the report's own token; the hub's are PLANE_HOOKS_SCOPES. */
export const REPORT_SCOPES: readonly string[] = [
	'projects:read',
	'projects.states:read',
	'projects.work_items:read',
	'projects.work_items.comments:read',
	'projects.work_items.activities:read',
	'workspaces.members:read',
	'wiki.pages:read',
	'wiki.pages:write',
];

/** Asked for only by a tenant whose report has the `modules` part. */
export const MODULES_SCOPE = 'projects.modules:read';

export type ReportModule = { id: string; name: string; status: string };
/** `modules`: whether the project has them switched on, null: Plane did not say. */
export type ReportProject = {
	id: string;
	identifier: string;
	name: string;
	modules: boolean | null;
};
export type ReportState = { id: string; name: string; group: string };
export type ReportMember = { id: string; name: string; bot: boolean };
/** Who did it, null: nobody is named; and through what, null: the interface, or a Plane that did not mark it yet. */
export type By = { actor: string | null; via: { kind: string; name: string | null } | null };
export type ReportItem = {
	id: string;
	key: string;
	name: string;
	projectId: string;
	stateId: string;
	assignees: string[];
	createdAt: string;
	created: By;
	lastActivityAt: string | null;
};
/** One record of the history. `state`: the ids a change of state went between, null: an unknown one. */
export type HistoryRecord = {
	at: string;
	by: By;
	state: { from: string | null; to: string | null } | null;
};
export type ItemComment = { at: string; by: By };
/** `members`: as Plane lists them; a whole list of a private collection holds its owner. */
export type ReportCollection = { private: boolean; owner: string; members: string[] };
export type NewPage = { title: string; html: string; collection: string; externalId: string };

export interface ReportPlane {
	/** app_bot of the installation. */
	botId(): Promise<string>;
	/** Without the archived projects. */
	projects(): Promise<ReportProject[]>;
	states(projectId: string): Promise<ReportState[]>;
	members(): Promise<ReportMember[]>;
	/** Archived work items included. */
	items(project: ReportProject): Promise<ReportItem[]>;
	history(projectId: string, itemId: string): Promise<HistoryRecord[]>;
	comments(projectId: string, itemId: string): Promise<ItemComment[]>;
	/** Without the archived ones. */
	modules(projectId: string): Promise<ReportModule[]>;
	/** Ids of its work items, without the archived ones. */
	moduleItems(projectId: string, moduleId: string): Promise<string[]>;
	/** null: Plane does not show the collection (403 or 404). */
	collection(id: string): Promise<ReportCollection | null>;
	/** Archived pages included. */
	findPages(collection: string, title: string): Promise<Array<{ id: string; archived: boolean }>>;
	/** Locked, in the collection, with `external_source: 'plane-hooks'`. */
	createPage(page: NewPage): Promise<{ id: string }>;
}

/** What a list of work items is asked for. */
const ITEM_FIELDS =
	'id,sequence_id,name,state,assignees,created_at,created_by,created_via,last_activity_at';
const SOURCE = 'plane-hooks';
/** Rows of a page: what `listAll` of `planeHttp` asks for when not told otherwise. */
const PAGE_ROWS = 100;

/** A null is an answer: Plane names nobody, or no state. A field that is missing is still an error. */
const strOrNull = (row: Row, key: string): string | null =>
	row[key] === null ? null : str(row, key);

function by(row: Row, actor: string): By {
	const via = row.created_via;
	return {
		actor: strOrNull(row, actor),
		via: isRecord(via) ? { kind: str(via, 'kind'), name: optStr(via, 'name') } : null,
	};
}

function memberName(row: Row): string {
	const full = [optStr(row, 'first_name'), optStr(row, 'last_name')].filter(Boolean).join(' ');
	return optStr(row, 'display_name') ?? (full || str(row, 'id'));
}

export class ReportClient implements ReportPlane {
	readonly #http: PlaneHttp;
	readonly #bot: () => Promise<string>;

	constructor(http: PlaneHttp, appInstallationId: string) {
		this.#http = http;
		this.#bot = installationBot(http, appInstallationId);
	}

	botId(): Promise<string> {
		return this.#bot();
	}

	async projects(): Promise<ReportProject[]> {
		const rows = await this.#http.listAll(path`/projects/`);
		return rows
			.filter((row) => optStr(row, 'archived_at') === null)
			.map((row) => ({
				id: str(row, 'id'),
				identifier: str(row, 'identifier'),
				name: str(row, 'name'),
				modules: typeof row.module_view === 'boolean' ? row.module_view : null,
			}));
	}

	async states(projectId: string): Promise<ReportState[]> {
		const rows = await this.#http.listAll(path`/projects/${projectId}/states/`);
		return rows.map((row) => ({
			id: str(row, 'id'),
			name: str(row, 'name'),
			group: str(row, 'group'),
		}));
	}

	async members(): Promise<ReportMember[]> {
		const rows = await this.#http.listAll(path`/members/`);
		return rows.map((row) => ({
			id: str(row, 'id'),
			name: memberName(row),
			bot: row.is_bot === true,
		}));
	}

	async items(project: ReportProject): Promise<ReportItem[]> {
		const query = { fields: ITEM_FIELDS };
		const open = path`/projects/${project.id}/work-items/`;
		const first = await this.#http.listAll(open, query);
		const archived = await this.#http.listAll(
			path`/projects/${project.id}/archived-work-items/`,
			query,
		);
		// Plane pages by offset: an item that leaves the open list while it is read shifts the others, and one of them is
		// not seen at all. So the open list is read twice: what the first read lost the second one has. A later read stands
		// over an earlier one.
		const again = await this.#http.listAll(open, query);
		const rows = new Map([...first, ...archived, ...again].map((row) => [str(row, 'id'), row]));
		return [...rows.values()].map((row) => ({
			id: str(row, 'id'),
			key: `${project.identifier}-${num(row, 'sequence_id')}`,
			name: str(row, 'name'),
			projectId: project.id,
			stateId: str(row, 'state'),
			assignees: refIds(row, 'assignees'),
			createdAt: str(row, 'created_at'),
			created: by(row, 'created_by'),
			lastActivityAt: optStr(row, 'last_activity_at'),
		}));
	}

	async history(projectId: string, itemId: string): Promise<HistoryRecord[]> {
		const rows = await this.#http.listAll(
			path`/projects/${projectId}/work-items/${itemId}/activities/`,
		);
		return rows.map((row) => ({
			at: str(row, 'created_at'),
			by: by(row, 'actor'),
			state:
				row.field === 'state'
					? {
							from: strOrNull(row, 'old_identifier'),
							to: strOrNull(row, 'new_identifier'),
						}
					: null,
		}));
	}

	async comments(projectId: string, itemId: string): Promise<ItemComment[]> {
		const rows = await this.#http.listAll(
			path`/projects/${projectId}/work-items/${itemId}/comments/`,
		);
		return rows.map((row) => ({ at: str(row, 'created_at'), by: by(row, 'actor') }));
	}

	async modules(projectId: string): Promise<ReportModule[]> {
		const rows = await this.#http.listAll(path`/projects/${projectId}/modules/`);
		return rows.map((row) => ({
			id: str(row, 'id'),
			name: str(row, 'name'),
			status: str(row, 'status'),
		}));
	}

	async moduleItems(projectId: string, moduleId: string): Promise<string[]> {
		const list = path`/projects/${projectId}/modules/${moduleId}/module-issues/`;
		const read = async () => (await this.#http.listAll(list)).map((row) => str(row, 'id'));
		const first = await read();
		if (first.length < PAGE_ROWS) return first;
		// Offset pages, as of the work items (see `items`): one that leaves the module between two pages hides another.
		// A first read as long as a page may have had a second page, so it is read again. Not `>`: 101 with one lost give 100.
		return [...new Set([...first, ...(await read())])];
	}

	async collection(id: string): Promise<ReportCollection | null> {
		const { status, body } = await this.#http.request('GET', path`/collections/${id}/`, {
			// The key of a person is told 403 for an unknown collection, a bot outside a private one 404.
			allowed: [403, 404],
		});
		if (status === 403 || status === 404) return null;
		// Recorded: 0 is a public collection, 1 a private one. A value nobody has seen is not taken for a private one:
		// the page of the week is written into a private collection only.
		const isPrivate = num(body, 'access') === 1;
		const owner = str(body, 'owned_by_id');
		const members = await this.#http.listAll(path`/collections/${id}/members/`);
		return { private: isPrivate, owner, members: members.map((row) => str(row, 'member')) };
	}

	async findPages(
		collection: string,
		title: string,
	): Promise<Array<{ id: string; archived: boolean }>> {
		// The list of a collection leaves the archived pages out, and no list shows an external_id.
		const rows = await this.#http.listAll(path`/pages/`);
		return rows
			.filter((row) => {
				// Read as absent, it would hide the page of the week and file it again at every try.
				if (!('collection_id' in row)) throw new Error('Plane response: no field "collection_id"');
				return row.collection_id === collection && row.name === title;
			})
			.map((row) => ({ id: str(row, 'id'), archived: optStr(row, 'archived_at') !== null }));
	}

	async createPage(page: NewPage): Promise<{ id: string }> {
		const { body } = await this.#http.request('POST', path`/pages/`, {
			body: {
				name: page.title,
				description_html: page.html,
				collection_id: page.collection,
				is_locked: true,
				external_source: SOURCE,
				external_id: page.externalId,
			},
		});
		return { id: str(body, 'id') };
	}
}
