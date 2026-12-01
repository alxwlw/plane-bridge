const ESCAPES: Record<string, string> = {
	'&': '&amp;',
	'<': '&lt;',
	'>': '&gt;',
	'"': '&quot;',
	"'": '&#39;',
};

/** Escapes text for HTML element content and attribute values. */
export function esc(value: string): string {
	return value.replace(/[&<>"']/g, (ch) => ESCAPES[ch] as string);
}

/** `<a>` for an http(s) URL; anything else (javascript:, data:, relative, empty) → null. */
export function link(url: string | null | undefined, text: string): string | null {
	if (!url || !/^https?:\/\//i.test(url)) return null;
	return `<a href="${esc(url)}">${esc(text)}</a>`;
}

/** Wraps already-safe HTML in a paragraph. */
export function p(html: string): string {
	return `<p>${html}</p>`;
}

/** "2026-10-06 12:34" (UTC) from an ISO timestamp; throws RangeError on an unparseable one. */
export function utc(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) throw new RangeError(`not a timestamp: ${iso}`);
	return date.toISOString().slice(0, 16).replace('T', ' ');
}

/**
 * Cuts `text` to at most `max` characters (code points, as Plane's length caps count), the last one being "…".
 * A UTF-16 slice could split a surrogate pair, and Plane fails to store a lone surrogate (500 on every retry).
 */
export function truncate(text: string, max: number): string {
	const chars = Array.from(text);
	return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

const ENTITIES: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	nbsp: ' ',
};

function codePoint(n: number): string {
	return Number.isInteger(n) && n >= 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff)
		? String.fromCodePoint(n)
		: '';
}

/** Plane or Miro rich text (HTML) → plain text: block ends become newlines, tags are dropped, entities decoded, blanks collapsed. */
export function plainText(html: string): string {
	const text = html
		.replace(/<(?:br|\/p|\/div|\/li)\b[^>]*>/gi, '\n')
		.replace(/<p\b[^>]*>/gi, '\n')
		.replace(/<[^>]*>/g, '')
		// one pass, so `&amp;lt;` stays `&lt;`
		.replace(
			/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi,
			(all: string, dec?: string, hex?: string, name?: string) => {
				if (dec !== undefined) return codePoint(Number(dec));
				if (hex !== undefined) return codePoint(parseInt(hex, 16));
				const key = (name ?? '').toLowerCase();
				return Object.hasOwn(ENTITIES, key) ? ENTITIES[key]! : all;
			},
		)
		.replace(/\u00a0/g, ' ');
	return text
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line !== '')
		.join('\n');
}
