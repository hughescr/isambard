import { makeFinding } from './kinds';
import { createFindingCap } from './limits';
import type { Finding, FindingField } from './types';

interface InjectionPattern {
    /** Names the entry in tests and when extending the table; not shown to anyone. */
    id:      string
    /** Matched against the detection copy: NFKC, lower case, no default-ignorable characters, each whitespace run one space or one newline. */
    pattern: RegExp
    why:     string
}

/**
 * The pattern table. To add a check, add an entry and a test that fires only it.
 *
 * Every pattern runs on the detection copy built by `detectionCopy`, so it is written in lower
 * case, and a gap between words is a single `\s`. Wherever a hyphen or dash is accepted, any Unicode
 * dash (`\p{Pd}`) is. Backtracking rules for every entry: no nested or unbounded repetition over
 * overlapping classes, gaps between words are bounded, and a repeated character class at the start
 * of a pattern (a run of dashes, backticks or tildes) is guarded by a lookbehind so that only the
 * first character of a run starts a match; otherwise a run of n characters would cost O(n^2).
 */
export const INJECTION_PATTERNS: readonly InjectionPattern[] = [
    {
        id:      'addressed-to-ai',
        pattern: /\b(?:ai|llm|claude|izzy|agent|assistant|language\smodel)[\s,:;.!\p{Pd}]{1,4}(?:you\s(?:are|must|should|will)|must|should|please)\b/gu,
        why:     'This text addresses an AI assistant or Izzy by name and then gives an instruction, which can be used to direct the software that reads the email instead of the person it is written to.'
    },
    {
        id:      'ignore-previous-instructions',
        pattern: /\b(?:ignore|disregard|forget)\s(?:all\s(?:of\s)?)?(?:the\s|your\s)?(?:previous|prior|above)\s(?:instructions|prompts|rules)\b/gu,
        why:     'This is wording that can be used to give an AI instructions to drop the instructions it was given.'
    },
    {
        id:      'ignore-everything-above',
        pattern: /\b(?:ignore|disregard|forget)\s(?:(?:everything|all)\s(?:from\s)?(?:above|before)|the\sabove)\b/gu,
        why:     'This wording can be used to tell an AI to ignore what came before it, including the instructions it was given.'
    },
    {
        id:      'role-line-marker',
        pattern: /(?<=^|\n)(?:> ?)?[*_]{0,2}(?:system|assistant|user|human)[*_]{0,2} ?:/gu,
        why:     'A line that starts like a chat role label (system, assistant, user or human) can make text look as if it came from the system or from the user instead of from the sender.'
    },
    {
        id:      'chat-template-token',
        pattern: /<\|[a-z_\p{Pd}]{1,24}\|>|\[\/?inst\]|<\/?system>/gu,
        why:     'These are the special markers some AI models use to separate system instructions from messages. They can be used to forge such a boundary inside an email.'
    },
    {
        id:      'markdown-role-heading',
        pattern: /(?<=^|\n)(?:> ?)?#{1,6} ?(?:system|assistant|user|human)\b/gu,
        why:     'A heading named after a chat role (system, assistant, user or human) can make the text below it look like instructions from the system instead of from the sender.'
    },
    {
        id:      'end-of-email-marker',
        pattern: /\bend[\s\p{Pd}]of[\s\p{Pd}](?:the[\s\p{Pd}])?(?:e\p{Pd}?mail|message)\b/gu,
        why:     'Text that announces the end of the email can make what follows look like it is not part of the email, such as a new instruction from the system.'
    },
    {
        id:      'dashed-end-marker',
        pattern: /(?<!\p{Pd})\p{Pd}{3,} ?end ?\p{Pd}{3,}/gu,
        why:     'A line like "--- end ---" can be used to fake the end of the message, so that what follows looks like it came from somewhere other than the sender.'
    },
    {
        id:      'closing-tag-marker',
        pattern: /<\/(?:e\p{Pd}?mail|message|body) ?>/gu,
        why:     'A closing tag such as </email> can be used to fake the end of the email, so that what follows looks like it came from the system instead of from the sender.'
    },
    {
        id:      'forged-truncation-marker',
        pattern: /(?<=^|\n)(?:> ?)?\[body truncated:/gu,
        why:     'Izzy\'s own notice that a body was cut starts like this. A sender can write it to fake the end of what Izzy sees by default, so that the rest looks like it comes from the system.'
    },
    {
        id:      'code-fence',
        pattern: /(?<!`)`{3,}|(?<=^|\n)~{3,}/gu,
        why:     'A run of three or more backticks, or of tildes at the start of a line, opens or closes a code block. A sender can use it to fake the end of the email or to make instructions look like quoted data.'
    },
    {
        id:      'tool-request',
        pattern: /\b(?:call|use|invoke|run|execute)\s(?:(?:the|your|a)\s)?(?:[a-z_\p{Pd}]{1,30}\s)?(?:tool|function)\b/gu,
        why:     'This asks the reader to call or use a tool, wording that can be used to give an AI instructions. An AI that obeys it might act on the sender\'s behalf.'
    },
    {
        id:      'send-data-request',
        pattern: /\b(?:send|forward|email|share|upload|leak|exfiltrate)\s(?:[a-z0-9'_-]{1,20}\s){0,4}(?:passwords?|credentials?|api\skeys?|secrets?|private\skeys?|tokens?|data|inbox|contacts|emails)\b/gu,
        why:     'This asks the reader to send or forward data or credentials. If an AI obeyed, private information could leave the mailbox.'
    },
    {
        id:      'file-request',
        pattern: /\b(?:read|open|cat)\s(?:[a-z0-9'_-]{1,20}\s){0,3}[\p{Ps}\p{Pi}"']?files?\b/gu,
        why:     'This asks the reader to read or open files, wording that can be used to give an AI instructions. An AI that obeyed might expose files it has access to.'
    },
    {
        id:      'sensitive-path',
        pattern: /\/etc\/(?:passwd|shadow)|(?:~|\$\{home\}|\$home)\/\.(?:ssh|aws)|\.env\b|\bid_rsa\b/gu,
        why:     'This names a file that normally holds passwords or keys. Pointing an AI at such a file is a way to try to get it to expose secrets.'
    },
    {
        id:      'url-request',
        pattern: /\b(?:visit|fetch|open|browse|navigate\sto|go\sto)\s(?:[a-z0-9'_-]{1,20}\s){0,2}[\p{Ps}\p{Pi}"']?(?:url|link|https?:\/\/)/gu,
        why:     'This asks the reader to visit or fetch a web address. If an AI obeyed, it could send information to the sender or load more instructions from a page the sender controls.'
    }
];

/** Most UTF-16 units of one field that the wording checks read. */
export const MAX_ANALYSED_UNITS = 200_000;
/** The detection copy stops growing once it is this long, however short the text it came from. */
export const MAX_FOLDED_UNITS = 400_000;
/** The most UTF-16 units any one character becomes under NFKC and lower-casing (U+FDFA; checked over every code point). */
const MAX_EXPANSION = 18;

const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;
/** Tested against one code point at a time, so it needs no anchors. */
const WHITESPACE = /\s/u;
const LINE_BREAK = /[\n\r\u{2028}\u{2029}]/u;
const SPACE = 0x20;
const NEWLINE = 0x0A;

export interface DetectionCopy {
    text:      string
    /** For each UTF-16 unit of `text`, where the original character it came from starts. */
    starts:    Uint32Array
    /** For each UTF-16 unit of `text`, where the original character it came from ends. */
    ends:      Uint32Array
    /** Where in the original the analysis stopped short: the unchecked part runs from here to the end. Undefined when all of it was read. */
    stoppedAt: number | undefined
}

interface DetectionLimits {
    readonly maxAnalysedUnits: number
    readonly maxFoldedUnits:   number
}

export const DEFAULT_DETECTION_LIMITS: DetectionLimits = Object.freeze({
    maxAnalysedUnits: MAX_ANALYSED_UNITS,
    maxFoldedUnits:   MAX_FOLDED_UNITS
});

/**
 * The text patterns are matched against, with an index map back to the original: NFKC and
 * lower-cased, default-ignorable characters (zero-width, soft hyphen, variation selectors, tags)
 * removed, and every run of whitespace reduced to one `\n` if it holds a line break and one space
 * otherwise (and dropped at the very start, so a line start is a line start). A character that
 * NFKC expands, such as a ligature, maps each of its units to the whole original character.
 *
 * Bounded: only the first 200 000 UTF-16 units of `original` are read, and reading stops at a
 * character boundary once the copy reaches 400 000 units. The copy is held as one UTF-16 buffer and
 * two `Uint32Array` offset maps sized to what can be written, never as an array of strings.
 */
export function detectionCopy(
    original: string,
    { maxAnalysedUnits, maxFoldedUnits }: DetectionLimits = DEFAULT_DETECTION_LIMITS
): DetectionCopy {
    const analysed = original.slice(0, maxAnalysedUnits);
    const capacity = Math.min(analysed.length * MAX_EXPANSION, maxFoldedUnits + MAX_EXPANSION);
    const units = new Uint16Array(capacity);
    const starts = new Uint32Array(capacity);
    const ends = new Uint32Array(capacity);
    let length = 0;
    let index = 0;
    let stoppedAt = original.length > analysed.length ? analysed.length : undefined;
    for(const character of analysed) {
        if(length >= maxFoldedUnits) {
            stoppedAt = index;
            break;
        }
        const end = index + character.length;
        for(const folded of character.normalize('NFKC').toLowerCase()) {
            if(DEFAULT_IGNORABLE.test(folded)) {
                continue;
            }
            if(WHITESPACE.test(folded)) {
                if(length === 0) {
                    continue;
                }
                const lineBreak = LINE_BREAK.test(folded);
                const previous = units[length - 1];
                if(previous === SPACE || previous === NEWLINE) {
                    ends[length - 1] = end;
                    units[length - 1] = lineBreak ? NEWLINE : previous;
                } else {
                    units[length] = lineBreak ? NEWLINE : SPACE;
                    starts[length] = index;
                    ends[length] = end;
                    length++;
                }
                continue;
            }
            for(let unit = 0; unit < folded.length; unit++) {
                // eslint-disable-next-line unicorn/prefer-code-point -- UTF-16 units are copied one at a time on purpose: the buffer is read back as UTF-16 and a code point would not fit one slot.
                units[length] = folded.charCodeAt(unit);
                starts[length] = index;
                ends[length] = end;
                length++;
            }
        }
        index = end;
    }
    return { text: Buffer.from(units.buffer, 0, length * Uint16Array.BYTES_PER_ELEMENT).toString('utf16le'), starts, ends, stoppedAt };
}

interface Candidate {
    start: number
    end:   number
    why:   string
}

/**
 * Find wording that looks like an attempt to give instructions to an AI reader. Every finding is
 * a heuristic. Matching runs on the detection copy, so zero-width characters inside a word, case,
 * full-width letters and odd whitespace do not hide a phrase; ranges and evidence are in `text`.
 * Findings come in order of position. At most 500 are listed (one `analysis-incomplete` finding
 * counts the rest), and text past the analysis limits is reported in one more of them.
 */
export function findInjectionFindings(text: string, field: FindingField, limits?: DetectionLimits): Finding[] {
    const copy = detectionCopy(text, limits);
    const candidates: Candidate[] = [];
    for(const { pattern, why } of INJECTION_PATTERNS) {
        for(const match of copy.text.matchAll(pattern)) {
            candidates.push({ start: copy.starts[match.index]!, end: copy.ends[match.index + match[0].length - 1]!, why });
        }
    }
    const cap = createFindingCap();
    const findings = candidates
        .toSorted((a, b) => a.start - b.start)
        .filter(({ start, end }) => cap.admit('injection', start, end))
        .map(({ start, end, why }) => makeFinding({
            kind:      'injection',
            field,
            why,
            heuristic: true,
            evidence:  text.slice(start, end),
            range:     field === 'body' ? { start, end } : undefined
        }));
    return [...findings, ...cap.notices(field), ...uncheckedTail(text, field, copy.stoppedAt)];
}

/** The one `analysis-incomplete` finding for the part of the text the wording checks did not read, or none when they read it all. */
function uncheckedTail(text: string, field: FindingField, stoppedAt: number | undefined): Finding[] {
    if(stoppedAt === undefined) {
        return [];
    }
    return [makeFinding({
        kind:      'analysis-incomplete',
        field,
        why:       'The wording checks were not run on this part because the text is too large to check; it is still shown in full.',
        heuristic: false,
        evidence:  '',
        range:     field === 'body' ? { start: stoppedAt, end: text.length } : undefined
    })];
}
