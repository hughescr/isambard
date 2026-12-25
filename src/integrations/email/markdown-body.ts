import { escape as escapeHtml } from 'lodash-es';
import MarkdownItConstructor, { type Env, type MarkdownIt, type Token as MarkdownToken } from 'markdown-it';
import { formatAttachmentSize } from './draft-summary';

/**
 * An outbound email body written in markdown, rendered from ONE markdown-it parse into a plain-text
 * part and a conservative HTML fragment in a single walk of its tokens. Every piece of visible text
 * goes to both parts at once, and a link's URL is always shown in the text, so every visible word
 * and every URL of the HTML is also in the text — the part the admin's approval card shows.
 *
 * Only composition constructs are recognised: ATX headings, emphasis and strong, links (inline,
 * reference, `<…>` autolinks and bare http(s)/mailto URLs), images, ordered, bullet and nested
 * lists, block quotes, code spans, fenced and indented code, tables, line breaks, rules and
 * entities. Raw HTML is literal text in both parts (`html: false`, and the HTML rules are never
 * enabled). Only absolute http(s) URLs with a host and no user, and `mailto:` one plain address,
 * become `<a>` elements; any other link renders as text showing its label and destination, and
 * every image as a link or text in the same way. The HTML has no scripts, no
 * external resources and no attributes but `style`, `href` and an ordered list's `start`.
 */

/** How a body is written: plain text sent as it is, or markdown rendered into text and HTML. */
export type EmailBodyFormat = 'text' | 'markdown';

/** An outbound body as uploaded: its text part, and its HTML part when it has one. */
export interface ComposedEmailBody {
    text:  string
    html?: string
}

/** Why a markdown body cannot be used; nothing is uploaded. */
export interface MarkdownBodyProblem {
    problem: string
}

/** The byte limits on a markdown body (UTF-8): its source, and each rendered part. */
export interface MarkdownLimits {
    sourceBytes: number
    textBytes:   number
    htmlBytes:   number
}

/**
 * 64 KB of markdown; 90 KB of rendered text and 500 KB of rendered HTML, under the 100 KB of text
 * and 640 KB of HTML WildDuck's message GET returns, so an amend that keeps the body carries all of it.
 */
export const MARKDOWN_LIMITS: MarkdownLimits = { sourceBytes: 64 * 1024, textBytes: 90 * 1024, htmlBytes: 500 * 1024 };

/** The deepest markdown-it block level allowed: about 19 nested quotes, or 9 nested lists. */
const MAX_NESTING = 20;

const NESTING_PROBLEM = 'the markdown body nests lists or block quotes too deeply';

/** What a parse records: whether it reached {@link MAX_NESTING}. */
type RenderEnv = Env & { tooDeep?: boolean };

function createMarkdown(): MarkdownIt {
    // The `zero` preset sets `html: false` and enables no rule but paragraphs and text, so the
    // HTML rules stay off; every line break renders as a break (the walk below, not `breaks`).
    const md = new MarkdownItConstructor('zero', { linkify: true, maxNesting: MAX_NESTING });
    md.enable([
        'heading', 'list', 'blockquote', 'code', 'fence', 'table', 'hr', 'reference',
        'newline', 'escape', 'backticks', 'emphasis', 'link', 'image', 'autolink', 'entity',
        'linkify',
    ]);
    // Link only explicit http:, https: and mailto: URLs: no bare domains or emails, no ftp: or //.
    md.linkify.set({ fuzzyLink: false, fuzzyEmail: false }).add('ftp:', null).add('//', null);
    // markdown-it silently drops whatever is nested deeper than maxNesting; record it instead, so
    // the body is refused rather than sent without it. Skipping to the end of the range is what
    // markdown-it itself does there, so the enclosing rule still terminates.
    const tokenize = md.block.tokenize.bind(md.block);
    md.block.tokenize = (state, startLine, endLine) => {
        if(state.level >= MAX_NESTING) {
            (state.env as RenderEnv).tooDeep = true;
            state.line = endLine;
            return;
        }
        tokenize(state, startLine, endLine);
    };
    return md;
}

const markdown = createMarkdown();

