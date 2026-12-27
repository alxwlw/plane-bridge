import { installationBot } from '@alxwlw/plane-app';
import {
	num,
	optStr,
	path,
	type PlaneHttp,
	refIds,
	str,
	type Upsert,
} from '@alxwlw/plane-app/http';
import { isRecord } from '@alxwlw/plane-kit/record';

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
	priority: string;
	descriptionHtml: string | null;
	/** Label ids. null: Plane sent none that can be read, so the labels are unknown (not «no labels»). */
	labels: readonly string[] | null;
};
export type CommentDetail = {
	id: string;
	html: string;
	actorId: string;
	externalSource: string | null;
	externalId: string | null;
};
export type NewWorkItem = {
	name: string;
	description_html: string;
	external_id: string;
	external_source: string;
};
export type NewComment = { comment_html: string; external_id: string; external_source: string };
/** What became of a request in Intake; a snoozed one is still to be decided. */
export type IntakeStatus = 'pending' | 'snoozed' | 'accepted' | 'declined' | 'duplicate';
export type IntakeItem = { status: IntakeStatus; duplicateOf: string | null; item: WorkItem };
export type NewIntakeItem = { name: string; description_html: string };

/** The number Plane gives a request of Intake, for each status. */
const INTAKE_STATUS: ReadonlyMap<number, IntakeStatus> = new Map([
	[-2, 'pending'],
	[0, 'snoozed'],
	[1, 'accepted'],
	[-1, 'declined'],
	[2, 'duplicate'],
]);

export interface PlaneApi {
	/** GET /auth/o/app-installation/?id= → app_bot (one per installation). Memoised on success. */
	botUserId(): Promise<string>;
	listProjects(): Promise<ProjectSummary[]>;
	listStates(projectId: string): Promise<StateSummary[]>;
	listMembers(): Promise<MemberSummary[]>;
	getWorkItem(projectId: string, workItemId: string): Promise<WorkItem>;
	/** `LAB-40`; 404 → null. */
	getWorkItemByKey(key: string): Promise<WorkItem | null>;
	/** Which of `moduleIds` contain the item: GET /projects/{p}/modules/{m}/module-issues/ per module, every page. */
	getWorkItemModules(
		projectId: string,
		workItemId: string,
		moduleIds: readonly string[],
	): Promise<string[]>;
	getComment(projectId: string, workItemId: string, commentId: string): Promise<CommentDetail>;
	findWorkItemByExternalId(
		projectId: string,
		source: string,
		externalId: string,
	): Promise<{ id: string } | null>;
	/** 409 → { created: false, id of the existing item }. */
	createWorkItem(projectId: string, item: NewWorkItem): Promise<Upsert>;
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
	createRunActivity(runId: string, body: string): Promise<void>;
	/** Files a request into the Intake of the project; the id is that of the work item behind it. */
	createIntakeItem(projectId: string, item: NewIntakeItem): Promise<{ id: string }>;
	/** By the id of the work item. null: Plane shows no such record (404): never filed, deleted, or its snooze has run out. */
	getIntakeItem(projectId: string, workItemId: string): Promise<IntakeItem | null>;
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

	async getWorkItem(projectId: string, workItemId: string): Promise<WorkItem> {
		const res = await this.#http.request(
			'GET',
			path`/projects/${projectId}/work-items/${workItemId}/`,
		);
		return workItem(res.body);
	}

	async getWorkItemByKey(key: string): Promise<WorkItem | null> {
		const res = await this.#http.request('GET', path`/work-items/${key}/`, { allowed: [404] });
		return res.status === 404 ? null : workItem(res.body);
	}

	async getWorkItemModules(
		projectId: string,
		workItemId: string,
		moduleIds: readonly string[],
	): Promise<string[]> {
		const found: string[] = [];
		for (const moduleId of moduleIds) {
			const rows = await this.#http.listAll(
				path`/projects/${projectId}/modules/${moduleId}/module-issues/`,
			);
			// Live check 2026-10-22: each row is a full work item, so its id is the `id` key.
			if (rows.some((row) => row.id === workItemId)) {
				found.push(moduleId);
			}
		}
		return found;
	}

	async getComment(
		projectId: string,
		workItemId: string,
		commentId: string,
	): Promise<CommentDetail> {
		const res = await this.#http.request(
			'GET',
			path`/projects/${projectId}/work-items/${workItemId}/comments/${commentId}/`,
		);
		return {
			id: str(res.body, 'id'),
			html: str(res.body, 'comment_html'),
			actorId: str(res.body, 'actor'),
			externalSource: optStr(res.body, 'external_source'),
			externalId: optStr(res.body, 'external_id'),
		};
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

	async createRunActivity(runId: string, body: string): Promise<void> {
		await this.#http.request('POST', path`/runs/${runId}/activities/`, {
			body: { type: 'response', content: { type: 'response', body } },
		});
	}

	async createIntakeItem(projectId: string, item: NewIntakeItem): Promise<{ id: string }> {
		const res = await this.#http.request('POST', path`/projects/${projectId}/intake-issues/`, {
			body: { issue: item },
		});
		return { id: str(res.body, 'issue') };
	}

	async getIntakeItem(projectId: string, workItemId: string): Promise<IntakeItem | null> {
		const res = await this.#http.request(
			'GET',
			path`/projects/${projectId}/intake-issues/${workItemId}/`,
			{ allowed: [404] },
		);
		return res.status === 404 ? null : intakeItem(res.body);
	}
}

function intakeItem(value: unknown): IntakeItem {
	const code = num(value, 'status');
	const status = INTAKE_STATUS.get(code);
	if (status === undefined) throw new Error(`Plane response: unknown intake status ${code}`);
	const detail = isRecord(value) ? value.issue_detail : undefined;
	// Unlike the answer for a work item, `state` is an object here.
	const state = str(isRecord(detail) ? detail.state : undefined, 'id');
	return {
		status,
		duplicateOf: optStr(value, 'duplicate_to'),
		item: workItem({ ...(detail as object), state }),
	};
}

/** A single item carries label objects with an `id`, a list carries ids; both are read. */
function labelIds(value: unknown): string[] | null {
	if (!Array.isArray(value)) return null;
	const ids = value.map((label: unknown) => (isRecord(label) ? label.id : label));
	return ids.every((id): id is string => typeof id === 'string' && id !== '') ? ids : null;
}

function workItem(value: unknown): WorkItem {
	return {
		id: str(value, 'id'),
		projectId: str(value, 'project'),
		sequenceId: num(value, 'sequence_id'),
		name: str(value, 'name'),
		stateId: str(value, 'state'),
		assignees: refIds(value, 'assignees'),
		priority: str(value, 'priority'),
		descriptionHtml: optStr(value, 'description_html'),
		labels: labelIds(isRecord(value) ? value.labels : undefined),
	};
}
