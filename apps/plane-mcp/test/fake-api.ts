import type { CommentRow, ItemDetail, Member, PlaneMcpApi, Project } from '../src/plane.ts';

export type FakeCall = { method: keyof PlaneMcpApi; args: unknown[] };

export type FakeData = {
	projects?: Project[];
	members?: Member[];
	/** The open items of a user are the ones that list the user among their assignees. */
	items?: ItemDetail[];
	/** By item id. */
	comments?: Record<string, CommentRow[]>;
	/** Rejected by the method on every call. */
	errors?: Partial<Record<keyof PlaneMcpApi, unknown>>;
};

/** An in-memory `PlaneMcpApi`; `calls` journals every call, writes included, in order. */
export function fakeApi(data: FakeData = {}): { api: PlaneMcpApi; calls: FakeCall[] } {
	const calls: FakeCall[] = [];
	const items = data.items ?? [];
	let sequence = 1000;

	function run<T>(method: keyof PlaneMcpApi, args: unknown[], answer: () => T): Promise<T> {
		calls.push({ method, args });
		if (data.errors && method in data.errors) return Promise.reject(data.errors[method]);
		return Promise.resolve(answer());
	}

	const api: PlaneMcpApi = {
		projects: () => run('projects', [], () => [...(data.projects ?? [])]),
		members: () => run('members', [], () => [...(data.members ?? [])]),
		openItemsOf: (userId) =>
			run('openItemsOf', [userId], () => items.filter((item) => item.assignees.includes(userId))),
		itemByKey: (key) =>
			run(
				'itemByKey',
				[key],
				() => items.find((item) => `${item.projectIdentifier}-${item.sequenceId}` === key) ?? null,
			),
		comments: (projectId, itemId) =>
			run('comments', [projectId, itemId], () => [...(data.comments?.[itemId] ?? [])]),
		createItem: (projectId, item) =>
			run('createItem', [projectId, item], () => {
				sequence += 1;
				return {
					id: `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`,
					sequenceId: sequence,
				};
			}),
		createComment: (projectId, itemId, html) =>
			run('createComment', [projectId, itemId, html], () => ({
				id: '00000000-0000-4000-8000-0000000000c1',
			})),
	};
	return { api, calls };
}
