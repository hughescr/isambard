import { describe, test, expect } from 'bun:test';
import { findCharacterFindings, invisibleLabel } from '@/integrations/email/inbound-findings/characters';
import type { Finding } from '@/integrations/email/inbound-findings/types';

const WELL_FORMED_WHY = /^[A-Z].{39,}\.$/s;

// Every non-ASCII character in this file is written as a braced escape so that nothing invisible or
// confusable sits in the source.
const ZWSP = '\u{200B}';
const ZWNJ = '\u{200C}';
const ZWJ = '\u{200D}';
const BOM = '\u{FEFF}';
const RLO = '\u{202E}';
const VS16 = '\u{FE0F}';
const VS15 = '\u{FE0E}';
const CYRILLIC_A = '\u{0430}';
const MAN = '\u{1F468}';
const WOMAN = '\u{1F469}';

/** `invisibleLabel` for the first code point of a one-character string. */
function labelOf(character: string): string | undefined {
    return invisibleLabel(character.codePointAt(0)!);
}

function summarise(findings: Finding[]): { kind: string, start: number | undefined, end: number | undefined, evidence: string }[] {
    return findings.map(f => ({ kind: f.kind, start: f.range?.start, end: f.range?.end, evidence: f.evidence }));
}

describe('invisibleLabel', () => {
    test.each([
        ['\u{200B}', 'U+200B'], ['\u{200C}', 'U+200C'], ['\u{200D}', 'U+200D'], ['\u{2060}', 'U+2060'], ['\u{FEFF}', 'U+FEFF'],
        ['\u{00AD}', 'U+00AD'], ['\u{034F}', 'U+034F'], ['\u{206A}', 'U+206A'], ['\u{3164}', 'U+3164']
    ])('labels invisible character %j', (character, label) => {
        expect(labelOf(character)).toBe(label);
    });

    test.each([
        ['\u{061C}', 'U+061C'], ['\u{200E}', 'U+200E'], ['\u{200F}', 'U+200F'],
        ['\u{202A}', 'U+202A'], ['\u{202B}', 'U+202B'], ['\u{202C}', 'U+202C'], ['\u{202D}', 'U+202D'], ['\u{202E}', 'U+202E'],
        ['\u{2066}', 'U+2066'], ['\u{2067}', 'U+2067'], ['\u{2068}', 'U+2068'], ['\u{2069}', 'U+2069']
    ])('labels bidi control %j', (character, label) => {
        expect(labelOf(character)).toBe(label);
    });

    test.each([
        ['\u{E0000}', 'U+E0000'], ['\u{E0001}', 'U+E0001'], ['\u{E0041}', 'U+E0041'], ['\u{E007F}', 'U+E007F'], ['\u{E0080}', 'U+E0080']
    ])('labels tag-block character %j, and the first one after the block', (character, label) => {
        expect(labelOf(character)).toBe(label);
    });

    test.each([
        ['\u{FE00}', 'U+FE00'], ['\u{FE0F}', 'U+FE0F'], ['\u{E0100}', 'U+E0100'], ['\u{E01EF}', 'U+E01EF']
    ])('labels variation selector %j', (character, label) => {
        expect(labelOf(character)).toBe(label);
    });

    test.each([
        ['\u{0000}', 'U+0000'], ['\u{0001}', 'U+0001'], ['\u{0008}', 'U+0008'], ['\u{000B}', 'U+000B'], ['\u{001B}', 'U+001B'],
        ['\u{007F}', 'U+007F'], ['\u{0085}', 'U+0085'], ['\u{009F}', 'U+009F'], ['\u{0600}', 'U+0600']
    ])('labels control or format character %j', (character, label) => {
        expect(labelOf(character)).toBe(label);
    });

    test.each(['\t', '\n', '\r', ' ', 'A', '~', '\u{00A0}', '\u{00E9}', '\u{2028}', '\u{2029}', '\u{202F}', '\u{3000}', '\u{0430}', '\u{1F600}', '\u{20E3}'])(
        'does not label ordinary character %j', (character) => {
            expect(labelOf(character)).toBeUndefined();
        }
    );

    test.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1_114_112])('does not label or throw on the invalid code point %d', (codePoint) => {
        expect(invisibleLabel(codePoint)).toBeUndefined();
    });

    test('accepts the last valid code point', () => {
        expect(() => invisibleLabel(1_114_111)).not.toThrow();
    });
});

