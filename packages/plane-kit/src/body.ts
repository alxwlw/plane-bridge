/** Reads at most `max` bytes; null when the body is larger (the stream is cancelled). */
export async function readBounded(req: Request, max: number): Promise<Uint8Array | null> {
	const declared = Number(req.headers.get('content-length'));
	if (Number.isFinite(declared) && declared > max) return null;
	if (!req.body) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let size = 0;
	// Leaving the loop early cancels the stream.
	for await (const chunk of req.body as AsyncIterable<Uint8Array>) {
		size += chunk.byteLength;
		if (size > max) return null;
		chunks.push(chunk);
	}
	const out = new Uint8Array(size);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.byteLength;
	}
	return out;
}