// Inline styles only (mail clients strip stylesheets), and none on ordinary text, so the reader's
// own font, size, colour and dark mode apply.
const MONO = 'ui-monospace,SFMono-Regular,Menlo,Consolas,monospace';
const FAINT = 'rgba(127,127,127,0.15)';
const RULE = '#d0d7de';
const STYLE = {
    paragraph: 'margin:0 0 1em',
    list:      'margin:0 0 1em;padding-left:2em',
    item:      'margin:0 0 .25em',
    // A quote is a styled <div>: some clients (Spark) take the first <blockquote> for a quoted reply and hide the rest.
    quote:     'margin:0 0 1em .8ex;border-left:2px solid #c0c0c0;padding-left:1ex',
    pre:       `margin:0 0 1em;padding:12px;border-radius:6px;background:${FAINT};font-family:${MONO};font-size:.9em;white-space:pre-wrap;word-break:break-word;overflow-wrap:break-word`,
    // Gmail gives a bare <code> inside <pre> its own smaller monospace size; inherit the pre's instead.
    preCode:   'font-family:inherit;font-size:1em',
    code:      `font-family:${MONO};font-size:.9em;background:${FAINT};padding:.1em .35em;border-radius:4px`,
    hr:        `border:0;border-top:1px solid ${RULE};margin:1em 0`,
    table:     'border-collapse:collapse;width:auto;margin:0 0 1em',
    th:        'padding:6px 12px;font-weight:bold;vertical-align:bottom;border-bottom:2px solid #8c959f',
    td:        `padding:6px 12px;vertical-align:top;border-bottom:1px solid ${RULE}`,
};

/** h1 to h3 sizes; deeper headings are the body size. */
const HEADING_SIZES = ['1.4em', '1.2em', '1.1em'];

/** The text underline of an h1 and an h2; deeper headings have none. */
const UNDERLINES = ['=', '-'];

const HR_TEXT = '-'.repeat(40);

/** The longest destination, in characters, that can become a link; a longer one is plain text. */
const MAX_LINK_DESTINATION = 2048;

/** A `mailto:` link's only form: one plain address, with no query, no second recipient and no percent encoding. */
const MAILTO_ADDRESS = /^mailto:[\w.+-]+@[\da-z-]+(?:\.[\da-z-]+)+$/iu;

/** How a web link's destination must start: the scheme and then `//`, in any case. */
const WEB_SCHEME = /^https?:\/\//iu;

/**
 * Whether a destination can become an `<a>`: at most {@link MAX_LINK_DESTINATION} characters, and
 * either `mailto:` and one plain address, or an absolute http: or https: URL written with `//`, so
 * with a host (WHATWG refuses an http(s) URL without one), and with no user or password before it
 * (`https://bank.example@evil.example` goes to evil.example). Anything else — `https:report`,
 * `//host`, a backslash for a slash — would resolve against the reader's page, or hide where it
 * goes, so it is shown as text instead.
 */
function isLinkDestination(href: string): boolean {
    if(href.length > MAX_LINK_DESTINATION) {
        return false;
    }
    if(MAILTO_ADDRESS.test(href)) {
        return true;
    }
    const url = URL.parse(href);
    return url !== null && WEB_SCHEME.test(href) && url.username === '' && url.password === '';
}

/** One piece of the body in both parts. */
interface Rendered {
    text: string
    html: string
}

/** Pieces in order as one, with `separator` between their texts. */
function joined(pieces: readonly Rendered[], separator: string): Rendered {
    return { text: pieces.map(({ text }) => text).join(separator), html: pieces.map(({ html }) => html).join('') };
}

/**
 * A link (or an image) in both parts. The text shows the label and then the destination in
 * brackets, exactly as the HTML's `href` carries it, unless the label is exactly the destination,
 * or is the address of a `mailto:` + that address; a blank label is the destination. The HTML is
 * an `<a>` only for a link destination ({@link isLinkDestination}) outside another link; otherwise
 * it is the same label and bracketed destination as plain text.
 */
function renderLink(href: string, label: Rendered, linkable: boolean): Rendered {
    const shown = label.text.trim() === '' ? { text: href, html: escapeHtml(href) } : label;
    const once = shown.text === href || (href === `mailto:${shown.text}` && MAILTO_ADDRESS.test(href));
    const suffix = once ? '' : ` [${href}]`;
    return {
        text: `${shown.text}${suffix}`,
        html: linkable && isLinkDestination(href) ? `<a href="${escapeHtml(href)}">${shown.html}</a>` : `${shown.html}${escapeHtml(suffix)}`,
    };
}

