import { makeFinding } from './kinds';
import { createFindingCap, type FindingCap } from './limits';
import type { Finding, FindingField, FindingKind } from './types';

type CharacterKind = Extract<FindingKind, 'invisible-character' | 'bidi-control' | 'control-character' | 'tag-character' | 'mixed-script'>;

const WHY: Record<CharacterKind, string> = {
    'invisible-character': 'These characters take no space on screen, so a person reading the email cannot see them, but Izzy reads them. They can hide instructions or break up words to slip past filters.',
    'bidi-control':        'These characters change the direction text is displayed in, so what a person sees can differ from the order Izzy reads. They can make text look different from what it is.',
    'control-character':   'Control and format characters are usually invisible and rarely needed in ordinary mail. They can hide text or confuse the software that reads it.',
    'tag-character':       'Tag characters spell out hidden text that is invisible on screen but that a model can read. This is a known way to hide instructions in an email.',
    'mixed-script':        'This word mixes Latin letters with letters from another alphabet, such as a Cyrillic "a" in place of a Latin one. Look-alike letters are used to fake names and to slip past filters.'
};

/**
 * Every character any check below could flag; a global regex finds them all in one pass. The first
 * alternative is a well-formed emoji flag (the flag emoji, two to seven tag letters or digits, and
 * the cancel tag), which is taken whole and left alone; the tag characters of anything else are
 * found one by one. U+2800 (Braille blank) is the one visible-looking blank that is not default-ignorable.
 */
const FLAGGED_CHARACTER = /\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{2,7}\u{E007F}|[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u{2800}]/gu;
const EMOJI_FLAG_START = '\u{1F3F4}';

const TAG_CHARACTER = /[\u{E0000}-\u{E007F}]/u;
const BIDI_CONTROL = /[\u{061C}\u{200E}\u{200F}\u{202A}-\u{202E}\u{2066}-\u{2069}]/u;
const PLAIN_WHITESPACE = /[\t\n\r]/u;
const CONTROL = /\p{Cc}/u;
const INVISIBLE_LOOKING = /[\p{Default_Ignorable_Code_Point}\u{2800}]/u;
const FORMAT = /\p{Cf}/u;

/** What kind of finding one character is, or undefined for an ordinary one. Tag characters are checked first: they are also format characters. */
function classify(character: string): CharacterKind | undefined {
    if(TAG_CHARACTER.test(character)) {
        return 'tag-character';
    }
    if(BIDI_CONTROL.test(character)) {
        return 'bidi-control';
    }
    if(PLAIN_WHITESPACE.test(character)) {
        return undefined;
    }
    if(CONTROL.test(character)) {
        return 'control-character';
    }
    if(INVISIBLE_LOOKING.test(character)) {
        return 'invisible-character';
    }
    return FORMAT.test(character) ? 'control-character' : undefined;
}

/** The first number that is not a code point; `String.fromCodePoint` throws from here up. */
// Stryker disable next-line NumberLiteralValue: the mutant lowers the limit by one, which turns away U+10FFFF; that is a noncharacter (neither invisible, control, format nor tag), so `invisibleLabel` answers undefined for it either way.
const CODE_POINT_LIMIT = 0x11_00_00;

/**
 * Characters to draw visibly: `U+XXXX` for a code point that is invisible, a bidi control, a
 * control or format character, or a tag character; undefined for anything else. Newline, tab and
 * carriage return are ordinary. Context-free: an emoji presentation selector gets a label here
 * even though the findings do not report one that follows an emoji.
 */
export function invisibleLabel(codePoint: number): string | undefined {
    if(!Number.isInteger(codePoint) || codePoint < 0 || codePoint >= CODE_POINT_LIMIT) {
        return undefined;
    }
    if(classify(String.fromCodePoint(codePoint)) === undefined) {
        return undefined;
    }
    return `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`;
}

const EMOJI_BEFORE = /\p{Emoji}$/u;
const PICTOGRAPH_OR_SELECTOR_BEFORE = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{FE0F}]$/u;
const PICTOGRAPH_AFTER = /^\p{Extended_Pictographic}/u;

/**
 * Scripts whose ordinary spelling uses zero-width joiners and non-joiners: Arabic (and Persian,
 * which is written in it) and the Indic scripts. A joiner counts as ordinary only between letters
 * of these: after a letter or a combining mark (a virama), before a letter.
 */
const JOINER_SCRIPT_BEFORE = /(?=[\p{L}\p{M}])[\p{Script=Arabic}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}]$/u;
const JOINER_SCRIPT_AFTER = /^(?=\p{L})[\p{Script=Arabic}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}]/u;
/** A right-to-left letter, where a direction mark is ordinary: it keeps neighbouring numbers and punctuation in order. */
const RTL_LETTER_BEFORE = /(?=\p{L})[\p{Script=Arabic}\p{Script=Hebrew}]$/u;
const RTL_LETTER_AFTER = /^(?=\p{L})[\p{Script=Arabic}\p{Script=Hebrew}]/u;

