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

export type ReportProject = { id: string; identifier: string; name: string };
export type ReportState = { id: string; name: string; group: string };
export type ReportMember = { id: string; name: string; bot: boolean };
/** Who did it and through what; null: the interface, or a Plane that did not mark it yet. */
export type By = { actor: string; via: { kind: string; name: string | null } | null };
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
/** One record of the history. `state`: the ids a change of state went between. */
export type HistoryRecord = { at: string; by: By; state: { from: string; to: string } | null };
export type ItemComment = { at: string; by: By };
export type ReportCollection = {
	private: boolean;
	/** Everyone who has the collection, its owner included, each once. */
	members: string[];
};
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

function by(row: Row, actor: string): By {
	const via = row.created_via;
	return {
		actor: str(row, actor),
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
		const open = await this.#http.listAll(path`/projects/${project.id}/work-items/`, query);
		const archived = await this.#http.listAll(
			path`/projects/${project.id}/archived-work-items/`,
			query,
		);
		// An item archived between the two reads is in both lists: the archived row, read later, stands.
		const rows = new Map([...open, ...archived].map((row) => [str(row, 'id'), row]));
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
					? { from: str(row, 'old_identifier'), to: str(row, 'new_identifier') }
					: null,
		}));
	}

	async comments(projectId: string, itemId: string): Promise<ItemComment[]> {
		const rows = await this.#http.listAll(
			path`/projects/${projectId}/work-items/${itemId}/comments/`,
		);
		return rows.map((row) => ({ at: str(row, 'created_at'), by: by(row, 'actor') }));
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
		// Plane does not list the owner among the members of every collection.
		const owner = str(body, 'owned_by_id');
		const members = await this.#http.listAll(path`/collections/${id}/members/`);
		const all = new Set([owner, ...members.map((row) => str(row, 'member'))]);
		return { private: isPrivate, members: [...all] };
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
