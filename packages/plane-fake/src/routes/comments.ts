// Comments and links of a work item.
import type { CommentRow } from '../rows.ts';
import {
	type Context,
	created,
	itemOf,
	itemThrough,
	listedThrough,
	ok,
	page,
	PAGE_QUERY,
	pause,
	Refused,
	type Route,
	text,
} from './route.ts';

const COMMENTS = '/projects/:project/work-items/:item/comments/';
const LINKS = '/projects/:project/work-items/:item/links/';

/** The comment of the path; `refused`: the status when its work item has no such comment. */
function commentOf(context: Context, refused: 403 | 404): CommentRow {
	const item = itemOf(context);
	const comment = context.server.comments.get(context.params.comment);
	// Not recorded, and nobody measured it: one posted through a former project is unknown here by its id too.
	if (comment?.issue !== item.id || comment.project !== item.project) throw new Refused(refused);
	return comment;
}

export const commentRoutes: Route[] = [
	{
		method: 'GET',
		path: COMMENTS,
		query: PAGE_QUERY,
		// Newest first, recorded in 'comments are listed newest first and edited': callers must not rely on it.
		handle: (context) => {
			const { id } = listedThrough(context);
			return page(
				context.query,
				context.server.commentsOf(id, context.params.project).toReversed(),
			);
		},
	},
	{
		method: 'POST',
		path: COMMENTS,
		fields: ['comment_html', 'external_id', 'external_source'],
		handle: async (context) => {
			const { server, body, params } = context;
			const item = itemThrough(context);
			const source = text(body.external_source);
			const externalId = text(body.external_id);
			// Unique across the project, per source, whatever the work item (live Commercial v4.1.0).
			// Not recorded: through a former project it is that project's (nobody measured it).
			const existing =
				source === null || externalId === null
					? undefined
					: [...server.comments.values()].find(
							(c) =>
								c.project === params.project &&
								c.external_id === externalId &&
								c.external_source === source,
						);
			await pause();
			if (existing !== undefined) throw new Refused(409, { id: existing.id });
			const comment = server.addComment({
				issue: item.id,
				project: params.project,
				actor: server.botId,
				comment_html: text(body.comment_html),
				external_source: source,
				external_id: externalId,
			});
			// A comment is activity of its work item: recorded in 'report: a comment moves the last activity only'.
			// Not recorded: one posted through a former project moves it too (nobody measured it).
			item.last_activity_at = server.itemTime();
			server.createdComments.push(structuredClone(comment));
			return created(comment);
		},
	},
	{
		method: 'GET',
		path: `${COMMENTS}:comment/`,
		// An unknown comment is 404: recorded in 'one comment is read'.
		handle: (context) => ok(commentOf(context, 404)),
	},
	{
		method: 'PATCH',
		path: `${COMMENTS}:comment/`,
		fields: ['comment_html'],
		handle: (context) => {
			// The edit of an unknown comment is 403, not the 404 of its read: recorded in 'comments are listed newest first
			// and edited'.
			const comment = commentOf(context, 403);
			comment.comment_html = text(context.body.comment_html);
			return ok(comment);
		},
	},
	{
		method: 'GET',
		path: LINKS,
		query: PAGE_QUERY,
		// Newest first: recorded in 'a link is listed'.
		handle: (context) => {
			const { id } = listedThrough(context);
			return page(context.query, context.server.linksOf(id, context.params.project).toReversed());
		},
	},
	{
		method: 'POST',
		path: LINKS,
		fields: ['url', 'title'],
		handle: (context) => {
			const item = itemOf(context);
			const url = context.body.url as string;
			// A url the work item already has is 400: recorded in 'a repeated link exists'.
			if (context.server.linksOf(item.id).some((link) => link.url === url)) throw new Refused(400);
			return created(
				context.server.addLink({ issue: item.id, url, title: context.body.title as string }),
			);
		},
	},
];
