import { makeFinding } from './kinds';
import { createFindingCap } from './limits';
import type { Finding } from './types';

/** Longest URL that is parsed, in UTF-16 units. A longer one is reported as too long to check, never skipped. */
export const MAX_URL_UNITS = 2048;
/** How much of a URL that is too long is shown as evidence. */
const LONG_URL_EVIDENCE_UNITS = 255;

/**
 * Where a URL starts: `scheme://`. The lookbehind lets only the first character of a run of scheme
 * characters start a match, so a long run of letters is read once instead of once per character.
 */
const SCHEME_START = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\//giu;

/**
 * A run of URL characters, read with a sticky single-class loop (a group repeated a million times
 * overflows the regex engine; a character class does not). Inside brackets everything but
 * whitespace and brackets belongs to the URL; a bare URL also stops at the angle brackets and quote
 * that commonly wrap one. Both may be empty, so `exec` always matches.
 */
const BRACKETED_RUN = /[^\s[\]]*/uy;
const BARE_RUN = /[^\s[\]<>"]*/uy;
/** `[::1]`: the one place a bracket may sit inside a URL, an IPv6 host. */
const IPV6_GROUP = /\[[0-9a-f:.]*\]/iuy;
/** Punctuation that ends a sentence rather than a bare URL. */
const TRAILING_URL_PUNCTUATION = /[.,;:!?)']/u;

/**
 * Punctuation trimmed from both ends of a label word before it is read as a host name. The
 * trailing pattern starts only at the first character of a run (the lookbehind), so a long run of
 * punctuation costs one pass instead of one pass per character. Brackets are included so that a
 * label that is itself a bracketed token (`[example.test]`) is read as the host it names.
 */
const LEADING_PUNCTUATION = /^[.,;:!?()"'<>*_[\]]+/u;
const TRAILING_PUNCTUATION = /(?<![.,;:!?()"'<>*_[\]])[.,;:!?()"'<>*_[\]]+$/u;

const SCHEME_URL = /^[a-z][a-z0-9+.-]*:\/\//iu;
const PATH_START = /[/?#]/u;
/** Anchored: tried once per word. Each label is followed by a dot, so the groups cannot split a word two ways. Letters of any script: the host is compared after the URL parser has turned it into punycode. */
const HOST_LIKE = /^(?:[\p{L}\p{M}\p{N}-]+\.)+\p{L}[\p{L}\p{M}\p{N}-]+$/u;
const LEADING_WWW = /^www\./u;
const TRAILING_DOT = /\.$/u;
const IP_ADDRESS = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\])$/u;
const PUNYCODE = /(?:^|\.)xn--/u;

/** A word that ends like a file name is not taken for a host name: `report.pdf`, `Node.js`. */
const FILE_EXTENSIONS: ReadonlySet<string> = new Set([
    'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv', 'png', 'jpg', 'jpeg', 'gif', 'json', 'md', 'js', 'html', 'htm'
]);

/** Every explanation is a fixed sentence: the host names and the label are in the finding's evidence, not in its `why`. */
const MISMATCH_WHY = 'The text in front of the link names a different site than the one the link goes to. Phishing mail often shows one site name and links to another.';
const USER_INFO_WHY = 'This link has a user name or password in front of the host name, so that what comes before the @ can pass for the site while the link really goes to the host after it.';
const IP_WHY = 'This link goes to a raw IP address instead of a named site. Legitimate mail rarely links that way.';
const PUNYCODE_WHY = "This link's host name is written in punycode, which is how look-alike characters get into a name that seems familiar.";
const TOO_LONG_WHY = "This link's address is too long to check, so where it goes was not checked.";

/** Lower case, no leading "www." and no trailing dot, so `www.Example.com.` and `example.com` are one host. */
function comparableHost(hostname: string): string {
    return hostname.toLowerCase().replace(LEADING_WWW, '').replace(TRAILING_DOT, '');
}

function hostnameOf(url: string): string | undefined {
    return URL.canParse(url) ? new URL(url).hostname : undefined;
}

/** The host a label word names, or undefined when the word is not a host name or a URL with a host. */
function hostNamedBy(word: string): string | undefined {
    if(SCHEME_URL.test(word)) {
        const hostname = hostnameOf(word);
        return hostname === '' ? undefined : hostname;
    }
    const cut = word.search(PATH_START);
    const candidate = (cut === -1 ? word : word.slice(0, cut)).toLowerCase();
    if(!HOST_LIKE.test(candidate) || FILE_EXTENSIONS.has(candidate.slice(candidate.lastIndexOf('.') + 1))) {
        return undefined;
    }
    return hostnameOf(`http://${candidate}`);
}

/** The first word of `label` (found at `labelStart` in the body) whose host differs from `linkHost`, as its offset in the body. */
function firstMismatchingWord(label: string, labelStart: number, linkHost: string): number | undefined {
    for(const match of label.matchAll(/\S+/gu)) {
        const leading = LEADING_PUNCTUATION.exec(match[0])?.[0].length ?? 0;
        const word = match[0].slice(leading).replace(TRAILING_PUNCTUATION, '');
        const labelHost = hostNamedBy(word);
        if(labelHost !== undefined && comparableHost(labelHost) !== linkHost) {
            return labelStart + match.index + leading;
        }
    }
    return undefined;
}

/** The end of a URL that starts at `from`: runs of `run`, joined by any IPv6 host groups between them. */
function urlRunEnd(body: string, from: number, run: RegExp): number {
    let end = from;
    for(;;) {
        run.lastIndex = end;
        end += run.exec(body)![0].length;
        IPV6_GROUP.lastIndex = end;
        const group = IPV6_GROUP.exec(body);
        if(!group) {
            return end;
        }
        end += group[0].length;
    }
}

/** The `[` of `[ scheme://`, with spaces or tabs allowed between it and the scheme, or undefined when the scheme is not in brackets. */
function openBracketBefore(body: string, schemeStart: number): number | undefined {
    let index = schemeStart - 1;
    while(body[index] === ' ' || body[index] === '\t') {
        index--;
    }
    return body[index] === '[' ? index : undefined;
}

/** The `]` that closes a bracketed URL ending at `urlEnd`, with spaces or tabs allowed before it; undefined when something else follows. */
function closeBracketAfter(body: string, urlEnd: number): number | undefined {
    let index = urlEnd;
    while(body[index] === ' ' || body[index] === '\t') {
        index++;
    }
    return body[index] === ']' ? index : undefined;
}

/** A URL in brackets that starts at `urlStart`: where its `[` and `]` are and where the URL text ends (before any spaces inside the brackets); undefined when it is not in brackets or the brackets do not close. */
function bracketedUrlAround(body: string, urlStart: number, afterScheme: number): { open: number, end: number, close: number } | undefined {
    const open = openBracketBefore(body, urlStart);
    if(open === undefined) {
        return undefined;
    }
    const end = urlRunEnd(body, afterScheme, BRACKETED_RUN);
    const close = closeBracketAfter(body, end);
    return close === undefined ? undefined : { open, end, close };
}

/** The explanations for what is wrong with the URL itself, ignoring any label: user-info, a raw IP address, punycode. */
function urlProperties(url: URL): string[] {
    return [
        url.username !== '' || url.password !== '' ? USER_INFO_WHY : undefined,
        IP_ADDRESS.test(url.hostname) ? IP_WHY : undefined,
        PUNYCODE.test(url.hostname) ? PUNYCODE_WHY : undefined
    ].filter(why => why !== undefined);
}

/**
 * Find links that are not what they look like, in the text Izzy reads, where a link is
 * `label [url]`:
 * - the words just before the bracket (same line, after any earlier bracketed URL) name a host
 *   that is not the URL's host: the host names are compared exactly, after the WHATWG `URL` parse
 *   (so a name written with accented letters compares in its punycode form), lower case, without a
 *   leading "www." or a trailing dot;
 * - the URL, bracketed or bare, has a user name or password, a raw IP address host, or a punycode
 *   host name;
 * - a URL over 2 048 units is not parsed: it is reported as too long to check.
 * A bracketed URL may have spaces just inside the brackets. A URL that does not parse is skipped.
 * At most 500 findings are listed; one `analysis-incomplete` finding counts the rest.
 *
 * Linear in the body: one pass over the `scheme://` starts, and the label of a link is searched for
 * its line break only within the text since the previous bracketed URL, so no stretch of text is
 * searched twice.
 */
export function findLinkFindings(body: string): Finding[] {
    const cap = createFindingCap();
    const findings: Finding[] = [];
    const add = (start: number, end: number, why: string, evidence: string): void => {
        if(cap.admit('link-mismatch', start, end)) {
            findings.push(makeFinding({ kind: 'link-mismatch', field: 'body', why, heuristic: true, evidence, range: { start, end } }));
        }
    };
    /** Parse the URL text found at `urlStart`. A URL that is too long is reported here and not parsed; one that does not parse is skipped. */
    const parse = (urlText: string, urlStart: number): URL | undefined => {
        if(urlText.length > MAX_URL_UNITS) {
            add(urlStart, urlStart + urlText.length, TOO_LONG_WHY, urlText.slice(0, LONG_URL_EVIDENCE_UNITS));
            return undefined;
        }
        return URL.canParse(urlText) ? new URL(urlText) : undefined;
    };
    const addProperties = (url: URL, urlText: string, urlStart: number): void => {
        for(const why of urlProperties(url)) {
            add(urlStart, urlStart + urlText.length, why, urlText);
        }
    };

    // Where URLs already read end, and where the next label may start: after the previous bracketed URL.
    // Stryker disable next-line NumberLiteralValue: `urlStart` is a match index and never negative, so `urlStart < consumedUntil` is false for a start of 0 and for a start of -1 alike.
    let consumedUntil = 0;
    let labelFloor = 0;

    for(const scheme of body.matchAll(SCHEME_START)) {
        const urlStart = scheme.index;
        if(urlStart < consumedUntil) {
            continue;
        }
        const afterScheme = urlStart + scheme[0].length;
        const bracketed = bracketedUrlAround(body, urlStart, afterScheme);

        if(bracketed) {
            const { open, end, close } = bracketed;
            const matchEnd = close + 1;
            // The label is the text since the previous bracketed URL, from the start of its last line. Each stretch of
            // text is searched for a line break once: labels are disjoint, so the whole pass is linear.
            const sinceFloor = body.slice(labelFloor, open);
            const label = sinceFloor.slice(sinceFloor.lastIndexOf('\n') + 1);
            const labelStart = open - label.length;
            consumedUntil = matchEnd;
            labelFloor = matchEnd;
            const urlText = body.slice(urlStart, end);
            const url = parse(urlText, urlStart);
            if(url) {
                const start = firstMismatchingWord(label, labelStart, comparableHost(url.hostname));
                if(start !== undefined) {
                    add(start, matchEnd, MISMATCH_WHY, body.slice(start, matchEnd));
                }
                addProperties(url, urlText, urlStart);
            }
            continue;
        }

        let end = urlRunEnd(body, afterScheme, BARE_RUN);
        while(TRAILING_URL_PUNCTUATION.test(body.charAt(end - 1))) {
            end--;
        }
        consumedUntil = end;
        const urlText = body.slice(urlStart, end);
        const url = parse(urlText, urlStart);
        if(url) {
            addProperties(url, urlText, urlStart);
        }
    }
    return [...findings, ...cap.notices('body')];
}
