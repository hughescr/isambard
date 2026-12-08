import { describe, test, expect } from 'bun:test';
import type { Finding } from '@/integrations/email/inbound-findings';
import type { InboundReview } from '@/integrations/email/inbound-review';
import { renderInboundPage } from '@/integrations/email/preview/inbound-render';
import { STYLE } from '@/integrations/email/preview/render';
import type { WildDuckEmailMetadata } from '@/integrations/email/wildduck-client';

const TOKEN = 'T'.repeat(43);
const ZWSP = '\u{200B}';
const RLO = '\u{202E}';
const CUT_TEXT = 'Izzy\'s default view ends here. Izzy reads the text below only if they open the full-body file — the classifier never saw it.';
const CARD_TEXT = 'The Discord card excerpt ends here.';
/** The rules the inbound page adds to the shared style. The chip is light text on dark red; the marks are dark text on light colours. */
const INBOUND_STYLE = `.chip{font:11px/1 ui-monospace,monospace;background:#b00020;color:#fff;border-radius:3px;padding:1px 3px;margin:0 1px;white-space:nowrap}
mark{background:#ffe08a;color:#1d1d1f}
mark.k-injection,mark.k-link-mismatch,mark.k-mixed-script{background:#ffb877}
mark.k-analysis-incomplete{background:#d3d6db}
.marker{display:block;margin:6px 0;padding:4px 8px;border-left:4px solid #b00020;background:#b0002022;font-weight:600}
.marker.card{border-left-color:#888;background:#8882;font-weight:400}
.label{font-weight:600;margin-bottom:2px}
.findings li{margin-bottom:.6em}`;

function email(overrides: Partial<WildDuckEmailMetadata> = {}): WildDuckEmailMetadata {
    return {
        uid:            7,
        messageId:      '<m@example.com>',
        from:           { name: 'Sam Smith', address: 'sam@example.com' },
        to:             [{ address: 'izzy@example.com' }, { name: 'Bee', address: 'bee@example.com' }],
        cc:             [],
        subject:        'Invoice',
        date:           new Date('2026-03-04T05:06:07.000Z'),
        bodyText:       'Hello',
        hasAttachments: false,
        headers:        {},
        attachments:    [],
        attachmentMeta: [],
        ...overrides,
    };
}

function finding(overrides: Partial<Finding> = {}): Finding {
    return { kind: 'injection', label: 'injection phrase', why: 'Why it matters.', heuristic: true, field: 'body', range: { start: 0, end: 1 }, evidence: 'x', ...overrides };
}

function review(body: string, findings: Finding[] = [], overrides: Partial<InboundReview> = {}): InboundReview {
    return { body, cutIndex: undefined, excerptEnd: body.length, findings, ...overrides };
}

function render(analysis: InboundReview, overrides: Partial<WildDuckEmailMetadata> = {}): string {
    return renderInboundPage(email(overrides), analysis, TOKEN);
}

/** The inside of the body `<pre>`, as the page has it. */
function bodyHtml(page: string): string {
    return /<pre class="body">\n([\s\S]*?)<\/pre>/u.exec(page)![1];
}

function unescapeHtml(html: string): string {
    return html.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', '\'').replaceAll('&amp;', '&');
}

