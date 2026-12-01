import { esc, link, p, plainText, truncate, utc } from '@alxwlw/plane-kit/html';
import { describe, expect, test } from 'bun:test';

describe('esc', () => {
	test('экранирует все пять символов', () => {
		expect(esc(`<script>alert("x") & 'y'</script>`)).toBe(
			'&lt;script&gt;alert(&quot;x&quot;) &amp; &#39;y&#39;&lt;/script&gt;',
		);
	});
});

describe('link', () => {
	test('http(s) превращается в ссылку с экранированием', () => {
		expect(link('https://a.test/?x=1&y=2', 't<')).toBe(
			'<a href="https://a.test/?x=1&amp;y=2">t&lt;</a>',
		);
		expect(link('HTTP://a.test/', 't')).toBe('<a href="HTTP://a.test/">t</a>');
	});

	test('не http(s) и пустые значения отбрасываются', () => {
		expect(link('javascript:alert(1)', 't')).toBeNull();
		expect(link('JAVASCRIPT:alert(1)', 't')).toBeNull();
		expect(link('data:text/html,x', 't')).toBeNull();
		expect(link('/relative', 't')).toBeNull();
		expect(link('', 't')).toBeNull();
		expect(link(undefined, 't')).toBeNull();
		expect(link(null, 't')).toBeNull();
	});
});

describe('p', () => {
	test('оборачивает в абзац без экранирования', () => {
		expect(p('<b>x</b>')).toBe('<p><b>x</b></p>');
	});
});

describe('utc', () => {
	test('ISO с Z и со смещением → минуты в UTC', () => {
		expect(utc('2026-10-06T12:34:56.789Z')).toBe('2026-10-06 12:34');
		expect(utc('2026-10-06T15:34:00+03:00')).toBe('2026-10-06 12:34');
	});

	test('неразборная дата бросает', () => {
		expect(() => utc('not-a-date')).toThrow(RangeError);
	});
});

describe('truncate', () => {
	test('короткий текст не меняется', () => {
		expect(truncate('abc', 3)).toBe('abc');
	});

	test('длинный режется до max и кончается многоточием', () => {
		const out = truncate('x'.repeat(300), 200);
		expect(out).toHaveLength(200);
		expect(out.endsWith('…')).toBe(true);
	});

	test('считает кодовые точки: эмодзи на границе не разрезается на одинокий суррогат', () => {
		const out = truncate(`${'a'.repeat(198)}😀tail`, 200);
		expect(out).toBe(`${'a'.repeat(198)}😀…`);
		expect(out).not.toMatch(/\p{Surrogate}/u);
		expect(Array.from(out)).toHaveLength(200);
	});

	test('ровно max кодовых точек с эмодзи (201 код. единица) не режется', () => {
		const text = `${'a'.repeat(199)}😀`;
		expect(text).toHaveLength(201);
		expect(truncate(text, 200)).toBe(text);
	});
});

describe('plainText', () => {
	test('абзацы и переносы → строки, теги убраны, сущности раскрыты', () => {
		expect(plainText('<p>Купить &amp; <b>собрать</b></p><p>шаг&nbsp;2<br>шаг 3</p>')).toBe(
			'Купить & собрать\nшаг 2\nшаг 3',
		);
	});

	test('пустой стикер → пустая строка', () => {
		expect(plainText('<p></p><p> </p>')).toBe('');
		expect(plainText('')).toBe('');
	});

	test('div и li заканчивают строку; пустые строки сжаты; края обрезаны', () => {
		expect(plainText('<div>а</div><ul><li>б</li><li>в</li></ul>\n\n<p>г</p>')).toBe('а\nб\nв\nг');
		expect(plainText('  <p>  x  </p>  ')).toBe('x');
		expect(plainText('a<br/>b<BR />c')).toBe('a\nb\nc');
	});

	test('сущности: именованные, &#39;, числовые десятичные и шестнадцатеричные; неизвестная остаётся', () => {
		expect(plainText('&lt;a&gt; &quot;q&quot; it&#39;s &#1078; &#x436; &foo; &#99999999;')).toBe(
			'<a> "q" it\'s ж ж &foo;',
		);
	});

	test('раскрытые сущности не становятся тегами и не раскрываются дважды', () => {
		expect(plainText('&lt;b&gt;x&lt;/b&gt;')).toBe('<b>x</b>');
		expect(plainText('&amp;lt;')).toBe('&lt;');
	});

	test('имя сущности — не свойство прототипа', () => {
		expect(plainText('&Constructor; &toString; &__proto__;')).toBe(
			'&Constructor; &toString; &__proto__;',
		);
	});

	test('открывающий <p> переносит строку, литерального U+00A0 — пробел', () => {
		expect(plainText('a<p>b</p>')).toBe('a\nb');
		expect(plainText('a\u00a0b')).toBe('a b');
	});

	test('коды за пределами BMP раскрываются; суррогаты и коды выше U+10FFFF — пусто', () => {
		expect(plainText('&#x1F600;|&#xD800;|&#x110000;')).toBe('😀||');
	});
});