/**
 * Inline tokens in both parts: text, code spans, breaks, emphasis, links and images. A link's label
 * is the tokens up to its `link_close`, read from the same iterator with `inLink` set.
 */
function renderInline(tokens: ArrayIterator<MarkdownToken>, inLink: boolean): Rendered {
    const pieces: Rendered[] = [];
    for(const token of tokens) {
        if(token.type === 'link_close') {
            break;
        }
        switch(token.type) {
            case 'text': {
                pieces.push({ text: token.content, html: escapeHtml(token.content) });
                break;
            }
            case 'code_inline': {
                pieces.push({ text: token.content, html: `<code style="${STYLE.code}">${escapeHtml(token.content)}</code>` });
                break;
            }
            case 'softbreak':
            case 'hardbreak': {
                pieces.push({ text: '\n', html: '<br>\n' });
                break;
            }
            case 'link_open': {
                // An autolink can sit in another link's label: `[<https://a.example>](https://b.example)`.
                pieces.push(renderLink(String(token.attrGet('href')), renderInline(tokens, true), !inLink));
                break;
            }
            case 'image': {
                const { text } = renderInline(token.children!.values(), inLink);
                pieces.push(renderLink(String(token.attrGet('src')), { text, html: escapeHtml(text) }, !inLink));
                break;
            }
            default: {
                // em and strong: markup only.
                pieces.push({ text: '', html: `<${token.nesting === -1 ? '/' : ''}${token.tag}>` });
            }
        }
    }
    return joined(pieces, '');
}

/** Each line of `body` after a prefix: `first` on the first line, `rest` on the others; a blank line gets the prefix without its trailing spaces. */
function prefixLines(body: string, first: string, rest: string): string {
    return body.split('\n').map((line, index) => {
        const prefix = index === 0 ? first : rest;
        return line === '' ? prefix.trimEnd() : `${prefix}${line}`;
    }).join('\n');
}

/** A list's items in the text: each under its marker, with its other lines indented to match. */
function listText(items: readonly Rendered[], marker: (index: number) => string): string {
    return items.map(({ text }, index) => {
        const mark = marker(index);
        return prefixLines(text, mark, ' '.repeat(mark.length));
    }).join('\n');
}

/** An h1 to h6 around its rendered title; in the text h1 and h2 are underlined, one mark per code point. */
function heading(tag: string, { text, html }: Rendered): Rendered {
    const level = Number(tag.slice(1));
    const mark = UNDERLINES[level - 1];
    return {
        text: mark === undefined ? text : `${text}\n${Array.from(text, () => mark).join('')}`,
        html: `<${tag} style="font-size:${HEADING_SIZES[level - 1] ?? '1em'};font-weight:bold;margin:1em 0 .4em;line-height:1.25">${html}</${tag}>\n`,
    };
}

/** The block that `token` opens,from its rendered children. A tight list's hidden paragraphs add no tags. */
function container(token: MarkdownToken, children: readonly Rendered[]): Rendered {
    // markdown-it gives a paragraph, a heading and a table cell exactly one child, their inline run.
    const { text, html } = joined(children, '\n');
    switch(token.type) {
        case 'paragraph_open': {
            return { text, html: token.hidden ? html : `<p style="${STYLE.paragraph}">${html}</p>\n` };
        }
        case 'heading_open': {
            return heading(token.tag, { text, html });
        }
        case 'blockquote_open': {
            return { text: prefixLines(joined(children, '\n\n').text, '> ', '> '), html: `<div style="${STYLE.quote}">\n${html}</div>\n` };
        }
        case 'bullet_list_open': {
            return { text: listText(children, () => '- '), html: `<ul style="${STYLE.list}">\n${html}</ul>\n` };
        }
        case 'ordered_list_open': {
            const start = Number(token.attrGet('start') ?? 1);
            return { text: listText(children, index => `${start + index}. `), html: `<ol start="${start}" style="${STYLE.list}">\n${html}</ol>\n` };
        }
        case 'list_item_open': {
            return { text, html: `<li style="${STYLE.item}">${html}</li>\n` };
        }
        case 'table_open': {
            return { text, html: `<table style="${STYLE.table}">\n${html}</table>\n` };
        }
        case 'tr_open': {
            return { text: joined(children, ' | ').text, html: `<tr>\n${html}</tr>\n` };
        }
        case 'th_open':
        case 'td_open': {
            const align = String(token.attrGet('style') ?? 'text-align:left');
            return { text, html: `<${token.tag} style="${align};${token.tag === 'th' ? STYLE.th : STYLE.td}">${html}</${token.tag}>\n` };
        }
        default: {
            // thead and tbody: rows only.
            return { text, html };
        }
    }
}

