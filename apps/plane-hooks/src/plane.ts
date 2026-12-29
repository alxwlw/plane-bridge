import {
	num,
	optStr,
	path,
	PlaneApiError,
	type PlaneHttp,
	str,
	type Upsert,
} from '@alxwlw/plane-app/http';

export type Priority = 'urgent' | 'high' | 'medium' | 'low' | 'none';

export type NewWorkItem = {
	name: string;
	description_html: string;
	priority: Priority;
	labels: string[];
	external_id: string;
	external_source: string;
};

export type NewComment = {
	comment_html: string;
	external_id: string;
	external_source: string;
};

export type NewRelease = {
	name: string;
	status: 'released';
	/** YYYY-MM-DD — what the Plane UI labels "Target date". */
	release_date: string;
	external_source: string;
	external_id: string;
};

/** `sequenceId` is the number in the key (`ENG-12` → 12). */
export type WorkItemRef = { id: string; project: string; state: string; sequenceId: number };
export type CommentSummary = {
	id: string;
	external_id: string | null;
	external_source: string | null;
	/** The comment text as Plane stores it; null when the list row carries none. */
	comment_html: string | null;
	created_at: string;
};
export type StateSummary = {
	id: string;
	name: string;
	group: string;
	sequence: number;
	default: boolean;
};
export type ProjectSummary = { id: string; identifier: string };
export type LinkSummary = { id: string; url: string };

/** Scopes of the "plane-hooks" Plane App registration that every tenant grants. */
export const PLANE_HOOKS_SCOPES: readonly string[] = [
	'projects:read',
	'projects.work_items:read',
	'projects.work_items:write',
	'projects.work_items.comments:read',
	'projects.work_items.comments:write',
	'projects.work_items.links:read',
	'projects.work_items.links:write',
	'projects.states:read',
	'projects.labels:read',
	'projects.labels:write',
];

/**
 * Scopes of the releases' own token. Plane refuses the whole token when the app was not granted one of its scopes, and an
 * app registered before Plane v4.2 has none of these: apart, they cost such a tenant its releases and nothing else.
 */
export const RELEASE_SCOPES: readonly string[] = [
	'releases:read',
	'releases:write',
	'releases.work_items:write',
];

export type LabelSummary = { id: string; name: string };

/**
 * The Plane calls plane-hooks makes, verified by
 * scripts/probe-plane.ts. Project-scoped calls take the project id explicitly.
 * Releases are workspace-level: no project id.
 */
export interface PlaneApi {
	createWorkItem(projectId: string, item: NewWorkItem): Promise<Upsert>;
	findWorkItemByExternalId(
		projectId: string,
		source: string,
		externalId: string,
	): Promise<{ id: string } | null>;
	/** Plane hides an archived item from this read: 404. */
	getWorkItem(projectId: string, workItemId: string): Promise<WorkItemRef>;
	/** Plane answers 400 unless the item's state group is completed/cancelled. plane-hooks itself never archives. */
	archiveWorkItem(projectId: string, workItemId: string): Promise<void>;
	/** Plane answers 404 when the item is not archived. */
	unarchiveWorkItem(projectId: string, workItemId: string): Promise<void>;
	/** False for an id Plane does not know at all. */
	isWorkItemArchived(projectId: string, workItemId: string): Promise<boolean>;
	setWorkItemState(projectId: string, workItemId: string, stateId: string): Promise<void>;
	/**
	 * 409 → { created: false, id of the existing comment }. Plane keeps external_source + external_id unique across the
	 * project, so the existing comment may sit on another work item, and then nothing is written to this one.
	 */
	createComment(projectId: string, workItemId: string, comment: NewComment): Promise<Upsert>;
	listComments(projectId: string, workItemId: string): Promise<CommentSummary[]>;
	updateComment(
		projectId: string,
		workItemId: string,
		commentId: string,
		html: string,
	): Promise<void>;
	listLinks(projectId: string, workItemId: string): Promise<LinkSummary[]>;
	/** A duplicate URL (Plane answers 400 and the URL is already listed) is 'exists'; any other 400 throws. */
	createLink(
		projectId: string,
		workItemId: string,
		link: { url: string; title: string },
	): Promise<'created' | 'exists'>;
	listProjects(): Promise<ProjectSummary[]>;
	/** `key` is `OPS-12`; null when Plane answers 404. */
	getWorkItemByKey(key: string): Promise<WorkItemRef | null>;
	listStates(projectId: string): Promise<StateSummary[]>;
	listLabels(projectId: string): Promise<LabelSummary[]>;
	createLabel(projectId: string, name: string): Promise<LabelSummary>;
	/** Workspace-level. The list documents no external_id filter, so this scans every page. */
	findReleaseByExternalId(source: string, externalId: string): Promise<{ id: string } | null>;
	createRelease(release: NewRelease): Promise<Upsert>;
	updateReleaseChangelog(releaseId: string, html: string): Promise<void>;
	/** 0 ids — no request; more than RELEASE_ITEMS_MAX — RangeError before any request. */
	addReleaseWorkItems(releaseId: string, workItemIds: readonly string[]): Promise<void>;
}