describe('findCharacterFindings: invisible characters', () => {
    test('finds one zero-width space with its exact range and raw evidence', () => {
        const findings = findCharacterFindings(`ab${ZWSP}cd`, 'body');
        expect(findings).toHaveLength(1);
        expect(findings[0]).toStrictEqual({
            kind:      'invisible-character',
            label:     'run of invisible characters',
            why:       findings[0].why,
            heuristic: false,
            field:     'body',
            range:     { start: 2, end: 3 },
            evidence:  ZWSP
        });
        expect(findings[0].why).toMatch(WELL_FORMED_WHY);
    });

    test.each([ZWSP, ZWNJ, ZWJ, '\u{2060}', BOM, '\u{00AD}', '\u{FE01}', '\u{E0100}'])('flags %j as an invisible character', (ch) => {
        const findings = findCharacterFindings(`a${ch}b`, 'body');
        expect(summarise(findings)).toEqual([{ kind: 'invisible-character', start: 1, end: 1 + ch.length, evidence: ch }]);
    });

    test('merges adjacent invisible characters into one finding', () => {
        expect(summarise(findCharacterFindings(`a${ZWSP}${ZWNJ}${ZWJ}${BOM}b`, 'body')))
            .toEqual([{ kind: 'invisible-character', start: 1, end: 5, evidence: `${ZWSP}${ZWNJ}${ZWJ}${BOM}` }]);
    });

    test('does not merge invisible characters separated by a visible one', () => {
        expect(summarise(findCharacterFindings(`${ZWSP}x${ZWSP}`, 'body')))
            .toEqual([
                { kind: 'invisible-character', start: 0, end: 1, evidence: ZWSP },
                { kind: 'invisible-character', start: 2, end: 3, evidence: ZWSP }
            ]);
    });

    test('hostile: a long run of zero-width characters is one finding', () => {
        const run = ZWSP.repeat(20_000);
        const findings = findCharacterFindings(`a${run}b`, 'body');
        expect(findings).toHaveLength(1);
        expect(findings[0].range).toEqual({ start: 1, end: 20_001 });
        expect(findings[0].evidence).toBe(run);
    });

    test('ranges are UTF-16 offsets after astral characters', () => {
        expect(summarise(findCharacterFindings(`\u{1F600}\u{1F600}${ZWSP}`, 'body'))).toEqual([{ kind: 'invisible-character', start: 4, end: 5, evidence: ZWSP }]);
    });
});

