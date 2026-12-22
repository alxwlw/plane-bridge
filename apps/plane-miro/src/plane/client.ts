import { installationBot } from '@alxwlw/plane-app';
import {
	isRow,
	num,
	optStr,
	path,
	PlaneApiError,
	type PlaneHttp,
	str,
	type Upsert,
} from '@alxwlw/plane-app/http';

/** archived: `archived_at` is set — GET /projects/ under the bot token returns archived projects too (probe 2026-10-26). */
export type ProjectSummary = { id: string; identifier: string; name: string; archived: boolean };
export type StateSummary = { id: string; name: string; group: string };
export type MemberSummary = { id: string; displayName: string; avatarUrl: string | null };
export type WorkItem = {
	id: string;
	projectId: string;
	sequenceId: number;
	name: string;
	stateId: string;
	assignees: string[];
	descriptionHtml: string | null;
};
export type SearchHit = { id: string; projectId: string; key: string; name: string };
export type NewWorkItem = {
	name: string;
	description_html: string;
	external_id: string;
	external_source: string;
};
export type NewComment = { comment_html: string; external_id: string; external_source: string };

export interface PlaneApi {
	/** GET /auth/o/app-installation/?id= → app_bot (one per installation). Memoised on success. */
	botUserId(): Promise<string>;
	listProjects(): Promise<ProjectSummary[]>;
	listStates(projectId: string): Promise<StateSummary[]>;
	listMembers(): Promise<MemberSummary[]>;
	/**
	 * 404 → null: the work item is gone, or archived / draft / in triage, which Plane hides from this read.
	 * The 409 of createWorkItem can still name such an item.
	 */
	getWorkItem(projectId: string, workItemId: string): Promise<WorkItem | null>;
	/** `LAB-40`; 404 → null. */
	getWorkItemByKey(key: string): Promise<WorkItem | null>;
	/**
	 * GET /work-items/search/?search=<q> → {issues: [{id, name, sequence_id, project__identifier, project_id, …}]};
	 * key = `${project__identifier}-${sequence_id}`. A key-shaped q also matches other projects' same number (probe).
	 */
	searchWorkItems(query: string): Promise<SearchHit[]>;
	/** 409 → { created: false, id of the existing item }. */
	createWorkItem(projectId: string, item: NewWorkItem): Promise<Upsert>;
	/** PATCH /projects/{p}/work-items/{w}/ {description_html}. */
	updateDescription(projectId: string, workItemId: string, html: string): Promise<void>;
	/**
	 * The comment that carries any of `externalIds`; scans every page of this work item's comments. null does not mean
	 * the ids are free in the project: see createComment.
	 */
	findCommentByExternalId(
		projectId: string,
		workItemId: string,
		source: string,
		externalIds: readonly string[],
	): Promise<{ id: string } | null>;
	/**
	 * 409 → { created: false, id of the existing comment }. Plane keeps external_source + external_id unique across the
	 * project, so the existing comment may sit on another work item, and then nothing is written to this one: the
	 * external_id must name the work item (`commentIds` of plane-kit).
	 */
	createComment(projectId: string, workItemId: string, comment: NewComment): Promise<Upsert>;
	/** POST …/links/ {url, title}; 400 with the url already in GET …/links/ → 'exists', any other 400 throws. */
	createLink(
		projectId: string,
		workItemId: string,
		link: { url: string; title: string },
	): Promise<'created' | 'exists'>;
}

export class PlaneClient implements PlaneApi {
	readonly #http: PlaneHttp;
	readonly #botUserId: () => Promise<string>;

	constructor(http: PlaneHttp, appInstallationId: string) {
		this.#http = http;
		this.#botUserId = installationBot(http, appInstallationId);
	}

	botUserId(): Promise<string> {
		return this.#botUserId();
	}