/** The longest code point is two UTF-16 units, so two units either side are enough context. */
// Stryker disable next-line NumberLiteralValue: every pattern tested on the context is anchored to the one code point beside the character (`$` for the units before, `^` for those after), so a third unit that the mutant adds on the far side is never read.
const CONTEXT_UNITS = 2;

const ZERO_WIDTH_JOINER = '\u{200D}';
const PRESENTATION_SELECTOR = /[\u{FE0F}\u{FE0E}]/u;
/** Zero-width joiner and non-joiner. */
const JOINER = /[\u{200C}\u{200D}]/u;
/** Left-to-right mark, right-to-left mark and Arabic letter mark: the invisible direction marks that ordinary right-to-left text uses. */
const DIRECTION_MARK = /[\u{200E}\u{200F}\u{061C}]/u;

/**
 * True for the invisible characters that ordinary writing uses: a presentation selector straight
 * after an emoji (or digit, for keycaps); a joiner between two pictographs; a joiner or non-joiner
 * inside a word of a script spelled with them; a direction mark touching a right-to-left letter.
 * Everything else, including a second selector in a row and the embedding, override and isolate
 * controls, is still reported, because that is how bytes are smuggled and text is disguised.
 */
function isOrdinaryUse(text: string, index: number, character: string): boolean {
    const before = text.slice(Math.max(index - CONTEXT_UNITS, 0), index);
    const afterStart = index + 1;
    const after = text.slice(afterStart, afterStart + CONTEXT_UNITS);
    if(PRESENTATION_SELECTOR.test(character)) {
        return EMOJI_BEFORE.test(before);
    }
    if(character === ZERO_WIDTH_JOINER && PICTOGRAPH_OR_SELECTOR_BEFORE.test(before) && PICTOGRAPH_AFTER.test(after)) {
        return true;
    }
    if(JOINER.test(character)) {
        return JOINER_SCRIPT_BEFORE.test(before) && JOINER_SCRIPT_AFTER.test(after);
    }
    return DIRECTION_MARK.test(character) && (RTL_LETTER_BEFORE.test(before) || RTL_LETTER_AFTER.test(after));
}

interface Run {
    kind:  CharacterKind
    start: number
    end:   number
}

/**
 * Runs of adjacent flagged characters of one kind. A run of 500 zero-width characters is one run.
 * Each finished run asks `cap` before it is kept, so a body of alternating invisible characters
 * keeps 500 runs of each kind and counts the rest instead of holding them all.
 */
function flaggedRuns(text: string, cap: FindingCap): Run[] {
    const runs: Run[] = [];
    let current: Run | undefined;
    const finish = (): void => {
        if(current && cap.admit(current.kind, current.start, current.end)) {
            runs.push(current);
        }
    };
    for(const match of text.matchAll(FLAGGED_CHARACTER)) {
        const [character] = match;
        const { index } = match;
        // Stryker disable next-line StringMethodArgSwap: `character` is a whole flag sequence, which starts with the flag emoji, or one code point, which contains the two-unit flag emoji only if it is that emoji, and U+1F3F4 is not matched by the second alternative; so `includes` and `startsWith` agree for every match.
        const kind = character.startsWith(EMOJI_FLAG_START) ? undefined : classify(character);
        if(kind === undefined || isOrdinaryUse(text, index, character)) {
            continue;
        }
        if(current?.kind === kind && current.end === index) {
            current.end = index + character.length;
        } else {
            finish();
            current = { kind, start: index, end: index + character.length };
        }
    }
    finish();
    return runs;
}

/**
 * Words are runs of letters and combining marks. Linear: one pass, and each word is tested twice
 * with unanchored single-class regexes that stop at the first hit.
 */
const WORD = /[\p{L}\p{M}]+/gu;
const LATIN_LETTER = /\p{Script=Latin}/u;
const LOOK_ALIKE_LETTER = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}]/u;

function mixedScriptWords(text: string, cap: FindingCap): Run[] {
    const words: Run[] = [];
    for(const match of text.matchAll(WORD)) {
        const [word] = match;
        const start = match.index;
        const end = start + word.length;
        if(LATIN_LETTER.test(word) && LOOK_ALIKE_LETTER.test(word) && cap.admit('mixed-script', start, end)) {
            words.push({ kind: 'mixed-script', start, end });
        }
    }
    return words;
}

/**
 * Find invisible, bidi, control, format and tag characters and words that mix Latin letters with
 * Cyrillic, Greek or Armenian ones. Scans by code point; ranges are UTF-16 offsets into `text`
 * and are only set when `field` is `body`. Adjacent flagged characters of one kind are one finding.
 * At most 500 findings of each kind are listed; one `analysis-incomplete` finding per capped kind
 * counts the rest.
 */
export function findCharacterFindings(text: string, field: FindingField): Finding[] {
    const cap = createFindingCap();
    const found = [...flaggedRuns(text, cap), ...mixedScriptWords(text, cap)].map(({ kind, start, end }) => makeFinding({
        kind,
        field,
        why:       WHY[kind],
        heuristic: kind === 'mixed-script',
        evidence:  text.slice(start, end),
        range:     field === 'body' ? { start, end } : undefined
    }));
    return [...found, ...cap.notices(field)];
}