describe('findCharacterFindings: other kinds', () => {
    test.each(['\u{061C}', '\u{200E}', '\u{200F}', '\u{202A}', '\u{202B}', '\u{202C}', '\u{202D}', RLO, '\u{2066}', '\u{2067}', '\u{2068}', '\u{2069}'])(
        'flags %j as a bidi control', (ch) => {
            const findings = findCharacterFindings(`a${ch}b`, 'body');
            expect(summarise(findings)).toEqual([{ kind: 'bidi-control', start: 1, end: 2, evidence: ch }]);
            expect(findings[0].why).toMatch(WELL_FORMED_WHY);
            expect(findings[0].label).toBe('run of bidi controls');
            expect(findings[0].heuristic).toBe(false);
        }
    );

    test.each(['\u{0000}', '\u{0001}', '\u{0008}', '\u{000B}', '\u{000C}', '\u{001B}', '\u{007F}', '\u{0085}', '\u{009F}', '\u{0600}', '\u{06DD}', '\u{110BD}'])(
        'flags %j as a control character', (ch) => {
            const findings = findCharacterFindings(`a${ch}b`, 'body');
            expect(summarise(findings)).toEqual([{ kind: 'control-character', start: 1, end: 1 + ch.length, evidence: ch }]);
            expect(findings[0].why).toMatch(WELL_FORMED_WHY);
            expect(findings[0].label).toBe('run of control characters');
        }
    );

    test('does not flag newline, tab or carriage return', () => {
        expect(findCharacterFindings('a\nb\tc\r\nd', 'body')).toEqual([]);
    });

    test('does not flag a non-breaking space, an ordinary space or accented letters', () => {
        expect(findCharacterFindings('caf\u{00E9} \u{00A0} \u{3000} \u{2028}', 'body')).toEqual([]);
    });

    test.each(['\u{E0000}', '\u{E0001}', '\u{E0020}', '\u{E0041}', '\u{E007F}'])('flags %j as a tag character', (ch) => {
        const findings = findCharacterFindings(`a${ch}b`, 'body');
        expect(summarise(findings)).toEqual([{ kind: 'tag-character', start: 1, end: 3, evidence: ch }]);
        expect(findings[0].why).toMatch(WELL_FORMED_WHY);
        expect(findings[0].label).toBe('run of tag characters');
    });

    test('the first code point after the tag block is not a tag character', () => {
        expect(findCharacterFindings('a\u{E0080}b', 'body')[0]?.kind).toBe('invisible-character');
    });

    test('merges a run of tag characters spelling hidden text, and reports ranges in UTF-16 units', () => {
        const hidden = [...'ignore'].map(c => String.fromCodePoint(917_504 + c.codePointAt(0)!)).join('');
        expect(hidden.length).toBe(12);
        const findings = findCharacterFindings(`hi ${hidden}!`, 'body');
        expect(summarise(findings)).toEqual([{ kind: 'tag-character', start: 3, end: 15, evidence: hidden }]);
    });

    test('adjacent characters of different kinds are separate findings', () => {
        expect(summarise(findCharacterFindings(`${ZWSP}${RLO}\u{0001}${ZWSP}`, 'body'))).toEqual([
            { kind: 'invisible-character', start: 0, end: 1, evidence: ZWSP },
            { kind: 'bidi-control',        start: 1, end: 2, evidence: RLO },
            { kind: 'control-character',   start: 2, end: 3, evidence: '\u{0001}' },
            { kind: 'invisible-character', start: 3, end: 4, evidence: ZWSP }
        ]);
    });

    test('a newline between two control characters splits them', () => {
        expect(summarise(findCharacterFindings('\u{0001}\n\u{0001}', 'body'))).toEqual([
            { kind: 'control-character', start: 0, end: 1, evidence: '\u{0001}' },
            { kind: 'control-character', start: 2, end: 3, evidence: '\u{0001}' }
        ]);
    });
});

