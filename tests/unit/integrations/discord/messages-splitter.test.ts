import { describe, expect, test } from 'bun:test';
import { DISCORD_MAX_LENGTH, DISCORD_SAFE_LENGTH, exceedsLimit, splitMessage } from '@/integrations/discord/messages';

const atDefaultLimit = 'x'.repeat(1900);

const splits: [name: string, text: string, limit: number | undefined, expected: string[]][] = [
    ['empty input', '', 10, ['']],
    ['whitespace-only input', ' \t\n ', 10, ['']],
    ['trims the edges before checking the limit', '  aa  bb  ', 6, ['aa  bb']],
    ['preserves single newlines and blank lines when it fits', 'ab\ncd\n\n\n ef', 20, ['ab\ncd\n\n\n ef']],
    ['preserves URLs, markdown and emoji when it fits', '**Hi 👨‍👩‍👧‍👦** https://example.com/a.b', 80, ['**Hi 👨‍👩‍👧‍👦** https://example.com/a.b']],
    ['uses the default limit exactly', atDefaultLimit, undefined, [atDefaultLimit]],
    ['splits just over the default limit', `${atDefaultLimit}z`, undefined, [atDefaultLimit, 'z']],
    ['accumulates paragraphs with two newlines', 'aa\n\nbb\n\ncc', 6, ['aa\n\nbb', 'cc']],
    ['counts both newline characters when checking fit', 'aa\n\nbb', 5, ['aa', 'bb']],
    ['treats runs of three or more newlines as a break', 'aa\n\n\nbb\n\n\n\ncc', 6, ['aa\n\nbb', 'cc']],
    ['trims paragraphs and skips empty ones', 'aa\n\n \t\n\n bb \n\n cc', 6, ['aa\n\nbb', 'cc']],
    ['preserves a single newline in a fitting paragraph', 'ab\ncd\n\nef', 5, ['ab\ncd', 'ef']],
    ['flushes an accumulated paragraph before a large one', 'aa\n\nbbb ccc ddd\n\nee', 7, ['aa', 'bbb ccc', 'ddd', 'ee']],
    ['skips empty chunks around consecutive large paragraphs', 'abcdef\n\nghijkl', 4, ['abcd', 'ef', 'ghij', 'kl']],
    ['keeps sentences intact when the word split would differ', 'abc. def ghi.', 8, ['abc.', 'def ghi.']],
    ['recognizes period, question mark and exclamation mark before whitespace', 'One.\t Two?\nThree! Last.', 10, ['One. Two?', 'Three!', 'Last.']],
    ['fits two sentences at the exact combined length', 'One. Two. Three.', 9, ['One. Two.', 'Three.']],
    ['counts the sentence separator when checking fit', 'One. Two. Three.', 8, ['One.', 'Two.', 'Three.']],
    ['keeps internal whitespace in fitting sentence units', 'Alpha.  Beta Gamma tail', 12, ['Alpha.', 'Beta Gamma', 'tail']],
    ['retains an unpunctuated tail without repeating earlier sentences', 'Start. middle remainder', 16, ['Start.', 'middle remainder']],
    ['does not split within dotted text', 'v1.2.3 next. End.', 12, ['v1.2.3 next.', 'End.']],
    ['flushes a sentence before an oversized one and then starts fresh', 'Hi. aa bb cc dd. End.', 8, ['Hi.', 'aa bb cc', 'dd.', 'End.']],
    ['skips empty chunks around consecutive oversized sentences', 'abcdef. ghijkl.', 4, ['abcd', 'ef.', 'ghij', 'kl.']],
    ['collapses varied whitespace when splitting words', 'aa\t \nbb   cc dd', 8, ['aa bb cc', 'dd']],
    ['counts the word separator when checking fit', 'aaa bbb ccc', 6, ['aaa', 'bbb', 'ccc']],
    ['flushes accumulated words before character chunks and then starts fresh', 'aa bb abcdefghij cc dd', 5, ['aa bb', 'abcde', 'fghij', 'cc dd']],
    ['splits an exact multiple with no empty tail', 'abcdeabcdeabcde', 5, ['abcde', 'abcde', 'abcde']],
    ['retains a short remainder in order across two long words', 'abcdefghij klmnopqrs', 4, ['abcd', 'efgh', 'ij', 'klmn', 'opqr', 's']],
];

describe('Discord message splitter', () => {
    test.each(splits)('%s', (_name, text, limit, expected) => {
        expect(splitMessage(text, limit)).toEqual(expected);
    });

    test('keeps the default length below the API cap', () => {
        expect(DISCORD_SAFE_LENGTH).toBe(1900);
        expect(DISCORD_MAX_LENGTH).toBe(2000);
    });

    test.each([[49, 50, false], [50, 50, false], [51, 50, true], [0, 0, false], [1, 0, true]])(
        'exceedsLimit(%i, %i) is %s', (length, limit, expected) => {
            expect(exceedsLimit(length, limit)).toBe(expected);
        }
    );
});