/** The body text a page shows: markers and tags removed, entities decoded. */
function shownBody(page: string): string {
    return unescapeHtml(bodyHtml(page).replaceAll(/<span class="marker[^>]*>.*?<\/span>/gsu, '').replaceAll(/<[^<>]*>/gu, ''));
}

function section(page: string, heading: string): string {
    const start = page.indexOf(`<h2>${heading}`);
    const next = page.indexOf('<h2>', start + 1);
    return page.slice(start, next === -1 ? page.indexOf('</body>') : next);
}

function items(page: string): string[] {
    return [...section(page, 'Findings').matchAll(/<li>.*?<\/li>/gsu)].map(match => match[0]);
}

describe('renderInboundPage', () => {
    describe('the document', () => {
        test('is a complete page titled with the escaped subject', () => {
            const page = render(review('Hello'), { subject: '"><img src=x>' });

            expect(page.startsWith('<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>Inbound preview: &quot;&gt;&lt;img src=x&gt;</title>\n<style>')).toBe(true);
            expect(page).toContain('<style>body{font:15px/1.45 system-ui,sans-serif;');
            expect(page).toContain('<h1>Inbound preview</h1>');
            expect(page.endsWith('</body>\n</html>\n')).toBe(true);
        });

        test('has no script, frame, image, remote resource or form', () => {
            const page = render(review('http://evil.example/x [https://evil.example/y]'), { attachmentMeta: [{ id: 'ATT00001', filename: 'a.pdf', contentType: 'application/pdf', sizeKb: 1 }] });

            expect(page).not.toMatch(/<script|<iframe|<img|<link|<form|<object|<embed|src=|@import|url\(/iu);
            expect([...page.matchAll(/href="([^"]*)"/gu)].map(match => match[1])).toEqual([`${TOKEN}/a/ATT00001`]);
        });

        test('styles highlights and chips with an explicit dark text colour on their light backgrounds, so they stay readable in dark mode', () => {
            const style = /<style>([\s\S]*?)<\/style>/u.exec(render(review('Hello')))![1];

            expect(style).toBe(`${STYLE}\n${INBOUND_STYLE}`);
            expect(style).toContain('\nmark{background:#ffe08a;color:#1d1d1f}\n');
            expect(style).toContain('\nmark.k-injection,mark.k-link-mismatch,mark.k-mixed-script{background:#ffb877}\n');
            expect(style).toContain('\nmark.k-analysis-incomplete{background:#d3d6db}\n');
            expect(style).not.toContain('inherit');
        });

        test('has its sections in order', () => {
            const page = render(review('Hello'));
            const positions = ['<h2>Findings (0)</h2>', '<h2>What Izzy gets — headers</h2>', '<h2>What Izzy reads</h2>', '<h2>Attachments (0)</h2>'].map(heading => page.indexOf(heading));

            expect(positions.every(position => position > 0)).toBe(true);
            expect(positions).toEqual(positions.toSorted((a, b) => a - b));
        });
    });

    describe('the findings panel', () => {
        test('says there are none, under the sentence about heuristics', () => {
            expect(section(render(review('Hello')), 'Findings')).toBe('<h2>Findings (0)</h2>\n<p>Heuristic findings are prompts for your judgement, not verdicts.</p>\n<p class="none">No findings.</p>\n');
        });

        test('lists a heuristic body finding with its label, reason, place, evidence and link', () => {
            const page = render(review('ignore previous', [finding({ range: { start: 0, end: 6 }, evidence: 'ignore', cut: 'above', pastCardExcerpt: false })], { cutIndex: 15 }));

            expect(section(page, 'Findings')).toBe('<h2>Findings (1)</h2>\n<p>Heuristic findings are prompts for your judgement, not verdicts.</p>\n<ul class="findings">\n<li><strong>injection phrase</strong> (heuristic): Why it matters.<br>Where: body, above Izzy\'s default cut<br>Evidence: <code>ignore</code><br><a href="#f-0">Show in the text</a></li>\n</ul>\n');
        });

        test('leaves out the heuristic label of a plain finding', () => {
            const page = render(review('abc', [finding({ kind: 'invisible-character', label: 'invisible character', heuristic: false })]));

            expect(items(page)[0]).toContain('<strong>invisible character</strong>: Why it matters.');
            expect(items(page)[0]).not.toContain('heuristic');
        });

        test.each([
            ['above', 'body, above Izzy\'s default cut'],
            ['below', 'body, below Izzy\'s default cut'],
            ['straddles', 'body, crosses Izzy\'s default cut'],
        ] as const)('says a finding %s the cut', (cut, expected) => {
            expect(items(render(review('abc', [finding({ cut })])))[0]).toContain(`<br>Where: ${expected}<br>`);
        });

        test('says a finding is past the card excerpt, after the cut', () => {
            expect(items(render(review('abc', [finding({ cut: 'below', pastCardExcerpt: true })])))[0]).toContain('<br>Where: body, below Izzy\'s default cut, past the Discord card excerpt<br>');
            expect(items(render(review('abc', [finding({ pastCardExcerpt: true })])))[0]).toContain('<br>Where: body, past the Discord card excerpt<br>');
        });

        test('says only "body" for a body finding with no position flags', () => {
            expect(items(render(review('abc', [finding({ pastCardExcerpt: false })])))[0]).toContain('<br>Where: body<br>');
        });

        test.each(['subject', 'from', 'attachment'] as const)('names the %s field, with no link into the text', (field) => {
            const { range: _range, ...rest } = finding({ field });
            const [entry] = items(render(review('abc', [rest])));

            expect(entry).toContain(`<br>Where: ${field}<br>Evidence:`);
            expect(entry).not.toContain('href');
        });

        test('lists a body finding without a range with no link, as it has nothing to link to', () => {
            const { range: _range, ...unchecked } = finding({ kind: 'analysis-incomplete', label: 'unchecked part', heuristic: false, evidence: '' });
            const [entry] = items(render(review('abc', [unchecked])));

            expect(entry).toBe('<li><strong>unchecked part</strong>: Why it matters.<br>Where: body</li>');
        });

        test('marks the range of an unchecked part with its own class and links to it', () => {
            const page = render(review('abcd', [finding({ kind: 'analysis-incomplete', label: 'unchecked part', heuristic: false, range: { start: 1, end: 3 }, evidence: '' })]));

            expect(bodyHtml(page)).toBe('a<mark id="f-0" class="k-analysis-incomplete" data-f="0">bc</mark>d');
            expect(items(page)[0]).toContain('<a href="#f-0">Show in the text</a>');
        });

        test('gives no link to a finding about another field, even if it carries a range', () => {
            const entry = items(render(review('abc', [finding({ field: 'subject', range: { start: 0, end: 1 } })])))[0];

            expect(entry).not.toContain('href');
        });

        test('puts each listed finding on its own line', () => {
            const page = render(review('abc', [finding({ evidence: 'e1' }), finding({ evidence: 'e2' })]));

            expect(section(page, 'Findings')).toContain('</li>\n<li>');
        });

        test('leaves out the evidence line of a finding with none', () => {
            expect(items(render(review('abc', [finding({ evidence: '' })])))[0]).not.toContain('Evidence');
        });

        test('numbers the links by position in the findings, not among the body findings', () => {
            const { range: _range, ...subject } = finding({ field: 'subject' });
            const page = render(review('abc', [subject, finding()]));

            expect(items(page).map(entry => /href="([^"]*)"/u.exec(entry)?.[1])).toEqual([undefined, '#f-1']);
        });

        test('escapes the label, reason and evidence', () => {
            const page = render(review('abc', [finding({ label: '<b>l</b>', why: '<i>why</i>', evidence: '<script>alert(1)</script>' })]));

            expect(section(page, 'Findings')).toContain('<strong>&lt;b&gt;l&lt;/b&gt;</strong> (heuristic): &lt;i&gt;why&lt;/i&gt;');
            expect(section(page, 'Findings')).toContain('<code>&lt;script&gt;alert(1)&lt;/script&gt;</code>');
            expect(page).not.toContain('<script>');
        });

        test('draws invisible characters in the evidence as chips', () => {
            expect(items(render(review('abc', [finding({ evidence: `a${ZWSP}${RLO}b` })])))[0]).toContain('<code>a<span class="chip">U+200B</span><span class="chip">U+202E</span>b</code>');
        });

        test('keeps evidence of exactly 200 characters whole and cuts a longer one with a visible mark', () => {
            const whole = items(render(review('abc', [finding({ evidence: 'e'.repeat(200) })])))[0];
            const cut = items(render(review('abc', [finding({ evidence: 'e'.repeat(201) })])))[0];

            expect(whole).toContain(`<code>${'e'.repeat(200)}</code>`);
            expect(cut).toContain(`<code>${'e'.repeat(200)}…</code>`);
        });

        test('counts evidence in characters, never splitting one', () => {
            const emoji = '😀';
            const entry = items(render(review('abc', [finding({ evidence: emoji.repeat(201) })])))[0];

            expect(entry).toContain(`<code>${emoji.repeat(200)}…</code>`);
        });

        test('lists 200 findings without a note', () => {
            const page = render(review('abc', Array.from({ length: 200 }, () => finding())));

            expect(items(page)).toHaveLength(200);
            expect(page).toContain('<h2>Findings (200)</h2>');
            expect(page).not.toContain('not listed');
        });

        test('lists the first 200 of more and says how many it left out', () => {
            const many = Array.from({ length: 205 }, (_unused, index) => finding({ evidence: `e${index}` }));
            const page = render(review('abc', many));

            expect(items(page)).toHaveLength(200);
            expect(items(page)[199]).toContain('<code>e199</code>');
            expect(page).toContain('<h2>Findings (205)</h2>');
            expect(section(page, 'Findings')).toContain('</ul>\n<p>5 more not listed: 5 injection phrase</p>\n');
        });

        describe('fairness between the body and the other fields', () => {
            const plain = (field: 'subject' | 'from' | 'attachment', label: string, evidence: string): Finding => {
                const { range: _range, ...rest } = finding({ field, label, evidence });
                return rest;
            };

            test('lists 201 body findings as 200 and one not listed, with its label', () => {
                const page = render(review('abc', Array.from({ length: 201 }, (_unused, index) => finding({ label: index === 200 ? 'last one' : 'body one', evidence: `e${index}` }))));

                expect(items(page)).toHaveLength(200);
                expect(section(page, 'Findings')).toContain('</ul>\n<p>1 more not listed: 1 last one</p>\n');
            });

            test('lists every finding outside the body even when body findings fill the 200', () => {
                const outside = [plain('subject', 'subject one', 'S'), plain('from', 'from one', 'F'), plain('attachment', 'attachment one', 'A')];
                const page = render(review('abc', [...Array.from({ length: 300 }, () => finding()), ...outside]));

                expect(items(page)).toHaveLength(203);
                expect(items(page).slice(0, 3).map(entry => /<strong>(.*?)<\/strong>/u.exec(entry)![1])).toEqual(['subject one', 'from one', 'attachment one']);
                expect(items(page).slice(3).every(entry => entry.includes('<strong>injection phrase</strong>'))).toBe(true);
                expect(section(page, 'Findings')).toContain('</ul>\n<p>100 more not listed: 100 injection phrase</p>\n');
            });

            test('lists 100 findings outside the body without a note', () => {
                const page = render(review('abc', Array.from({ length: 100 }, (_unused, index) => plain('attachment', 'attachment one', `n${index}`))));

                expect(items(page)).toHaveLength(100);
                expect(page).not.toContain('not listed');
            });

            test('lists the first 100 findings outside the body and counts the rest', () => {
                const page = render(review('abc', Array.from({ length: 101 }, (_unused, index) => plain('attachment', 'attachment one', `n${index}`))));

                expect(items(page)).toHaveLength(100);
                expect(items(page)[99]).toContain('<code>n99</code>');
                expect(section(page, 'Findings')).toContain('</ul>\n<p>1 more not listed: 1 attachment one</p>\n');
            });

            test('counts the omitted findings per label, the most first, as the labels are given', () => {
                const noise = Array.from({ length: 538 }, () => finding({ kind: 'invisible-character', label: 'invisible character', range: { start: 0, end: 0 } }));
                const page = render(review('abc', [...noise, finding({ label: 'injection phrase' }), finding({ label: 'injection phrase' })]));

                expect(items(page)).toHaveLength(200);
                expect(section(page, 'Findings')).toContain('</ul>\n<p>340 more not listed: 338 invisible character, 2 injection phrase</p>\n');
            });

            test('sorts the omitted counts from most to least, whatever order the labels first appear in', () => {
                const labelled = (label: string): Finding => finding({ label });
                const omitted = [labelled('a'), labelled('b'), labelled('b'), labelled('c'), labelled('b'), labelled('c'), labelled('d'), labelled('d')];
                const page = render(review('abc', [...Array.from({ length: 200 }, () => finding()), ...omitted]));

                expect(section(page, 'Findings')).toContain('</ul>\n<p>8 more not listed: 3 b, 2 c, 2 d, 1 a</p>\n');
            });

            test('counts the omitted ones of both groups together, escaping the labels and keeping first-seen order for equal counts', () => {
                const outside = Array.from({ length: 101 }, (_unused, index) => plain('subject', index === 100 ? '<odd> label' : 'subject one', `s${index}`));
                const body = Array.from({ length: 201 }, (_unused, index) => finding({ label: index === 200 ? 'body one' : 'body filler' }));
                const page = render(review('abc', [...body, ...outside]));

                expect(section(page, 'Findings')).toContain('</ul>\n<p>2 more not listed: 1 &lt;odd&gt; label, 1 body one</p>\n');
            });

            test('says how many findings there are in all', () => {
                const page = render(review('abc', [...Array.from({ length: 201 }, () => finding()), plain('subject', 'subject one', 'S')]));

                expect(page).toContain('<h2>Findings (202)</h2>');
            });
        });
    });

    describe('the header lines', () => {
        test('are the lines Izzy gets before the body, in one block', () => {
            const page = render(review('Hello'));

            expect(section(page, 'What Izzy gets — headers')).toBe('<h2>What Izzy gets — headers</h2>\n<pre class="headers">From: Sam Smith &lt;sam@example.com&gt;\nTo: izzy@example.com, Bee &lt;bee@example.com&gt;\nSubject: Invoice\nDate: 2026-03-04T05:06:07.000Z</pre>\n');
        });

        test('include the Cc line when there is one', () => {
            const page = render(review('Hello'), { cc: [{ address: 'cc@example.com' }] });

            expect(section(page, 'What Izzy gets — headers')).toContain('\nCc: cc@example.com\nSubject: Invoice');
        });

        test('escape the subject and draw invisible characters as chips', () => {
            const page = render(review('Hello'), { subject: `<b>${ZWSP}x` });

            expect(section(page, 'What Izzy gets — headers')).toContain('\nSubject: &lt;b&gt;<span class="chip">U+200B</span>x\n');
        });

        test('stop at the first blank line even when the subject holds line breaks', () => {
            const page = render(review('Hello'), { subject: 'a\n\nb' });

            expect(section(page, 'What Izzy gets — headers')).toContain('Subject: a\n\nb\nDate:');
            expect(section(page, 'What Izzy gets — headers')).not.toContain('Hello');
        });
    });

    describe('the text Izzy reads', () => {
        test('is the uncut body in one block under its label and the note about chips', () => {
            const page = render(review('Hello\nthere'));

            expect(section(page, 'What Izzy reads')).toBe('<h2>What Izzy reads</h2>\n<p>Chips such as U+200B stand for invisible characters that are in the text Izzy reads.</p>\n<p class="label">Izzy sees this by default</p>\n<pre class="body">\nHello\nthere</pre>\n');
        });

        test('keeps a leading line break, which the browser would drop right after the tag', () => {
            expect(bodyHtml(render(review('\nx')))).toBe('\nx');
        });

        test('escapes markup in the body, including a forged close of the block and a forged mark', () => {
            const body = '</pre><script>alert(1)</script><mark id="f-0">';
            const page = render(review(body));

            expect(page).not.toContain('<script>');
            expect(page).not.toContain('<mark');
            expect(page.match(/<\/pre>/gu)).toHaveLength(2);
            expect(bodyHtml(page)).toBe('&lt;/pre&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;mark id=&quot;f-0&quot;&gt;');
            expect(shownBody(page)).toBe(body);
        });

        test('wraps a finding range in a mark with its id, kind and index', () => {
            const page = render(review('abcdefg', [finding({ range: { start: 2, end: 5 } })]));

            expect(bodyHtml(page)).toBe('ab<mark id="f-0" class="k-injection" data-f="0">cde</mark>fg');
        });

        test('escapes the text inside a mark', () => {
            const page = render(review('a<b>&c', [finding({ range: { start: 1, end: 4 } })]));

            expect(bodyHtml(page)).toBe('a<mark id="f-0" class="k-injection" data-f="0">&lt;b&gt;</mark>&amp;c');
        });

        test('marks a range at the very start and at the very end', () => {
            expect(bodyHtml(render(review('abc', [finding({ range: { start: 0, end: 3 } })])))).toBe('<mark id="f-0" class="k-injection" data-f="0">abc</mark>');
        });

        test('gives one mark to identical ranges, with the other ids as empty anchors before it', () => {
            const findings = [finding({ range: { start: 2, end: 5 } }), finding({ kind: 'link-mismatch', range: { start: 2, end: 5 } })];
            const page = render(review('abcdefg', findings));

            expect(bodyHtml(page)).toBe('ab<a id="f-1"></a><mark id="f-0" class="k-injection" data-f="0 1">cde</mark>fg');
            expect(shownBody(page)).toBe('abcdefg');
        });

        test('splits nested ranges, so each character appears once and the inner mark carries both indexes', () => {
            const findings = [finding({ kind: 'link-mismatch', range: { start: 1, end: 6 } }), finding({ range: { start: 2, end: 4 } })];
            const page = render(review('abcdefg', findings));

            expect(bodyHtml(page)).toBe('a<mark id="f-0" class="k-link-mismatch" data-f="0">b</mark><mark id="f-1" class="k-link-mismatch" data-f="0 1">cd</mark><mark class="k-link-mismatch" data-f="0">ef</mark>g');
            expect(shownBody(page)).toBe('abcdefg');
        });

        test('splits overlapping ranges, so each character appears once', () => {
            const findings = [finding({ range: { start: 0, end: 4 } }), finding({ kind: 'bidi-control', range: { start: 2, end: 6 } })];
            const page = render(review('abcdefg', findings));

            expect(bodyHtml(page)).toBe('<mark id="f-0" class="k-injection" data-f="0">ab</mark><mark id="f-1" class="k-injection" data-f="0 1">cd</mark><mark class="k-bidi-control" data-f="1">ef</mark>g');
            expect(shownBody(page)).toBe('abcdefg');
        });

        test('lists the covering indexes and takes the kind from the lowest finding, whichever range opened first', () => {
            const findings = [finding({ range: { start: 2, end: 5 } }), finding({ kind: 'link-mismatch', range: { start: 0, end: 6 } })];

            expect(bodyHtml(render(review('abcdefg', findings)))).toBe('<mark id="f-1" class="k-link-mismatch" data-f="1">ab</mark><mark id="f-0" class="k-injection" data-f="0 1">cde</mark><mark class="k-link-mismatch" data-f="1">f</mark>g');
        });

        test('keeps adjacent ranges as two marks', () => {
            const findings = [finding({ range: { start: 0, end: 2 } }), finding({ kind: 'link-mismatch', range: { start: 2, end: 4 } })];
            const page = render(review('abcd', findings));

            expect(bodyHtml(page)).toBe('<mark id="f-0" class="k-injection" data-f="0">ab</mark><mark id="f-1" class="k-link-mismatch" data-f="1">cd</mark>');
        });

        test('orders the indexes by finding, not by where the ranges start', () => {
            const findings = [finding({ range: { start: 4, end: 6 } }), finding({ range: { start: 0, end: 2 } })];

            expect(bodyHtml(render(review('abcdef', findings)))).toBe('<mark id="f-1" class="k-injection" data-f="1">ab</mark>cd<mark id="f-0" class="k-injection" data-f="0">ef</mark>');
        });

        test('emits an anchor, and no mark, for an empty range', () => {
            expect(bodyHtml(render(review('abcdef', [finding({ range: { start: 3, end: 3 } })])))).toBe('abc<a id="f-0"></a>def');
            expect(bodyHtml(render(review('abc', [finding({ range: { start: 3, end: 3 } })])))).toBe('abc<a id="f-0"></a>');
            expect(bodyHtml(render(review('abc', [finding({ range: { start: 0, end: 0 } })])))).toBe('<a id="f-0"></a>abc');
        });

        test('wraps nothing for a finding with no range, or one of another field', () => {
            const { range: _range, ...unranged } = finding();
            const page = render(review('abc', [unranged, finding({ field: 'subject' })]));

            expect(bodyHtml(page)).toBe('abc');
        });

        test.each(['past-card-excerpt', 'past-default-cut'] as const)('does not wrap the whole tail for %s', (kind) => {
            const page = render(review('abcdef', [finding({ kind, range: { start: 3, end: 6 } })]));

            expect(bodyHtml(page)).not.toContain('<mark');
            expect(shownBody(page)).toBe('abcdef');
        });

        test('keeps every character once when many ranges pile up on a hostile body', () => {
            const body = `<b>${ZWSP}x</b>&amp; ${RLO}tail`;
            const findings = [
                finding({ range: { start: 0, end: 8 } }),
                finding({ kind: 'invisible-character', range: { start: 3, end: 4 } }),
                finding({ kind: 'link-mismatch', range: { start: 2, end: 12 } }),
                finding({ range: { start: 5, end: 5 } }),
                finding({ range: { start: 8, end: 8 } }),
                finding({ kind: 'bidi-control', range: { start: 15, end: 16 } }),
            ];
            const page = render(review(body, findings, { cutIndex: 6, excerptEnd: 10 }));

            expect(shownBody(page).replaceAll('U+200B', ZWSP).replaceAll('U+202E', RLO)).toBe(body);
        });
    });

    describe('the markers', () => {
        test('puts the default-cut marker at the cut, with the cut finding\'s id', () => {
            const cutFinding = finding({ kind: 'past-default-cut', range: { start: 3, end: 8 } });
            const page = render(review('abcdefgh', [cutFinding], { cutIndex: 3 }));

            expect(bodyHtml(page)).toBe(`abc<span class="marker cut" id="f-0">${CUT_TEXT}</span>defgh`);
        });

        test('has no id on a cut marker when there is no such finding', () => {
            expect(bodyHtml(render(review('abcdefgh', [], { cutIndex: 3 })))).toBe(`abc<span class="marker cut">${CUT_TEXT}</span>defgh`);
        });

        test('shows no cut marker when the body was not cut', () => {
            expect(render(review('abc'))).not.toContain('marker cut');
        });

        test('puts the cut marker first when the cut is at index 0', () => {
            expect(bodyHtml(render(review('abc', [], { cutIndex: 0 })))).toBe(`<span class="marker cut">${CUT_TEXT}</span>abc`);
        });

        test('puts the cut marker last when the cut is at the end of the body', () => {
            expect(bodyHtml(render(review('abc', [], { cutIndex: 3 })))).toBe(`abc<span class="marker cut">${CUT_TEXT}</span>`);
        });

        test('puts the card marker at the end of the excerpt, with its finding\'s id', () => {
            const cardFinding = finding({ kind: 'past-card-excerpt', range: { start: 2, end: 6 } });

            expect(bodyHtml(render(review('abcdef', [cardFinding], { excerptEnd: 2 })))).toBe(`ab<span class="marker card" id="f-0">${CARD_TEXT}</span>cdef`);
        });

        test('has no id on a card marker when there is no such finding', () => {
            expect(bodyHtml(render(review('abcdef', [], { excerptEnd: 2 })))).toBe(`ab<span class="marker card">${CARD_TEXT}</span>cdef`);
        });

        test('shows no card marker when the excerpt reaches the end of the body', () => {
            expect(render(review('abc', [], { excerptEnd: 3 }))).not.toContain('marker card');
        });

        test('puts the card marker first when the excerpt is empty', () => {
            expect(bodyHtml(render(review('abc', [], { excerptEnd: 0 })))).toBe(`<span class="marker card">${CARD_TEXT}</span>abc`);
        });

        test('shows both markers at one place, the cut first, when the cut is the excerpt end', () => {
            expect(bodyHtml(render(review('abcdef', [], { cutIndex: 4, excerptEnd: 4 })))).toBe(`abcd<span class="marker cut">${CUT_TEXT}</span><span class="marker card">${CARD_TEXT}</span>ef`);
        });

        test('shows both markers in body order when the excerpt ends first', () => {
            expect(bodyHtml(render(review('abcdef', [], { cutIndex: 5, excerptEnd: 2 })))).toBe(`ab<span class="marker card">${CARD_TEXT}</span>cde<span class="marker cut">${CUT_TEXT}</span>f`);
        });

        test('splits a mark the cut falls inside, the second half keeping the finding\'s index', () => {
            const findings = [finding({ range: { start: 1, end: 5 } })];
            const page = render(review('abcdef', findings, { cutIndex: 3 }));

            expect(bodyHtml(page)).toBe(`a<mark id="f-0" class="k-injection" data-f="0">bc</mark><span class="marker cut">${CUT_TEXT}</span><mark class="k-injection" data-f="0">de</mark>f`);
        });

        test('links a position finding to its marker and still reproduces the body', () => {
            const findings = [finding({ kind: 'past-default-cut', range: { start: 3, end: 6 } })];
            const page = render(review('abcdef', findings, { cutIndex: 3 }));

            expect(items(page)[0]).toContain('<a href="#f-0">Show in the text</a>');
            expect(bodyHtml(page)).toContain('id="f-0"');
            expect(shownBody(page)).toBe('abcdef');
        });
    });

    describe('invisible characters in the text', () => {
        test('are drawn as chips inside a finding of a character kind', () => {
            const page = render(review(`a${ZWSP}b`, [finding({ kind: 'invisible-character', range: { start: 1, end: 2 } })]));

            expect(bodyHtml(page)).toBe('a<mark id="f-0" class="k-invisible-character" data-f="0"><span class="chip">U+200B</span></mark>b');
            expect(shownBody(page)).toBe('aU+200Bb');
        });

        test.each([
            ['invisible-character', ZWSP, 'U+200B'],
            ['bidi-control', RLO, 'U+202E'],
            ['control-character', '\u{0007}', 'U+0007'],
            ['tag-character', '\u{E0041}', 'U+E0041'],
        ] as const)('are drawn for %s findings', (kind, character, label) => {
            const range = { start: 0, end: character.length };
            const page = render(review(character, [finding({ kind, range })]));

            expect(bodyHtml(page)).toContain(`<span class="chip">${label}</span>`);
            expect(bodyHtml(page)).not.toContain(character);
        });

        test.each(['mixed-script', 'link-mismatch', 'injection', 'attachment'] as const)('are left as they are inside a %s finding', (kind) => {
            const page = render(review(`a${ZWSP}b`, [finding({ kind, range: { start: 0, end: 3 } })]));

            expect(bodyHtml(page)).not.toContain('chip');
            expect(bodyHtml(page)).toContain(ZWSP);
        });

        test('are left as they are outside every finding, so an emoji joiner stays', () => {
            const family = '👨\u{200D}👩';
            const page = render(review(`${family}${ZWSP}`, [finding({ kind: 'invisible-character', range: { start: 10, end: 10 } })]));

            expect(bodyHtml(page)).toContain(family);
            expect(bodyHtml(page)).not.toContain('chip');
        });

        test('are drawn only in the part of a mixed finding that a character finding covers', () => {
            const body = `A${ZWSP}B${ZWSP}C`;
            const findings = [finding({ range: { start: 0, end: 5 } }), finding({ kind: 'invisible-character', range: { start: 1, end: 2 } })];
            const page = render(review(body, findings));

            expect(bodyHtml(page)).toBe(`<mark id="f-0" class="k-injection" data-f="0">A</mark><mark id="f-1" class="k-injection" data-f="0 1"><span class="chip">U+200B</span></mark><mark class="k-injection" data-f="0">B${ZWSP}C</mark>`);
        });

        test('leave newlines and tabs as they are inside a character finding', () => {
            const page = render(review(`${ZWSP}\n\t`, [finding({ kind: 'invisible-character', range: { start: 0, end: 3 } })]));

            expect(bodyHtml(page)).toBe('<mark id="f-0" class="k-invisible-character" data-f="0"><span class="chip">U+200B</span>\n\t</mark>');
        });
    });

    describe('the attachments', () => {
        test('says there are none', () => {
            expect(section(render(review('abc')), 'Attachments')).toBe('<h2>Attachments (0)</h2>\n<p>Izzy gets these files. The classifier never saw them. Name and type are as the sender declared them.</p>\n<p class="none">No attachments.</p>\n');
        });

        test('lists name, declared type, size and a relative download link', () => {
            const page = render(review('abc'), { attachmentMeta: [
                { id: 'ATT00001', filename: 'report.pdf', contentType: 'application/pdf', sizeKb: 2 },
                { id: 'ATT00002', filename: 'tiny.txt', contentType: 'text/plain', sizeKb: 0 },
            ] });

            expect(section(page, 'Attachments')).toBe(`<h2>Attachments (2)</h2>\n<p>Izzy gets these files. The classifier never saw them. Name and type are as the sender declared them.</p>\n<table class="attachments">\n<tr><td><a href="${TOKEN}/a/ATT00001" download>report.pdf</a></td><td>application/pdf</td><td>2.0 KB</td><td>—</td></tr>\n<tr><td><a href="${TOKEN}/a/ATT00002" download>tiny.txt</a></td><td>text/plain</td><td>0 B</td><td>—</td></tr>\n</table>\n`);
        });

        test('works the size out from kilobytes of 1,024 bytes', () => {
            const page = render(review('abc'), { attachmentMeta: [
                { id: 'ATT00001', filename: 'one.bin', contentType: 'application/octet-stream', sizeKb: 1 },
                { id: 'ATT00002', filename: 'big.bin', contentType: 'application/octet-stream', sizeKb: 100 },
            ] });

            expect(section(page, 'Attachments')).toContain('<td>1.0 KB</td>');
            expect(section(page, 'Attachments')).toContain('<td>100.0 KB</td>');
        });

        describe('warnings', () => {
            const attachmentMeta = [
                { id: 'ATT00001', filename: 'invoice.pdf.exe', contentType: 'application/pdf', sizeKb: 1 },
                { id: 'ATT00002', filename: 'fine.txt', contentType: 'text/plain', sizeKb: 1 },
                { id: 'ATT00003', filename: 'invoice.pdf.exe', contentType: 'application/pdf', sizeKb: 1 },
            ];
            const warn = (attachmentIndex: number | undefined, why: string, overrides: Partial<Finding> = {}): Finding => {
                const { range: _range, ...rest } = finding({ field: 'attachment', kind: 'attachment', label: 'suspicious attachment', why, evidence: 'invoice.pdf.exe', attachmentIndex, ...overrides });
                return rest;
            };
            const cells = (page: string): string[] => [...section(page, 'Attachments').matchAll(/<tr>.*?<td>([^<]*(?:<br>[^<]*)*)<\/td><\/tr>/gu)].map(match => match[1]);

            test('show the reason of every finding for that attachment in its own row, "—" when there is none', () => {
                const page = render(review('abc', [warn(0, 'Two extensions.'), warn(0, 'Name ends in a dot.')]), { attachmentMeta });

                expect(cells(page)).toEqual(['Two extensions.<br>Name ends in a dot.', '—', '—']);
            });

            test('go to the row of their own attachment when two attachments have the same name', () => {
                const page = render(review('abc', [warn(0, 'First one.'), warn(2, 'Third one.'), warn(2, 'Third again.')]), { attachmentMeta });

                expect(cells(page)).toEqual(['First one.', '—', 'Third one.<br>Third again.']);
            });

            test('show a warning about a name too long to check in its own row, whatever evidence it has', () => {
                const name = `${'a'.repeat(300)}.exe`;
                const page = render(review('abc', [warn(1, 'The file name is too long to check and was not checked.', { evidence: name.slice(0, 255) })]), { attachmentMeta: [
                    attachmentMeta[1],
                    { id: 'ATT00004', filename: name, contentType: 'text/plain', sizeKb: 1 },
                ] });

                expect(cells(page)).toEqual(['—', 'The file name is too long to check and was not checked.']);
            });

            test('show a warning with empty evidence in its own row', () => {
                const page = render(review('abc', [warn(1, 'Only the first 500 were listed.', { kind: 'analysis-incomplete', evidence: '' })]), { attachmentMeta });

                expect(cells(page)).toEqual(['—', 'Only the first 500 were listed.', '—']);
            });

            test('escape the reason', () => {
                const page = render(review('abc', [warn(0, '<b>"x"</b> & \'y\'')]), { attachmentMeta: [attachmentMeta[0]] });

                expect(cells(page)).toEqual(['&lt;b&gt;&quot;x&quot;&lt;/b&gt; &amp; &#39;y&#39;']);
            });

            test('ignore findings of other fields, and attachment findings with no index or an index of no attachment', () => {
                const { range: _range, ...subject } = finding({ field: 'subject', why: 'Subject one.', evidence: 'invoice.pdf.exe', attachmentIndex: 0 });
                const page = render(review('abc', [subject, finding({ why: 'Body one.', evidence: 'invoice.pdf.exe', attachmentIndex: 0 }), warn(undefined, 'No index.'), warn(1, 'No such attachment.')]), { attachmentMeta: [attachmentMeta[0]] });

                expect(cells(page)).toEqual(['—']);
            });

            test('are still listed in the findings panel', () => {
                const page = render(review('abc', [warn(0, 'Two extensions.')]), { attachmentMeta: [attachmentMeta[0]] });

                expect(items(page)).toHaveLength(1);
            });
        });

        test('escapes the name and type and draws invisible characters as chips', () => {
            const page = render(review('abc'), { attachmentMeta: [{ id: 'ATT00001', filename: `<i>${RLO}fdp.exe`, contentType: `text/<b>${ZWSP}`, sizeKb: 1 }] });

            expect(section(page, 'Attachments')).toContain(`<a href="${TOKEN}/a/ATT00001" download>&lt;i&gt;<span class="chip">U+202E</span>fdp.exe</a></td><td>text/&lt;b&gt;<span class="chip">U+200B</span></td>`);
            expect(page).not.toContain('<i>');
        });
    });

    describe('a body with very many findings', () => {
        const notice = (total: number): string => `<p><strong>Only the first 2000 of ${total} highlights are drawn in the text below.</strong></p>\n`;
        /** `count` findings, each over the `x` of one `xy` pair, so no two touch. */
        const separated = (count: number, overrides: Partial<Finding> = {}): Finding[] => Array.from({ length: count }, (_unused, index) => finding({ range: { start: 2 * index, end: 2 * index + 1 }, evidence: 'x', ...overrides }));
        const marks = (page: string): number => bodyHtml(page).split('<mark').length - 1;

        test('draws 2000 highlights with no notice', () => {
            const page = render(review('xy'.repeat(2000), separated(2000)));

            expect(marks(page)).toBe(2000);
            expect(page).not.toContain('Only the first');
            expect(shownBody(page)).toBe('xy'.repeat(2000));
        });

        test('draws the first 2000 of 2001 highlights and says so, directly above the body', () => {
            const page = render(review('xy'.repeat(2001), separated(2001)));

            expect(marks(page)).toBe(2000);
            expect(section(page, 'What Izzy reads')).toContain(`<p class="label">Izzy sees this by default</p>\n${notice(2001)}<pre class="body">\n`);
            expect(bodyHtml(page)).toContain('id="f-1999"');
            expect(bodyHtml(page)).not.toContain('id="f-2000"');
            expect(shownBody(page)).toBe('xy'.repeat(2001));
        });

        test('keeps the ones first in the body, whatever their order among the findings, and gives the others no link into the text', () => {
            const page = render(review('xy'.repeat(2001), separated(2001).toReversed()));

            expect(marks(page)).toBe(2000);
            expect(bodyHtml(page)).not.toContain('id="f-0"');
            expect(bodyHtml(page)).toContain('id="f-1"');
            expect(items(page)[0]).not.toContain('href');
            expect(items(page)[1]).toContain('<a href="#f-1">Show in the text</a>');
        });

        test('does not count findings with no mark, nor the two position findings, towards the 2000', () => {
            const { range: _range, ...subject } = finding({ field: 'subject' });
            const position = [finding({ kind: 'past-card-excerpt', range: { start: 0, end: 4000 } }), finding({ kind: 'past-default-cut', range: { start: 0, end: 4000 } })];
            const page = render(review('xy'.repeat(2000), [...separated(2000), subject, ...position]));

            expect(marks(page)).toBe(2000);
            expect(page).not.toContain('Only the first');
        });

        test('still draws a chip for every invisible character inside a character finding that has no highlight', () => {
            const body = `${'xy'.repeat(2000)}${ZWSP}z${ZWSP}${RLO}`;
            const findings = [
                ...separated(2000),
                finding({ kind: 'invisible-character', range: { start: 4000, end: 4001 } }),
                finding({ kind: 'bidi-control', range: { start: 4003, end: 4004 } }),
            ];
            const page = render(review(body, findings));

            expect(section(page, 'What Izzy reads')).toContain(notice(2002));
            expect(marks(page)).toBe(2000);
            expect(bodyHtml(page).endsWith('</mark>y<span class="chip">U+200B</span>z\u{200B}<span class="chip">U+202E</span>')).toBe(true);
        });

        test('keeps an emoji joiner as it is while highlights are capped', () => {
            const family = '👨\u{200D}👩';
            const page = render(review(`${'xy'.repeat(2001)}${family}`, separated(2001)));

            expect(section(page, 'What Izzy reads')).toContain(notice(2001));
            expect(bodyHtml(page).endsWith(`xy${family}`)).toBe(true);
            expect(bodyHtml(page)).not.toContain('chip');
        });

        test('renders 20,000 separated findings with the first 2000 drawn and the rest counted', () => {
            // The old per-boundary filtering was quadratic (50,000 findings took ~50 s); this renders in a few ms.
            const count = 20_000;
            const body = 'xy'.repeat(count);
            const page = render(review(body, separated(count)));

            expect(marks(page)).toBe(2000);
            expect(section(page, 'What Izzy reads')).toContain(notice(count));
            expect(shownBody(page)).toBe(body);
            expect(items(page)).toHaveLength(200);
            expect(section(page, 'Findings')).toContain('</ul>\n<p>19800 more not listed: 19800 injection phrase</p>\n');
        });
    });
});