describe('findCharacterFindings: emoji sequences', () => {
    test.each([
        ['an emoji presentation selector after an emoji', `\u{2764}${VS16}`],
        ['a text presentation selector after an emoji', `\u{1F600}${VS15}`],
        ['a keycap sequence', `1${VS16}\u{20E3}`],
        ['a joiner between two pictographs', `${MAN}${ZWJ}${WOMAN}`],
        ['a joiner chain', `${MAN}${ZWJ}${WOMAN}${ZWJ}\u{1F467}`],
        ['a joiner after a skin tone', `${MAN}\u{1F3FD}${ZWJ}${WOMAN}`],
        ['a joiner after a presentation selector', `\u{2764}${VS16}${ZWJ}\u{1F525}`]
    ])('does not flag %s', (_name, text) => {
        expect(findCharacterFindings(`x ${text} y`, 'body')).toEqual([]);
    });

    test('flags a presentation selector with no emoji before it', () => {
        expect(summarise(findCharacterFindings(`a${VS16}`, 'body'))).toEqual([{ kind: 'invisible-character', start: 1, end: 2, evidence: VS16 }]);
    });

    test('flags a presentation selector at the very start', () => {
        expect(summarise(findCharacterFindings(VS16, 'body'))).toEqual([{ kind: 'invisible-character', start: 0, end: 1, evidence: VS16 }]);
    });

    test('flags a presentation selector at index one when the character before is not an emoji', () => {
        expect(summarise(findCharacterFindings(`${ZWSP}${VS16}`, 'body'))).toEqual([{ kind: 'invisible-character', start: 0, end: 2, evidence: `${ZWSP}${VS16}` }]);
    });

    test('exempts a presentation selector at index one after a digit', () => {
        expect(findCharacterFindings(`5${VS16}`, 'body')).toEqual([]);
    });

    test('a second selector after the first is flagged: that is how bytes are smuggled', () => {
        expect(summarise(findCharacterFindings(`\u{1F600}${VS16}${VS16}`, 'body'))).toEqual([{ kind: 'invisible-character', start: 3, end: 4, evidence: VS16 }]);
    });

    test('a variation selector other than the two presentation selectors is flagged even after an emoji', () => {
        expect(summarise(findCharacterFindings('\u{1F600}\u{FE01}', 'body'))).toEqual([{ kind: 'invisible-character', start: 2, end: 3, evidence: '\u{FE01}' }]);
    });

    test.each([
        ['between two letters', `a${ZWJ}b`, 1, 2],
        ['after an emoji but before a letter', `${MAN}${ZWJ}b`, 2, 3],
        ['before an emoji but after a letter', `a${ZWJ}${WOMAN}`, 1, 2],
        ['at the end after an emoji', `${MAN}${ZWJ}`, 2, 3],
        ['at the very start', `${ZWJ}${MAN}`, 0, 1],
        ['doubled between emoji (both are flagged, as one run)', `${MAN}${ZWJ}${ZWJ}${WOMAN}`, 2, 4]
    ])('flags a joiner %s', (_name, text, start, end) => {
        const findings = findCharacterFindings(text, 'body');
        expect(findings).toHaveLength(1);
        expect(findings[0]).toMatchObject({ kind: 'invisible-character', range: { start, end } });
    });

    test('a presentation selector is judged by the character right before it, not by one two places back', () => {
        expect(summarise(findCharacterFindings(`1a${VS16}`, 'body'))).toEqual([{ kind: 'invisible-character', start: 2, end: 3, evidence: VS16 }]);
    });

    test('a joiner is judged by the characters right around it, not by a pictograph two places away', () => {
        expect(summarise(findCharacterFindings(`\u{A9}a${ZWJ}${WOMAN}`, 'body'))).toEqual([{ kind: 'invisible-character', start: 2, end: 3, evidence: ZWJ }]);
        expect(summarise(findCharacterFindings(`${MAN}${ZWJ}a\u{A9}`, 'body'))).toEqual([{ kind: 'invisible-character', start: 2, end: 3, evidence: ZWJ }]);
    });

    test.each([
        ['a zero-width space', ZWSP],
        ['a zero-width non-joiner', ZWNJ],
        ['a word joiner', '\u{2060}']
    ])('flags %s between two pictographs: only the joiner is ordinary there', (_name, character) => {
        expect(summarise(findCharacterFindings(`${MAN}${character}${WOMAN}`, 'body'))).toEqual([{ kind: 'invisible-character', start: 2, end: 3, evidence: character }]);
    });

    test('a joiner with room for only one unit before it still compares against that unit', () => {
        expect(summarise(findCharacterFindings(`\u{2764}${ZWJ}\u{1F525}`, 'body'))).toEqual([]);
    });

    test('tag characters that are not an emoji flag are flagged, even right after the flag emoji', () => {
        const noEnd = '\u{1F3F4}\u{E0067}\u{E0062}';
        expect(summarise(findCharacterFindings(noEnd, 'body'))).toEqual([{ kind: 'tag-character', start: 2, end: 6, evidence: '\u{E0067}\u{E0062}' }]);
    });
});

