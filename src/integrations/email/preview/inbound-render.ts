import { formatAttachmentSize } from '../draft-summary';
import { formatEmailContentLines } from '../email-content-lines';
import { invisibleLabel, type Finding, type FindingKind } from '../inbound-findings';
import type { InboundReview } from '../inbound-review';
import type { WildDuckEmailMetadata } from '../wildduck-client';
import { STYLE, escapeHtml } from './render';

/** The most body findings the panel lists; the rest are counted by label, never dropped silently. */
const LISTED_BODY_FINDINGS_LIMIT = 200;
/** The most findings about the subject, sender and attachments the panel lists, on top of the body ones. */
const LISTED_OTHER_FINDINGS_LIMIT = 100;
/** The most body findings that get a `<mark>`; the text is rendered in one sweep, but a hostile body can still carry endless findings. */
const HIGHLIGHT_LIMIT = 2000;
/** What an attachment's warnings cell shows when it has none. */
const NO_WARNINGS = '—';
/** The most characters of a finding's evidence the panel shows. */
const EVIDENCE_LIMIT = 200;

/** The two kinds whose range runs to the end of the text; the markers show them instead of a mark. */
const POSITION_KINDS: ReadonlySet<FindingKind> = new Set<FindingKind>(['past-card-excerpt', 'past-default-cut']);
/** The kinds that flag invisible characters, which are drawn as chips inside their range. */
const CHARACTER_KINDS: ReadonlySet<FindingKind> = new Set<FindingKind>(['invisible-character', 'bidi-control', 'control-character', 'tag-character']);

const CUT_WORDS: Record<NonNullable<Finding['cut']>, string> = {
    above:     'above Izzy\'s default cut',
    below:     'below Izzy\'s default cut',
    straddles: 'crosses Izzy\'s default cut',
};

const CUT_MARKER_TEXT = 'Izzy\'s default view ends here. Izzy reads the text below only if they open the full-body file — the classifier never saw it.';
const CARD_MARKER_TEXT = 'The Discord card excerpt ends here.';

const INBOUND_STYLE = `.chip{font:11px/1 ui-monospace,monospace;background:#b00020;color:#fff;border-radius:3px;padding:1px 3px;margin:0 1px;white-space:nowrap}
mark{background:#ffe08a;color:#1d1d1f}
mark.k-injection,mark.k-link-mismatch,mark.k-mixed-script{background:#ffb877}
mark.k-analysis-incomplete{background:#d3d6db}
.marker{display:block;margin:6px 0;padding:4px 8px;border-left:4px solid #b00020;background:#b0002022;font-weight:600}
.marker.card{border-left-color:#888;background:#8882;font-weight:400}
.label{font-weight:600;margin-bottom:2px}
.findings li{margin-bottom:.6em}`;

/** A code point shown as its `U+XXXX` label. */
function chip(label: string): string {
    return `<span class="chip">${label}</span>`;
}

/** `text` escaped, with every invisible character drawn as a chip instead. */
function withChips(text: string): string {
    let html = '';
    let plain = '';
    for(const character of text) {
        const label = invisibleLabel(character.codePointAt(0)!);
        if(label === undefined) {
            plain += character;
        } else {
            html += escapeHtml(plain) + chip(label);
            plain = '';
        }
    }
    return html + escapeHtml(plain);
}

/** A finding's evidence as HTML: chips for invisible characters, cut after 200 characters with a visible mark. */
function evidenceHtml(evidence: string): string {
    let kept = '';
    let count = 0;
    for(const character of evidence) {
        if(count === EVIDENCE_LIMIT) {
            return `${withChips(kept)}…`;
        }
        kept += character;
        count++;
    }
    return withChips(kept);
}

/** Where a finding is: the field, and for the body its place against Izzy's default cut and the card excerpt. */
function whereText(finding: Finding): string {
    if(finding.field !== 'body') {
        return finding.field;
    }
    return [
        'body',
        finding.cut === undefined ? undefined : CUT_WORDS[finding.cut],
        finding.pastCardExcerpt === true ? 'past the Discord card excerpt' : undefined,
    ].filter(part => part !== undefined).join(', ');
}

/** A finding with its place in the findings array, which names its anchor in the text. */
interface IndexedFinding {
    finding: Finding
    index:   number
}

/** `undrawn` holds the indexes of the body findings whose highlight is not drawn, which have no anchor in the text to link to. */
function findingItem({ finding, index }: IndexedFinding, undrawn: ReadonlySet<number>): string {
    const heuristic = finding.heuristic ? ' (heuristic)' : '';
    const evidence = finding.evidence === '' ? '' : `<br>Evidence: <code>${evidenceHtml(finding.evidence)}</code>`;
    const link = finding.field === 'body' && finding.range !== undefined && !undrawn.has(index) ? `<br><a href="#f-${index}">Show in the text</a>` : '';
    return `<li><strong>${escapeHtml(finding.label)}</strong>${heuristic}: ${escapeHtml(finding.why)}<br>Where: ${whereText(finding)}${evidence}${link}</li>`;
}