/** A token with no children in the block stream: an inline run, a rule, or a code block. */
function leaf(token: MarkdownToken): Rendered {
    switch(token.type) {
        case 'inline': {
            return renderInline(token.children!.values(), false);
        }
        case 'hr': {
            return { text: HR_TEXT, html: `<hr style="${STYLE.hr}">\n` };
        }
        default: {
            // fence and code_block: verbatim, without trailing blank lines.
            const code = token.content.trimEnd();
            return { text: code, html: `<pre style="${STYLE.pre}"><code style="${STYLE.preCode}">${escapeHtml(code)}</code></pre>\n` };
        }
    }
}

/** The blocks up to the closing token of the container they are in, or to the end of the body. */
function renderBlocks(tokens: ArrayIterator<MarkdownToken>): Rendered[] {
    const blocks: Rendered[] = [];
    for(const token of tokens) {
        if(token.nesting === -1) {
            break;
        }
        blocks.push(token.nesting === 1 ? container(token, renderBlocks(tokens)) : leaf(token));
    }
    return blocks;
}

function tooLarge(version: 'plain-text' | 'HTML', limit: number): MarkdownBodyProblem {
    return { problem: `the markdown body's ${version} version would be larger than ${formatAttachmentSize(limit)}` };
}

/**
 * Render a markdown body into its text and HTML parts from one parse. Refused — nothing to upload
 * — when the markdown is over `limits.sourceBytes` (checked before parsing), nests lists or quotes
 * deeper than markdown-it's nesting limit, or renders more than `limits.textBytes` of text or
 * `limits.htmlBytes` of HTML; when both parts are too large, the text is the one reported.
 *
 * The parts are measured once built: markdown-it itself caps how far references and table cells
 * expand, so a body within `sourceBytes` builds about ten megabytes at most.
 */
export function renderMarkdownBody(source: string, limits: MarkdownLimits = MARKDOWN_LIMITS): Required<ComposedEmailBody> | MarkdownBodyProblem {
    if(Buffer.byteLength(source, 'utf8') > limits.sourceBytes) {
        return { problem: `the markdown body is larger than ${formatAttachmentSize(limits.sourceBytes)}` };
    }
    const env: RenderEnv = {};
    const tokens = markdown.parse(source, env);
    if(env.tooDeep === true) {
        return { problem: NESTING_PROBLEM };
    }
    // The top-level blocks are separated by blank lines in the text.
    const body = joined(renderBlocks(tokens.values()), '\n\n');
    if(Buffer.byteLength(body.text, 'utf8') > limits.textBytes) {
        return tooLarge('plain-text', limits.textBytes);
    }
    const html = body.html.trimEnd();
    if(Buffer.byteLength(html, 'utf8') > limits.htmlBytes) {
        return tooLarge('HTML', limits.htmlBytes);
    }
    return { text: body.text, html };
}

/**
 * An outbound body as uploaded. A plain-text body (`format` `'text'` or omitted) is exactly the
 * body, with no HTML. A markdown body is its rendered text and HTML ({@link renderMarkdownBody}),
 * or text only when it renders no HTML, or the renderer's refusal.
 */
export function composeEmailBody(body: string, format: EmailBodyFormat | undefined): ComposedEmailBody | MarkdownBodyProblem {
    if(format !== 'markdown') {
        return { text: body };
    }
    const rendered = renderMarkdownBody(body);
    if('problem' in rendered) {
        return rendered;
    }
    if(rendered.html === '') {
        // Stryker disable next-line LlmProperty: html is empty only when the walk produced no tokens (every token, hidden tight paragraphs aside, adds a tag or an element, and those sit in a list item that does), and then the text is empty too, so rendered.text and rendered.html are the same empty string here.
        return { text: rendered.text };
    }
    return rendered;
}