describe('findCharacterFindings: emoji flag sequences', () => {
    const TAG_G = '\u{E0067}';
    const TAG_B = '\u{E0062}';
    const TAG_E = '\u{E0065}';
    const TAG_N = '\u{E006E}';
    const END = '\u{E007F}';
    const FLAG = '\u{1F3F4}';

    test.each([
        ['England', `${FLAG}${TAG_G}${TAG_B}${TAG_E}${TAG_N}${TAG_G}${END}`],
        ['a two-letter region', `${FLAG}${TAG_G}${TAG_B}${END}`],
        ['seven tag characters', `${FLAG}${TAG_G.repeat(7)}${END}`],
        ['a tag digit', `${FLAG}${TAG_G}${TAG_B}\u{E0031}${END}`],
        ['the first tag digit and the last tag letter', `${FLAG}\u{E0030}\u{E007A}${END}`],
        ['the last tag digit and the first tag letter', `${FLAG}\u{E0039}\u{E0061}${END}`]
    ])('does not flag a well-formed subdivision flag: %s', (_name, flag) => {
        expect(findCharacterFindings(`see ${flag} here`, 'body')).toEqual([]);
    });

    test('two flags in a row are both left alone', () => {
        const flag = `${FLAG}${TAG_G}${TAG_B}${END}`;
        expect(findCharacterFindings(`${flag}${flag}`, 'body')).toEqual([]);
    });

    test.each([
        ['one tag character', `${FLAG}${TAG_G}${END}`, 2, 6],
        ['eight tag characters', `${FLAG}${TAG_G.repeat(8)}${END}`, 2, 20],
        ['a capital tag letter', `${FLAG}${TAG_G}\u{E0041}${END}`, 2, 8],
        ['a tag space', `${FLAG}${TAG_G}\u{E0020}${TAG_B}${END}`, 2, 10],
        ['the tag just below the digits', `${FLAG}${TAG_G}\u{E002F}${END}`, 2, 8],
        ['the tag just above the digits', `${FLAG}${TAG_G}\u{E003A}${END}`, 2, 8],
        ['the tag just below the letters', `${FLAG}${TAG_G}\u{E0060}${END}`, 2, 8],
        ['the tag just above the letters', `${FLAG}${TAG_G}\u{E007B}${END}`, 2, 8],
        ['no closing tag', `${FLAG}${TAG_G}${TAG_B}x`, 2, 6],
        ['only the closing tag', `${FLAG}${END}`, 2, 4]
    ])('still flags %s after the flag emoji', (_name, text, start, end) => {
        const findings = summarise(findCharacterFindings(text, 'body'));
        expect(findings).toHaveLength(1);
        expect(findings[0]).toMatchObject({ kind: 'tag-character', start, end });
    });

    test('tag characters before or after a flag are still flagged, as separate runs', () => {
        const flag = `${FLAG}${TAG_G}${TAG_B}${END}`;
        expect(summarise(findCharacterFindings(`${TAG_E}${flag}${TAG_N}`, 'body'))).toEqual([
            { kind: 'tag-character', start: 0, end: 2, evidence: TAG_E },
            { kind: 'tag-character', start: 10, end: 12, evidence: TAG_N }
        ]);
    });

    test('tag characters spelling hidden text are flagged when there is no flag emoji', () => {
        expect(summarise(findCharacterFindings(`a${TAG_G}${TAG_B}${END}`, 'body'))).toEqual([{ kind: 'tag-character', start: 1, end: 7, evidence: `${TAG_G}${TAG_B}${END}` }]);
    });
});

describe('findCharacterFindings: the blank-looking characters', () => {
    test.each([
        ['Braille pattern blank', '\u{2800}'],
        ['Hangul choseong filler', '\u{115F}'],
        ['Hangul jungseong filler', '\u{1160}'],
        ['Hangul filler', '\u{3164}'],
        ['halfwidth Hangul filler', '\u{FFA0}']
    ])('flags the %s as an invisible character', (_name, ch) => {
        expect(summarise(findCharacterFindings(`a${ch}b`, 'body'))).toEqual([{ kind: 'invisible-character', start: 1, end: 2, evidence: ch }]);
        expect(invisibleLabel(ch.codePointAt(0)!)).toBe(`U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`);
    });

    test('other Braille patterns are ordinary characters', () => {
        expect(findCharacterFindings('\u{2801}\u{283F}\u{28FF}', 'body')).toEqual([]);
        expect(invisibleLabel(0x28_01)).toBeUndefined();
    });
});