	async listProjects(): Promise<ProjectSummary[]> {
		return (await this.#http.listAll(path`/projects/`)).map((row) => ({
			id: str(row, 'id'),
			identifier: str(row, 'identifier'),
			name: str(row, 'name'),
			archived: row.archived_at !== null && row.archived_at !== undefined,
		}));
	}

	async listStates(projectId: string): Promise<StateSummary[]> {
		return (await this.#http.listAll(path`/projects/${projectId}/states/`)).map((row) => ({
			id: str(row, 'id'),
			name: str(row, 'name'),
			group: str(row, 'group'),
		}));
	}

	async listMembers(): Promise<MemberSummary[]> {
		return (await this.#http.listAll(path`/members/`)).map((row) => ({
			id: str(row, 'id'),
			displayName: str(row, 'display_name'),
			avatarUrl: optStr(row, 'avatar_url') ?? optStr(row, 'avatar'),
		}));
	}

	async getWorkItem(projectId: string, workItemId: string): Promise<WorkItem | null> {
		const res = await this.#http.request(
			'GET',
			path`/projects/${projectId}/work-items/${workItemId}/`,
			{ allowed: [404] },
		);
		return res.status === 404 ? null : workItem(res.body);
	}

	async getWorkItemByKey(key: string): Promise<WorkItem | null> {
		const res = await this.#http.request('GET', path`/work-items/${key}/`, { allowed: [404] });
		return res.status === 404 ? null : workItem(res.body);
	}

	async searchWorkItems(query: string): Promise<SearchHit[]> {
		const res = await this.#http.request('GET', path`/work-items/search/`, {
			query: { search: query },
		});
		const issues = isRow(res.body) ? res.body.issues : undefined;
		if (!Array.isArray(issues))
			throw new Error('Plane GET /work-items/search/: unexpected search shape');
		return issues.filter(isRow).map((row) => {
			const sequenceId = num(row, 'sequence_id');
			return {
				id: str(row, 'id'),
				projectId: str(row, 'project_id'),
				key: `${str(row, 'project__identifier')}-${sequenceId}`,
				name: str(row, 'name'),
			};
		});
	}

	createWorkItem(projectId: string, item: NewWorkItem): Promise<Upsert> {
		return this.#http.upsert(path`/projects/${projectId}/work-items/`, item);
	}

	async findCommentByExternalId(
		projectId: string,
		workItemId: string,
		source: string,
		externalIds: readonly string[],
	): Promise<{ id: string } | null> {
		const rows = await this.#http.listAll(
			path`/projects/${projectId}/work-items/${workItemId}/comments/`,
		);
		const found = rows.find(
			(row) =>
				row.external_source === source &&
				typeof row.external_id === 'string' &&
				externalIds.includes(row.external_id),
		);
		return found ? { id: str(found, 'id') } : null;
	}

	createComment(projectId: string, workItemId: string, comment: NewComment): Promise<Upsert> {
		return this.#http.upsert(
			path`/projects/${projectId}/work-items/${workItemId}/comments/`,
			comment,
		);
	}

	async updateDescription(projectId: string, workItemId: string, html: string): Promise<void> {
		await this.#http.request('PATCH', path`/projects/${projectId}/work-items/${workItemId}/`, {
			body: { description_html: html },
		});
	}

	async createLink(
		projectId: string,
		workItemId: string,
		link: { url: string; title: string },
	): Promise<'created' | 'exists'> {
		const links = path`/projects/${projectId}/work-items/${workItemId}/links/`;
		const res = await this.#http.request('POST', links, { body: link, allowed: [400] });
		if (res.status !== 400) return 'created';
		// Plane answers 400 for a url the work item already has, and for anything else it dislikes.
		const rows = await this.#http.listAll(links);
		if (rows.some((row) => row.url === link.url)) return 'exists';
		throw new PlaneApiError(400, 'POST', links);
	}
}

function workItem(value: unknown): WorkItem {
	const assignees = isRow(value) ? value.assignees : undefined;
	return {
		id: str(value, 'id'),
		projectId: str(value, 'project'),
		sequenceId: num(value, 'sequence_id'),
		name: str(value, 'name'),
		stateId: str(value, 'state'),
		assignees: Array.isArray(assignees)
			? assignees.filter((a): a is string => typeof a === 'string')
			: [],
		descriptionHtml: optStr(value, 'description_html'),
	};
}
