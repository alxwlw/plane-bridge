/**
 * The external ids of a comment that brings something from outside (a Discord message, a Miro sticker) to a work item.
 * Plane keeps a comment's external_source + external_id unique across the project, not the work item: with the bare
 * source id, the same message on a second work item answers 409 and nothing is written there.
 * `externalId` is what a new comment gets. `known` is every id such a comment may carry on this work item: comments
 * written before the work item id was part of it have the bare source id.
 */
export function commentIds(
	workItemId: string,
	sourceId: string,
): { externalId: string; known: readonly string[] } {
	const externalId = `${workItemId}:${sourceId}`;
	return { externalId, known: [externalId, sourceId] };
}