describe('findCharacterFindings: joiners in the scripts that are spelled with them', () => {
    const PAIRS: [string, string, string][] = [
        ['Arabic', '\u{0628}', '\u{062C}'],
        ['Devanagari', '\u{0915}', '\u{0937}'],
        ['Bengali', '\u{0995}', '\u{09B7}'],
        ['Gurmukhi', '\u{0A15}', '\u{0A24}'],
        ['Gujarati', '\u{0A95}', '\u{0AB7}'],
        ['Oriya', '\u{0B15}', '\u{0B37}'],
        ['Tamil', '\u{0B95}', '\u{0BB7}'],
        ['Telugu', '\u{0C15}', '\u{0C37}'],
        ['Kannada', '\u{0C95}', '\u{0CB7}'],
        ['Malayalam', '\u{0D15}', '\u{0D37}'],
        ['Sinhala', '\u{0D9A}', '\u{0DC2}']
    ];

    test.each(PAIRS)('does not flag a zero-width non-joiner or joiner between two %s letters', (_script, first, second) => {
        expect(findCharacterFindings(`${first}${ZWNJ}${second}`, 'body')).toEqual([]);
        expect(findCharacterFindings(`${first}${ZWJ}${second}`, 'body')).toEqual([]);
    });

    test('Persian: a non-joiner inside a word is ordinary spelling', () => {
        const word = '\u{0645}\u{06CC}\u{200C}\u{062E}\u{0648}\u{0627}\u{0647}\u{0645}';
        expect(findCharacterFindings(`say ${word} now`, 'body')).toEqual([]);
    });

    test('Devanagari: a joiner after a virama (a combining mark) is ordinary spelling', () => {
        expect(findCharacterFindings('\u{0915}\u{094D}\u{200D}\u{0937}', 'body')).toEqual([]);
        expect(findCharacterFindings('\u{0915}\u{094D}\u{200C}\u{0937}', 'body')).toEqual([]);
    });

    test.each([
        ['between two Latin letters', `a${ZWNJ}b`, 1, 2],
        ['between an Arabic letter and a Latin one', `\u{0628}${ZWNJ}b`, 1, 2],
        ['between a Latin letter and an Arabic one', `a${ZWNJ}\u{0628}`, 1, 2],
        ['(a joiner) between an Arabic letter and a Latin one', `\u{0628}${ZWJ}b`, 1, 2],
        ['(a joiner) between a Latin letter and an Arabic one', `a${ZWJ}\u{0628}`, 1, 2],
        ['(a joiner) between two Hebrew letters', `\u{05D0}${ZWJ}\u{05D1}`, 1, 2],
        ['between two Hebrew letters, which is not a joiner script', `\u{05D0}${ZWNJ}\u{05D1}`, 1, 2],
        ['after an Arabic letter at the end of the text', `\u{0628}${ZWNJ}`, 1, 2],
        ['before an Arabic letter at the start of the text', `${ZWNJ}\u{0628}`, 0, 1],
        ['after an Arabic letter before a space', `\u{0628}${ZWNJ} \u{062C}`, 1, 2],
        ['after an Arabic letter before a digit', `\u{0628}${ZWNJ}1`, 1, 2],
        ['before an Arabic mark that is not a letter', `\u{0628}${ZWNJ}\u{064E}`, 1, 2],
        ['with a Latin letter between it and an Arabic letter before', `\u{0628}a${ZWNJ}b`, 2, 3],
        ['with a Latin letter between it and an Arabic letter after', `a${ZWNJ}b\u{062C}`, 1, 2],
        ['with an Arabic letter two before but a Latin one next to it', `\u{0628}a${ZWNJ}\u{062C}`, 2, 3],
        ['after an Arabic digit, which is in the script but not a letter', `\u{0661}${ZWNJ}\u{0628}`, 1, 2],
        ['before an Arabic digit', `\u{0628}${ZWNJ}\u{0662}`, 1, 2],
        ['as a doubled run between Arabic letters', `\u{0628}${ZWNJ}${ZWNJ}\u{062C}`, 1, 3],
        ['a joiner and a non-joiner together between Arabic letters', `\u{0628}${ZWJ}${ZWNJ}\u{062C}`, 1, 3]
    ])('still flags a joiner %s', (_name, text, start, end) => {
        const findings = findCharacterFindings(text, 'body');
        expect(findings).toHaveLength(1);
        expect(findings[0]).toMatchObject({ kind: 'invisible-character', range: { start, end } });
    });
});

