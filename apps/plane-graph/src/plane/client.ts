import { num, optStr, path, type PlaneHttp, type Row, str } from '@alxwlw/plane-app/http';
import { isRecord } from '@alxwlw/plane-kit/record';

import type {
	Edge,
	ItemRow,
	LabelRow,
	ModuleRow,
	ProjectRow,
	StateGroup,
	StateRow,
} from '../contract.ts';

/** Reading Plane: everything the copy is built from. Implemented by PlaneClient, which test/fake-plane.ts extends. */
export interface PlaneReader {
	listProjects(): Promise<ProjectRow[]>;
	listStates(projectId: string): Promise<StateRow[]>;
	listLabels(projectId: string): Promise<LabelRow[]>;
	/** With `itemIds` read from the module's work items. */
	listModules(projectId: string): Promise<ModuleRow[]>;
	/** All pages. */
	listWorkItems(projectId: string): Promise<ItemRow[]>;
	/** 404 → null: the item is gone, or archived / draft, which Plane hides from this read. */
	getWorkItem(projectId: string, id: string): Promise<ItemRow | null>;
	getRelations(projectId: string, id: string): Promise<Edge[]>;
}

export const DESCRIPTION_MAX = 4000;

const STATE_GROUPS: ReadonlySet<string> = new Set<StateGroup>([
	'backlog',
	'unstarted',
	'started',
	'completed',
	'cancelled',
	'triage',
]);

/**
 * The body of GET …/relations/: constant keys, values are arrays of work item ids (probe, design §10).
 * `blocked_by: [X]` → X blocks the item; `blocking: [Y]` → the item blocks Y; `relates_to` is symmetric, so the
 * pair is ordered by id. Every other key (duplicate, start_*, finish_*) is dropped. No duplicate edges.
 */
export function parseRelations(itemId: string, body: unknown): Edge[] {
	if (!isRecord(body)) throw new Error('Plane relations: unexpected shape');
	const list = (key: string): string[] => {
		const value = body[key];
		if (value === undefined) return [];
		if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v === ''))
			throw new Error(`Plane relations: "${key}" is not a list of ids`);
		return value as string[];
	};
	const edges = new Map<string, Edge>();
	const add = (edge: Edge) => edges.set(`${edge.type}|${edge.from}|${edge.to}`, edge);
	for (const other of list('blocked_by')) add({ from: other, to: itemId, type: 'blocks' });
	for (const other of list('blocking')) add({ from: itemId, to: other, type: 'blocks' });
	for (const other of list('relates_to')) {
		const [from, to] = itemId < other ? [itemId, other] : [other, itemId];
		add({ from, to, type: 'relates' });
	}
	return [...edges.values()];
}

export class PlaneClient implements PlaneReader {
	readonly #http: PlaneHttp;

	constructor(http: PlaneHttp) {
		this.#http = http;
	}

	async listProjects(): Promise<ProjectRow[]> {
		return (await this.#http.listAll(path`/projects/`)).map((row) => ({
			id: str(row, 'id'),
			identifier: str(row, 'identifier'),
			name: str(row, 'name'),
		}));
	}

	async listStates(projectId: string): Promise<StateRow[]> {
		return (await this.#http.listAll(path`/projects/${projectId}/states/`)).map((row) => {
			const group = str(row, 'group');
			if (!STATE_GROUPS.has(group)) throw new Error('Plane response: unknown state group');
			return { id: str(row, 'id'), projectId, name: str(row, 'name'), group: group as StateGroup };
		});
	}

	async listLabels(projectId: string): Promise<LabelRow[]> {
		return (await this.#http.listAll(path`/projects/${projectId}/labels/`)).map((row) => ({
			id: str(row, 'id'),
			projectId,
			name: str(row, 'name'),
		}));
	}

	async listModules(projectId: string): Promise<ModuleRow[]> {
		const modules = await this.#http.listAll(path`/projects/${projectId}/modules/`);
		const out: ModuleRow[] = [];
		// One request per module, in order: the limiter keeps the pace.
		for (const row of modules) {
			const id = str(row, 'id');
			const members = await this.#http.listAll(
				path`/projects/${projectId}/modules/${id}/module-issues/`,
			);
			out.push({
				id,
				projectId,
				name: str(row, 'name'),
				itemIds: members.map((member) => str(member, 'id')),
			});
		}
		return out;
	}

	async listWorkItems(projectId: string): Promise<ItemRow[]> {
		return (await this.#http.listAll(path`/projects/${projectId}/work-items/`)).map(itemRow);
	}

	async getWorkItem(projectId: string, id: string): Promise<ItemRow | null> {
		const res = await this.#http.request('GET', path`/projects/${projectId}/work-items/${id}/`, {
			allowed: [404],
		});
		return res.status === 404 ? null : itemRow(res.body);
	}

	async getRelations(projectId: string, id: string): Promise<Edge[]> {
		const res = await this.#http.request(
			'GET',
			path`/projects/${projectId}/work-items/${id}/relations/`,
		);
		return parseRelations(id, res.body);
	}
}

/** Plain text of a description: `description_stripped`, else the HTML without tags; at most DESCRIPTION_MAX characters. */
function descriptionOf(row: Row): string {
	const stripped = row.description_stripped;
	let text =
		typeof stripped === 'string' && stripped !== ''
			? stripped
			: typeof row.description_html === 'string'
				? row.description_html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ')
				: '';
	text = text.trim();
	if (text.length <= DESCRIPTION_MAX) return text;
	// Do not cut a surrogate pair in half.
	const cut = text.charCodeAt(DESCRIPTION_MAX - 1);
	return text.slice(0, cut >= 0xd800 && cut <= 0xdbff ? DESCRIPTION_MAX - 1 : DESCRIPTION_MAX);
}

/** The list endpoint sends label ids; the single-item endpoint sends label objects with an `id`. */
function labelIdsOf(labels: unknown): string[] {
	if (!Array.isArray(labels)) throw new Error('Plane response: "labels" is not a list of ids');
	return labels.map((l: unknown) => {
		const id: unknown = isRecord(l) ? l.id : l;
		if (typeof id !== 'string' || id === '')
			throw new Error('Plane response: "labels" is not a list of ids');
		return id;
	});
}

/** `sequence_id` as a number or a numeric string; a whole number, not below zero. */
function sequenceIdOf(row: Row): number {
	let found = Number.NaN;
	try {
		found = num(row, 'sequence_id');
	} catch {
		// refused below, with the same text as every other bad number
	}
	if (!Number.isSafeInteger(found) || found < 0)
		throw new Error('Plane response: no integer field "sequence_id"');
	return found;
}

function itemRow(value: unknown): ItemRow {
	const row = isRecord(value) ? value : {};
	const sequenceId = sequenceIdOf(row);
	const parent = row.parent;
	if (parent !== null && parent !== undefined && (typeof parent !== 'string' || parent === ''))
		throw new Error('Plane response: "parent" is not an id');
	const labelIds = labelIdsOf(row.labels);
	return {
		id: str(row, 'id'),
		projectId: str(row, 'project'),
		sequenceId,
		name: str(row, 'name'),
		description: descriptionOf(row),
		stateId: str(row, 'state'),
		parentId: parent ?? null,
		labelIds,
		startDate: optStr(row, 'start_date'),
		createdAt: str(row, 'created_at'),
		updatedAt: str(row, 'updated_at'),
	};
}