const LABEL_COLOR = '#d9534f';
/** Plane takes at most this many work item ids in one attach call. */
export const RELEASE_ITEMS_MAX = 100;

export class PlaneClient implements PlaneApi {
	readonly #http: PlaneHttp;
	readonly #releases: PlaneHttp;

	/** `releases`: the calls to releases, under a token with RELEASE_SCOPES. */
	constructor(http: PlaneHttp, releases: PlaneHttp = http) {
		this.#http = http;
		this.#releases = releases;
	}

	createWorkItem(projectId: string, item: NewWorkItem): Promise<Upsert> {
		return this.#http.upsert(path`/projects/${projectId}/work-items/`, item);
	}

	async findWorkItemByExternalId(
		projectId: string,
		source: string,
		externalId: string,
	): Promise<{ id: string } | null> {
		const res = await this.#http.request('GET', path`/projects/${projectId}/work-items/`, {
			query: { external_id: externalId, external_source: source },
			allowed: [404],
		});
		return res.status === 404 ? null : { id: str(res.body, 'id') };
	}

	async getWorkItem(projectId: string, workItemId: string): Promise<WorkItemRef> {
		const res = await this.#http.request(
			'GET',
			path`/projects/${projectId}/work-items/${workItemId}/`,
		);
		return workItemRef(res.body);
	}

	async archiveWorkItem(projectId: string, workItemId: string): Promise<void> {
		await this.#http.request(
			'POST',
			path`/projects/${projectId}/work-items/${workItemId}/archive/`,
		);
	}

	async unarchiveWorkItem(projectId: string, workItemId: string): Promise<void> {
		await this.#http.request(
			'DELETE',
			path`/projects/${projectId}/work-items/${workItemId}/unarchive/`,
		);
	}

	/**
	 * The detail read answers 404 for an archived item, and /archived-work-items/{id}/ answers 404
	 * even for one: only the archived list names it. So the list is scanned on a 404 only, and a
	 * project with more than 50 pages of archived items throws here.
	 */
	async isWorkItemArchived(projectId: string, workItemId: string): Promise<boolean> {
		const res = await this.#http.request(
			'GET',
			path`/projects/${projectId}/work-items/${workItemId}/`,
			{ allowed: [404] },
		);
		if (res.status !== 404) return false;
		const archived = await this.#http.listAll(path`/projects/${projectId}/archived-work-items/`);
		return archived.some((row) => row.id === workItemId);
	}

	async setWorkItemState(projectId: string, workItemId: string, stateId: string): Promise<void> {
		await this.#http.request('PATCH', path`/projects/${projectId}/work-items/${workItemId}/`, {
			body: { state: stateId },
		});
	}

	createComment(projectId: string, workItemId: string, comment: NewComment): Promise<Upsert> {
		return this.#http.upsert(
			path`/projects/${projectId}/work-items/${workItemId}/comments/`,
			comment,
		);
	}

	async listComments(projectId: string, workItemId: string): Promise<CommentSummary[]> {
		const rows = await this.#http.listAll(
			path`/projects/${projectId}/work-items/${workItemId}/comments/`,
		);
		return rows.map((row) => ({
			id: str(row, 'id'),
			external_id: optStr(row, 'external_id'),
			external_source: optStr(row, 'external_source'),
			comment_html: optStr(row, 'comment_html'),
			created_at: str(row, 'created_at'),
		}));
	}

	async updateComment(
		projectId: string,
		workItemId: string,
		commentId: string,
		html: string,
	): Promise<void> {
		await this.#http.request(
			'PATCH',
			path`/projects/${projectId}/work-items/${workItemId}/comments/${commentId}/`,
			{ body: { comment_html: html } },
		);
	}

	async listLinks(projectId: string, workItemId: string): Promise<LinkSummary[]> {
		const rows = await this.#http.listAll(
			path`/projects/${projectId}/work-items/${workItemId}/links/`,
		);
		return rows.map((row) => ({ id: str(row, 'id'), url: str(row, 'url') }));
	}

	async createLink(
		projectId: string,
		workItemId: string,
		link: { url: string; title: string },
	): Promise<'created' | 'exists'> {
		const links = path`/projects/${projectId}/work-items/${workItemId}/links/`;
		const res = await this.#http.request('POST', links, { body: link, allowed: [400] });
		if (res.status !== 400) return 'created';
		// Plane answers 400 for a URL the work item already has, and for anything else it dislikes.
		const rows = await this.#http.listAll(links);
		if (rows.some((row) => row.url === link.url)) return 'exists';
		throw new PlaneApiError(400, 'POST', links);
	}

	async listProjects(): Promise<ProjectSummary[]> {
		return (await this.#http.listAll(path`/projects/`)).map((row) => ({
			id: str(row, 'id'),
			identifier: str(row, 'identifier'),
		}));
	}

	async getWorkItemByKey(key: string): Promise<WorkItemRef | null> {
		const res = await this.#http.request('GET', path`/work-items/${key}/`, { allowed: [404] });
		return res.status === 404 ? null : workItemRef(res.body);
	}

	async listStates(projectId: string): Promise<StateSummary[]> {
		return (await this.#http.listAll(path`/projects/${projectId}/states/`)).map((row) => ({
			id: str(row, 'id'),
			name: str(row, 'name'),
			group: str(row, 'group'),
			sequence: num(row, 'sequence'),
			default: row.default === true,
		}));
	}

	async listLabels(projectId: string): Promise<LabelSummary[]> {
		return (await this.#http.listAll(path`/projects/${projectId}/labels/`)).map((row) => ({
			id: str(row, 'id'),
			name: str(row, 'name'),
		}));
	}

	async createLabel(projectId: string, name: string): Promise<LabelSummary> {
		const res = await this.#http.request('POST', path`/projects/${projectId}/labels/`, {
			body: { name, color: LABEL_COLOR },
		});
		return { id: str(res.body, 'id'), name: str(res.body, 'name') };
	}

	async findReleaseByExternalId(
		source: string,
		externalId: string,
	): Promise<{ id: string } | null> {
		const found = (await this.#releases.listAll(path`/releases/`)).find(
			(row) => row.external_source === source && row.external_id === externalId,
		);
		return found ? { id: str(found, 'id') } : null;
	}

	createRelease(release: NewRelease): Promise<Upsert> {
		return this.#releases.upsert(path`/releases/`, release);
	}

	async updateReleaseChangelog(releaseId: string, html: string): Promise<void> {
		await this.#releases.request('PATCH', path`/releases/${releaseId}/changelog/`, {
			body: { description_html: html },
		});
	}

	async addReleaseWorkItems(releaseId: string, workItemIds: readonly string[]): Promise<void> {
		if (workItemIds.length === 0) return;
		if (workItemIds.length > RELEASE_ITEMS_MAX) {
			throw new RangeError(
				`at most ${RELEASE_ITEMS_MAX} work items per attach call, got ${workItemIds.length}`,
			);
		}
		await this.#releases.request('POST', path`/releases/${releaseId}/work-items/`, {
			body: { work_item_ids: workItemIds },
		});
	}
}

function workItemRef(value: unknown): WorkItemRef {
	return {
		id: str(value, 'id'),
		project: str(value, 'project'),
		state: str(value, 'state'),
		sequenceId: num(value, 'sequence_id'),
	};
}