/** "338 invisible character, 2 injection phrase": how many of `omitted` have each label, the most first, in first-seen order among equals. */
function countsByLabel(omitted: readonly IndexedFinding[]): string {
    const counts = new Map<string, number>();
    for(const { finding } of omitted) {
        counts.set(finding.label, (counts.get(finding.label) ?? 0) + 1);
    }
    return [...counts].toSorted(([, a], [, b]) => b - a).map(([label, count]) => `${count} ${escapeHtml(label)}`).join(', ');
}

/**
 * The panel lists every finding about the subject, sender or an attachment (up to 100), then the
 * body findings (up to 200), so body noise cannot push the rest out. What it leaves out is counted
 * per label, never dropped silently.
 */
function findingsSection(findings: readonly Finding[], undrawn: ReadonlySet<number>): string {
    const indexed = findings.map((finding, index): IndexedFinding => ({ finding, index }));
    const other = indexed.filter(({ finding }) => finding.field !== 'body');
    const inBody = indexed.filter(({ finding }) => finding.field === 'body');
    const listed = [...other.slice(0, LISTED_OTHER_FINDINGS_LIMIT), ...inBody.slice(0, LISTED_BODY_FINDINGS_LIMIT)];
    const omitted = [...other.slice(LISTED_OTHER_FINDINGS_LIMIT), ...inBody.slice(LISTED_BODY_FINDINGS_LIMIT)];
    const more = omitted.length > 0 ? `\n<p>${omitted.length} more not listed: ${countsByLabel(omitted)}</p>` : '';
    const list = findings.length === 0 ? '<p class="none">No findings.</p>' : `<ul class="findings">\n${listed.map(entry => findingItem(entry, undrawn)).join('\n')}\n</ul>${more}`;
    return `<h2>Findings (${findings.length})</h2>\n<p>Heuristic findings are prompts for your judgement, not verdicts.</p>\n${list}\n`;
}

function headersSection(email: WildDuckEmailMetadata): string {
    const lines = formatEmailContentLines(email);
    const headerLines = lines.slice(0, lines.indexOf(''));
    return `<h2>What Izzy gets — headers</h2>\n<pre class="headers">${withChips(headerLines.join('\n'))}</pre>\n`;
}

/** A body finding that gets a mark, with its index in the findings array. */
interface MarkedRange {
    index: number
    kind:  FindingKind
    start: number
    end:   number
}

function markedRanges(findings: readonly Finding[]): MarkedRange[] {
    return findings.flatMap((finding, index) => {
        const { range } = finding;
        return finding.field !== 'body' || range === undefined || POSITION_KINDS.has(finding.kind) ? [] : [{ index, kind: finding.kind, ...range }];
    });
}

/** What the body shows of its findings. */
interface Highlights {
    /** The first {@link HIGHLIGHT_LIMIT} marked ranges by position in the body (ties in findings order); only these get a mark and an anchor. */
    drawn:      MarkedRange[]
    /** How many ranges there are in all, drawn or not. */
    total:      number
    /** The indexes of the findings whose range is not drawn. */
    undrawn:    ReadonlySet<number>
    /** Every range of a character kind, drawn or not: a chip is drawn for a code point inside one of these and nowhere else. */
    chipRanges: MarkedRange[]
}

function highlightsOf(findings: readonly Finding[]): Highlights {
    const ranges = markedRanges(findings).toSorted((a, b) => a.start - b.start);
    return {
        drawn:      ranges.slice(0, HIGHLIGHT_LIMIT),
        total:      ranges.length,
        undrawn:    new Set(ranges.slice(HIGHLIGHT_LIMIT).map(range => range.index)),
        chipRanges: ranges.filter(range => CHARACTER_KINDS.has(range.kind)),
    };
}

/** The marker element for a position finding, carrying that finding's anchor id when there is one. */
function marker(className: string, text: string, kind: FindingKind, findings: readonly Finding[]): string {
    const index = findings.findIndex(finding => finding.kind === kind);
    return `<span class="marker ${className}"${index === -1 ? '' : ` id="f-${index}"`}>${text}</span>`;
}

/** How the number of character ranges covering a position changes there: +1 where one starts, -1 where one ends. */
function chipDeltas(chipRanges: readonly MarkedRange[]): Map<number, number> {
    const deltas = new Map<number, number>();
    for(const { start, end } of chipRanges) {
        deltas.set(start, (deltas.get(start) ?? 0) + 1);
        deltas.set(end, (deltas.get(end) ?? 0) - 1);
    }
    return deltas;
}

/**
 * `text` (already HTML) inside a mark carrying the index of every `active` range, in findings
 * order; as it is when none is active. `carrier`, the range that starts here, gives the mark its id.
 */
function markedText(text: string, active: ReadonlySet<MarkedRange>, carrier: MarkedRange | undefined): string {
    const covering = [...active].toSorted((a, b) => a.index - b.index);
    if(covering.length === 0) {
        return text;
    }
    const id = carrier === undefined ? '' : ` id="f-${carrier.index}"`;
    return `<mark${id} class="k-${covering[0]!.kind}" data-f="${covering.map(range => range.index).join(' ')}">${text}</mark>`;
}

