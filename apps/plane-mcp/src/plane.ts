import { isRow, optStr, type PlaneHttp, type Row, str } from '@alxwlw/plane-app/http';
import { ttl } from '@alxwlw/plane-kit/ttl';

export type Priority = 'urgent' | 'high' | 'medium' | 'low' | 'none';
export const PRIORITIES: readonly Priority[] = ['urgent', 'high', 'medium', 'low', 'none'];

export type Project = { id: string; identifier: string; name: string };
export type Member = { id: string; displayName: string };
export type ItemRow = {
	id: string;
	projectId: string;
	projectIdentifier: string;
	sequenceId: number;
	name: string;
	stateName: string;
	stateGroup: string;
	priority: string;
	targetDate: string | null;
};
export type ItemDetail = ItemRow & { assignees: string[]; descriptionHtml: string | null };
export type CommentRow = { id: string; html: string; actorId: string | null; createdAt: string };
export type NewItem = {
	name: string;
	descriptionHtml: string;
	priority: Priority;
	targetDate: string | null;
	assignees: string[];
};

export type PlaneMcpApi = {
	/** Without archived ones; cached. */
	projects: () => Promise<Project[]>;
	/** Cached. */
	members: () => Promise<Member[]>;
	openItemsOf: (userId: string) => Promise<ItemRow[]>;
	/** A 404 is null. */
	itemByKey: (key: string) => Promise<ItemDetail | null>;
	comments: (projectId: string, itemId: string) => Promise<CommentRow[]>;
	createItem: (projectId: string, item: NewItem) => Promise<{ id: string; sequenceId: number }>;
	createComment: (projectId: string, itemId: string, html: string) => Promise<{ id: string }>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function num(row: unknown, key: string): number {
	const found = isRow(row) ? row[key] : undefined;
	if (typeof found !== 'number' || !Number.isFinite(found))
		throw new Error(`Plane response: no number field "${key}"`);
	return found;
}

function obj(row: Row, key: string): Row {
	const found = row[key];
	if (!isRow(found)) throw new Error(`Plane response: no object field "${key}"`);
	return found;
}

function itemRow(row: Row): ItemRow {
	const project = obj(row, 'project');
	const state = obj(row, 'state');
	return {
		id: str(row, 'id'),
		projectId: str(project, 'id'),
		projectIdentifier: str(project, 'identifier'),
		sequenceId: num(row, 'sequence_id'),
		name: str(row, 'name'),
		stateName: str(state, 'name'),
		stateGroup: str(state, 'group'),
		priority: optStr(row, 'priority') ?? 'none',
		targetDate: optStr(row, 'target_date'),
	};
}

export function planeMcpClient(
	http: PlaneHttp,
	opts: { cacheMs?: number; now?: () => number } = {},
): PlaneMcpApi {
	const cacheMs = opts.cacheMs ?? 600_000;
	const seg = encodeURIComponent;

	const projects = ttl(
		async () =>
			(await http.listAll('/projects/'))
				.filter((row) => optStr(row, 'archived_at') === null)
				.map((row) => ({
					id: str(row, 'id'),
					identifier: str(row, 'identifier'),
					name: str(row, 'name'),
				})),
		cacheMs,
		opts.now,
	);

	const members = ttl(
		async () =>
			(await http.listAll('/members/')).map((row) => ({
				id: str(row, 'id'),
				displayName: str(row, 'display_name'),
			})),
		cacheMs,
		opts.now,
	);

	return {
		projects,
		members,
		openItemsOf: async (userId) => {
			// The id goes into the query text: only a UUID is allowed there.
			if (!UUID.test(userId)) throw new Error('user id is not a UUID');
			const rows = await http.listAll('/work-items/', {
				pql: `assignee = "${userId}" AND stateGroup IN openStates()`,
				expand: 'state,project',
				fields: 'id,name,sequence_id,project,state,priority,target_date',
			});
			return rows.map(itemRow);
		},
		itemByKey: async (key) => {
			const res = await http.request('GET', `/work-items/${seg(key)}/`, {
				query: { expand: 'state,project' },
				allowed: [404],
			});
			if (res.status === 404) return null;
			if (!isRow(res.body)) throw new Error('Plane response: work item is not an object');
			// Plane v4.1.0 lists member objects here, older answers bare ids.
			const assignees = Array.isArray(res.body.assignees)
				? res.body.assignees
						.map((a: unknown) => (typeof a === 'string' && a !== '' ? a : optStr(a, 'id')))
						.filter((id): id is string => id !== null)
				: [];
			return {
				...itemRow(res.body),
				assignees,
				descriptionHtml: optStr(res.body, 'description_html'),
			};
		},
		comments: async (projectId, itemId) =>
			(await http.listAll(`/projects/${seg(projectId)}/work-items/${seg(itemId)}/comments/`)).map(
				(row) => ({
					id: str(row, 'id'),
					html: optStr(row, 'comment_html') ?? '',
					actorId: optStr(row, 'actor'),
					createdAt: str(row, 'created_at'),
				}),
			),
		createItem: async (projectId, item) => {
			const body: Record<string, unknown> = {
				name: item.name,
				description_html: item.descriptionHtml,
				priority: item.priority,
				assignees: item.assignees,
			};
			if (item.targetDate !== null) body.target_date = item.targetDate;
			const res = await http.request('POST', `/projects/${seg(projectId)}/work-items/`, { body });
			return { id: str(res.body, 'id'), sequenceId: num(res.body, 'sequence_id') };
		},
		createComment: async (projectId, itemId, html) => {
			const res = await http.request(
				'POST',
				`/projects/${seg(projectId)}/work-items/${seg(itemId)}/comments/`,
				{ body: { comment_html: html } },
			);
			return { id: str(res.body, 'id') };
		},
	};
}
