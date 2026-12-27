// The rows as Plane stores them. Ids are strings of any shape.

export type ProjectRow = {
	id: string;
	identifier: string;
	name: string;
	archived_at: string | null;
	/** Whether the project has Intake switched on. */
	intake_view: boolean;
};
export type StateRow = {
	id: string;
	project: string;
	name: string;
	group: string;
	sequence: number;
	default: boolean;
};
export type LabelRow = { id: string; project: string; name: string };
export type MemberRow = { id: string; display_name: string; avatar_url: string | null };
export type ItemRow = {
	id: string;
	project: string;
	sequence_id: number;
	name: string;
	state: string;
	priority: string;
	/** Ids. The answer for one work item renders them as objects. */
	assignees: string[];
	/** null: Plane sends something that cannot be read. */
	labels: string[] | null;
	description_html: string | null;
	description_stripped: string | null;
	external_source: string | null;
	external_id: string | null;
	parent: string | null;
	start_date: string | null;
	archived_at: string | null;
	created_at: string;
	updated_at: string;
};
export type CommentRow = {
	id: string;
	project: string;
	issue: string;
	actor: string;
	comment_html: string | null;
	external_source: string | null;
	external_id: string | null;
	created_at: string;
};
export type LinkRow = { id: string; project: string; issue: string; url: string; title: string };
export type ModuleRow = { id: string; project: string; name: string; items: string[] };
export type RelationRow = { from: string; to: string; type: 'blocks' | 'relates' };
export type ReleaseRow = {
	id: string;
	name: string;
	status: string;
	release_date: string;
	external_source: string;
	external_id: string;
	changelog: string;
	work_items: string[];
};
/** A request in Intake, by the id of its work item. */
export type IntakeRow = {
	issue: string;
	project: string;
	/** -2 pending, -1 declined, 0 snoozed, 1 accepted, 2 duplicate. */
	status: number;
	duplicate_to: string | null;
	snoozed_till: string | null;
};
export type ActivityRow = { run: string; body: string };