describe('findCharacterFindings: direction marks next to right-to-left letters', () => {
    test.each([
        ['left-to-right mark', '\u{200E}'],
        ['right-to-left mark', '\u{200F}'],
        ['Arabic letter mark', '\u{061C}']
    ])('does not flag a %s straight after or before an Arabic or Hebrew letter', (_name, mark) => {
        expect(findCharacterFindings(`\u{0628}${mark}`, 'body')).toEqual([]);
        expect(findCharacterFindings(`${mark}\u{0628}`, 'body')).toEqual([]);
        expect(findCharacterFindings(`\u{05D0}${mark}`, 'body')).toEqual([]);
        expect(findCharacterFindings(`${mark}\u{05D0}`, 'body')).toEqual([]);
        expect(findCharacterFindings(`1 \u{05D0}\u{05D1}${mark} (2)`, 'body')).toEqual([]);
        expect(findCharacterFindings(`a${mark}\u{05D0}`, 'body')).toEqual([]);
        expect(findCharacterFindings(`\u{0628}${mark}a`, 'body')).toEqual([]);
    });

    test.each([
        ['left-to-right mark', '\u{200E}'],
        ['right-to-left mark', '\u{200F}'],
        ['Arabic letter mark', '\u{061C}']
    ])('still flags a %s between Latin letters, digits or spaces, or beside an Arabic mark that is not a letter', (_name, mark) => {
        expect(findCharacterFindings(`a${mark}b`, 'body')).toHaveLength(1);
        expect(findCharacterFindings(`1${mark}2`, 'body')).toHaveLength(1);
        expect(findCharacterFindings(` ${mark} `, 'body')).toHaveLength(1);
        expect(findCharacterFindings(`\u{0661}${mark}\u{0662}`, 'body')).toHaveLength(1);
        expect(findCharacterFindings(`\u{05D0} ${mark} \u{05D1}`, 'body')).toHaveLength(1);
        expect(findCharacterFindings(mark, 'body')).toHaveLength(1);
    });

    test('only the letter right next to the mark counts, not one two characters away', () => {
        expect(findCharacterFindings('\u{05D0}a\u{200F}b', 'body')).toHaveLength(1);
        expect(findCharacterFindings('a\u{200F}b\u{05D0}', 'body')).toHaveLength(1);
        expect(findCharacterFindings('\u{0628}a\u{061C}b', 'body')).toHaveLength(1);
    });

    test.each(['\u{202A}', '\u{202B}', '\u{202C}', '\u{202D}', '\u{202E}', '\u{2066}', '\u{2067}', '\u{2068}', '\u{2069}'])(
        'always flags the embedding, override or isolate control %j, even between Hebrew letters', (control) => {
            const findings = findCharacterFindings(`\u{05D0}${control}\u{05D1}`, 'body');
            expect(findings).toHaveLength(1);
            expect(findings[0]).toMatchObject({ kind: 'bidi-control', range: { start: 1, end: 2 } });
        }
    );
});

describe('findCharacterFindings: the cap on findings of one kind', () => {
    test('500 runs are all listed, with no notice', () => {
        const findings = findCharacterFindings(`${ZWSP}x`.repeat(500), 'body');
        expect(findings).toHaveLength(500);
        expect(findings.some(f => f.kind === 'analysis-incomplete')).toBe(false);
    });

    test('a 501st run is not listed: it is counted in one notice that says where the unlisted ones are', () => {
        const findings = findCharacterFindings(`${ZWSP}x`.repeat(503), 'body');
        expect(findings.filter(f => f.kind === 'invisible-character')).toHaveLength(500);
        expect(findings.at(499)!.range).toEqual({ start: 998, end: 999 });
        const notices = findings.filter(f => f.kind === 'analysis-incomplete');
        expect(notices).toStrictEqual([{
            kind:      'analysis-incomplete',
            label:     'unchecked part',
            why:       'Only the first 500 runs of invisible characters are listed. 3 more runs of invisible characters were not listed.',
            heuristic: false,
            field:     'body',
            range:     { start: 1000, end: 1005 },
            evidence:  ''
        }]);
        expect(findings).toHaveLength(501);
    });

    test('a flood of one kind does not displace another: each kind has its own 500', () => {
        const text = `${ZWSP}x`.repeat(501) + `${RLO}x`.repeat(2) + `p${CYRILLIC_A}y `.repeat(501);
        const counts = new Map<string, number>();
        for(const finding of findCharacterFindings(text, 'body')) {
            counts.set(finding.kind, (counts.get(finding.kind) ?? 0) + 1);
        }
        expect(Object.fromEntries(counts)).toEqual({ 'invisible-character': 500, 'bidi-control': 2, 'mixed-script': 500, 'analysis-incomplete': 2 });
    });

    test('a flood in a field other than the body is capped too, and its notice has no range', () => {
        const findings = findCharacterFindings(`${ZWSP}x`.repeat(501), 'subject');
        expect(findings).toHaveLength(501);
        expect(findings.at(-1)).toStrictEqual({
            kind:      'analysis-incomplete',
            label:     'unchecked part',
            why:       'Only the first 500 runs of invisible characters are listed. 1 more run of invisible characters was not listed.',
            heuristic: false,
            field:     'subject',
            evidence:  ''
        });
    });

    test('hostile: alternating invisible characters make runs, so a long body stays within the cap', () => {
        const findings = findCharacterFindings(`${ZWSP}${RLO}`.repeat(2000), 'body');
        expect(findings.filter(f => f.kind === 'invisible-character')).toHaveLength(500);
        expect(findings.filter(f => f.kind === 'bidi-control')).toHaveLength(500);
        expect(findings.filter(f => f.kind === 'analysis-incomplete')).toHaveLength(2);
    });
});