/**
 * The text Izzy reads, as HTML: the body cut at every drawn finding boundary, chip boundary and
 * marker position, each slice emitted exactly once, in one sweep over those positions in order
 * (O(n log n): the sort, then each range enters and leaves the active set once). A slice inside
 * drawn ranges is one mark carrying every covering finding's index; the id goes on the mark of the
 * lowest finding that starts there, and any other finding starting there gets an empty anchor
 * ahead of it. Chips are drawn for the invisible code points inside a character finding's range,
 * drawn or not, and nowhere else (emoji contain legitimate joiners).
 */
function bodyHtml(review: InboundReview, highlights: Highlights): string {
    const { body, cutIndex, excerptEnd, findings } = review;
    const { drawn, chipRanges } = highlights;
    const cardAt = excerptEnd < body.length ? excerptEnd : undefined;
    const cutMarker = marker('cut', CUT_MARKER_TEXT, 'past-default-cut', findings);
    const cardMarker = marker('card', CARD_MARKER_TEXT, 'past-card-excerpt', findings);
    const startsAt = Map.groupBy(drawn, range => range.start);
    const endsAt = Map.groupBy(drawn, range => range.end);
    const chipDelta = chipDeltas(chipRanges);
    const positions = [...new Set([0, body.length, ...cutIndex === undefined ? [] : [cutIndex], ...cardAt === undefined ? [] : [cardAt], ...startsAt.keys(), ...endsAt.keys(), ...chipDelta.keys()])]
        .toSorted((a, b) => a - b);

    const active = new Set<MarkedRange>();
    let chipDepth = 0;
    const html: string[] = [];
    for(const [at, start] of positions.entries()) {
        for(const range of endsAt.get(start) ?? []) {
            active.delete(range);
        }
        const starting = startsAt.get(start) ?? [];
        const opening = starting.filter(range => range.end > start);
        for(const range of opening) {
            active.add(range);
        }
        chipDepth += chipDelta.get(start) ?? 0;
        const [carrier] = opening;
        html.push(
            cutIndex === start ? cutMarker : '',
            cardAt === start ? cardMarker : '',
            ...starting.filter(range => range !== carrier).map(range => `<a id="f-${range.index}"></a>`)
        );
        // After the last position there is nothing left: `slice` runs to the end of the body, which is empty there, and no range is still open.
        const slice = body.slice(start, positions[at + 1]);
        html.push(markedText(chipDepth > 0 ? withChips(slice) : escapeHtml(slice), active, carrier));
    }
    return html.join('');
}

function bodySection(review: InboundReview, highlights: Highlights): string {
    const notice = highlights.total > HIGHLIGHT_LIMIT ? `<p><strong>Only the first ${HIGHLIGHT_LIMIT} of ${highlights.total} highlights are drawn in the text below.</strong></p>\n` : '';
    return `<h2>What Izzy reads</h2>
<p>Chips such as U+200B stand for invisible characters that are in the text Izzy reads.</p>
<p class="label">Izzy sees this by default</p>
${notice}<pre class="body">\n${bodyHtml(review, highlights)}</pre>
`;
}

function attachmentsSection(email: WildDuckEmailMetadata, findings: readonly Finding[], token: string): string {
    const base = escapeHtml(token);
    const reasons = Map.groupBy(findings.filter(finding => finding.field === 'attachment'), finding => finding.attachmentIndex);
    const rows = email.attachmentMeta.map((attachment, attachmentIndex) => {
        const link = `<a href="${base}/a/${escapeHtml(attachment.id)}" download>${withChips(attachment.filename)}</a>`;
        const warnings = reasons.get(attachmentIndex)?.map(finding => escapeHtml(finding.why)).join('<br>') ?? NO_WARNINGS;
        return `<tr><td>${link}</td><td>${withChips(attachment.contentType)}</td><td>${formatAttachmentSize(attachment.sizeKb * 1024)}</td><td>${warnings}</td></tr>`;
    });
    const list = rows.length === 0 ? '<p class="none">No attachments.</p>' : `<table class="attachments">\n${rows.join('\n')}\n</table>`;
    return `<h2>Attachments (${rows.length})</h2>\n<p>Izzy gets these files. The classifier never saw them. Name and type are as the sender declared them.</p>\n${list}\n`;
}

/**
 * The inbound preview page: what Izzy would read for this message, with the findings marked. Every
 * value from the email is HTML-escaped, and the markup is built only by slicing plain strings and
 * escaping each slice; no sender URL becomes a link, and the page has no script, frame or remote
 * resource. The attachment links are relative to the page (`<token>/a/<id>`), so they work behind
 * any path prefix `tailscale serve` adds.
 */
export function renderInboundPage(email: WildDuckEmailMetadata, review: InboundReview, token: string): string {
    const highlights = highlightsOf(review.findings);
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Inbound preview: ${escapeHtml(email.subject)}</title>
<style>${STYLE}\n${INBOUND_STYLE}</style>
</head>
<body>
<h1>Inbound preview</h1>
${findingsSection(review.findings, highlights.undrawn)}${headersSection(email)}${bodySection(review, highlights)}${attachmentsSection(email, review.findings, token)}</body>
</html>
`;
}
