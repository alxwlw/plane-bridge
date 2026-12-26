// Comments and links of a work item.
import type { CommentRow } from '../rows.ts';
import {
	type Context,
	created,
	itemOf,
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
	if (comment?.issue !== item.id) throw new Refused(refused);
	return comment;
}

export const commentRoutes: Route[] = [
	{
		method: 'GET',
		path: COMMENTS,
		query: PAGE_QUERY,
		// Newest first: callers must not rely on the order of a list.
		handle: (context) =>
			page(context.query, context.server.commentsOf(itemOf(context).id).toReversed()),
	},
	{
		method: 'POST',
		path: COMMENTS,
		fields: ['comment_html', 'external_id', 'external_source'],
		handle: async (context) => {
			const { server, body } = context;
			const item = itemOf(context);
			const source = text(body.external_source);
			const externalId = text(body.external_id);
			// Unique across the project, per source, whatever the work item (live Commercial v4.1.0).
			const existing =
				source === null || externalId === null
					? undefined
					: [...server.comments.values()].find(
							(c) =>
								c.project === item.project &&
								c.external_id === externalId &&
								c.external_source === source,
						);
			await pause();
			if (existing !== undefined) throw new Refused(409, { id: existing.id });
			const comment = server.addComment({
				issue: item.id,
				actor: server.botId,
				comment_html: text(body.comment_html),
				external_source: source,
				external_id: externalId,
			});
			server.createdComments.push(structuredClone(comment));
			return created(comment);
		},
	},
	{
		method: 'GET',
		path: `${COMMENTS}:comment/`,
		// Read: an unknown comment is 404.
		handle: (context) => ok(commentOf(context, 404)),
	},
	{
		method: 'PATCH',
		path: `${COMMENTS}:comment/`,
		fields: ['comment_html'],
		handle: (context) => {
			// Not recorded: 403 for an unknown comment. The live Plane refuses the edit, and not with the 404 of the read; 403
			// is how it refuses the edit of an unknown work item.
			const comment = commentOf(context, 403);
			comment.comment_html = text(context.body.comment_html);
			return ok(comment);
		},
	},
	{
		method: 'GET',
		path: LINKS,
		query: PAGE_QUERY,
		// Not recorded: newest first (Community source, db/models/issue.py:381).
		handle: (context) =>
			page(context.query, context.server.linksOf(itemOf(context).id).toReversed()),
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