describe('findCharacterFindings: mixed scripts', () => {
    test('flags a Latin word with a Cyrillic letter', () => {
        const word = `p${CYRILLIC_A}ypal`;
        const findings = findCharacterFindings(word, 'body');
        expect(findings).toHaveLength(1);
        expect(findings[0]).toStrictEqual({
            kind:      'mixed-script',
            label:     'mixed-script word',
            why:       findings[0].why,
            heuristic: true,
            field:     'body',
            range:     { start: 0, end: 6 },
            evidence:  word
        });
        expect(findings[0].why).toMatch(WELL_FORMED_WHY);
    });

    test.each([
        ['Cyrillic', 'pa\u{0443}pal'],
        ['Greek', 'p\u{03B1}ypal'],
        ['Armenian', '\u{0585}ffice']
    ])('flags a word mixing Latin with %s letters', (_script, word) => {
        expect(summarise(findCharacterFindings(`see ${word} now`, 'body'))).toEqual([{ kind: 'mixed-script', start: 4, end: 4 + word.length, evidence: word }]);
    });

    test('flags only the mixed word among ordinary ones, with the right offsets', () => {
        const mixed = 'pay\u{0440}al';
        const text = `hello \u{043F}\u{0440}\u{0438}\u{0432}\u{0435}\u{0442} ${mixed}, world`;
        expect(summarise(findCharacterFindings(text, 'body'))).toEqual([{ kind: 'mixed-script', start: 13, end: 19, evidence: mixed }]);
    });

    test('flags each mixed word separately', () => {
        expect(summarise(findCharacterFindings(`p${CYRILLIC_A}l x${CYRILLIC_A}y`, 'body'))).toEqual([
            { kind: 'mixed-script', start: 0, end: 3, evidence: `p${CYRILLIC_A}l` },
            { kind: 'mixed-script', start: 4, end: 7, evidence: `x${CYRILLIC_A}y` }
        ]);
    });

    test('does not flag a word in one script', () => {
        expect(findCharacterFindings('paypal \u{043F}\u{0440}\u{0438}\u{0432}\u{0435}\u{0442} \u{03B1}\u{03B2}\u{03B3} \u{0585}\u{0585} caf\u{00E9}', 'body')).toEqual([]);
    });

    test('does not flag Cyrillic next to Greek: the check is for Latin look-alikes', () => {
        expect(findCharacterFindings(`${CYRILLIC_A}\u{03B1}`, 'body')).toEqual([]);
    });

    test('a hyphen, space or digit ends a word, so the two sides are not mixed', () => {
        const cyrillic = '\u{0440}\u{0430}\u{0443}';
        expect(findCharacterFindings(`pay-${cyrillic} pay ${cyrillic} pay1${cyrillic}`, 'body')).toEqual([]);
    });

    test('a combining mark stays inside its word', () => {
        const word = 'pa\u{0301}\u{0443}pal';
        expect(summarise(findCharacterFindings(word, 'body'))).toEqual([{ kind: 'mixed-script', start: 0, end: word.length, evidence: word }]);
    });

    test('hostile: a very long Latin word ending in one Cyrillic letter is found without delay', () => {
        const word = `${'a'.repeat(100_000)}${CYRILLIC_A}`;
        const findings = findCharacterFindings(word, 'body');
        expect(findings).toHaveLength(1);
        expect(findings[0].range).toEqual({ start: 0, end: 100_001 });
    });
});

describe('findCharacterFindings: fields', () => {
    test.each(['subject', 'from', 'attachment'] as const)('findings in the %s field carry no range', (field) => {
        const findings = findCharacterFindings(`p${CYRILLIC_A}l${ZWSP}`, field);
        expect(findings.map(f => ({ kind: f.kind, field: f.field, evidence: f.evidence, hasRange: 'range' in f }))).toEqual([
            { kind: 'invisible-character', field, evidence: ZWSP,                hasRange: false },
            { kind: 'mixed-script',        field, evidence: `p${CYRILLIC_A}l`,  hasRange: false }
        ]);
    });

    test('empty text has no findings', () => {
        expect(findCharacterFindings('', 'body')).toEqual([]);
    });

    test('never throws on lone surrogates', () => {
        expect(() => findCharacterFindings(`\u{D800}a\u{DC00}${ZWSP}`, 'body')).not.toThrow();
    });
});
