// The Intake of a project: a request is a record beside a work item in the triage state. «views/intake.py» in the
// `Not recorded:` comments is api/views/intake.py of the Community source.
import type { IntakeRow, ItemRow } from '../rows.ts';
import type { PlaneServer } from '../server.ts';
import { NO_DESCRIPTION, stripped } from './items.ts';
import { created, ok, Refused, type Route, text } from './route.ts';

/**
 * A request as Plane answers it: its work item beside it, `state` an object, labels and assignees ids.
 * Not recorded: the live list of requests of Commercial v4.1.0 had this shape (2026-12-27).
 */
function answer(server: PlaneServer, row: IntakeRow, item: ItemRow): Record<string, unknown> {
	const state = server.states.get(item.state);
	return {
		issue: row.issue,
		status: row.status,
		duplicate_to: row.duplicate_to,
		issue_detail: {
			...item,
			state: { id: item.state, name: state?.name, group: state?.group },
		},
	};
}

export const intakeRoutes: Route[] = [
	{
		method: 'POST',
		path: '/projects/:project/intake-issues/',
		fields: ['issue'],
		// A live Plane takes these of `issue` and drops any other silently; the fake refuses it, so that a client does not
		// send what would be lost. Not recorded: (views/intake.py:202-217).
		inside: { issue: ['name', 'description_html', 'priority'] },
		handle: ({ server, params, body }) => {
			const issue = (body.issue ?? {}) as Record<string, unknown>;
			const name = text(issue.name);
			// Not recorded: a request without a name is 400 (views/intake.py:157-158), and so is one for a project without
			// Intake (views/intake.py:171-176).
			if (!name || !server.projects.get(params.project)?.intake_view) throw new Refused(400);
			const html = text(issue.description_html) ?? NO_DESCRIPTION;
			const item = server.addRequest({
				project: params.project,
				name,
				description_html: html,
				description_stripped: stripped(html),
				priority: text(issue.priority) ?? 'none',
			});
			return created(answer(server, server.intakes.get(item.id) as IntakeRow, item));
		},
	},
	{
		method: 'GET',
		path: '/projects/:project/intake-issues/:item/',
		handle: ({ server, params }) => {
			const row = server.intakes.get(params.item);
			const item = server.items.get(params.item);
			// Not recorded: 404 for a request that is not there, one of a project without Intake, and one whose snooze has
			// run out (views/intake.py:261-272,301).
			if (
				row === undefined ||
				item === undefined ||
				row.project !== params.project ||
				!server.projects.get(params.project)?.intake_view ||
				(row.snoozed_till !== null && Date.parse(row.snoozed_till) < Date.now())
			)
				throw new Refused(404);
			return ok(answer(server, row, item));
		},
	},
];
