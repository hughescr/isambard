import { describe, expect, test } from 'bun:test';
import path from 'node:path';

/** The committed script, read once at import time from the repository root (never from the working directory). */
const SCRIPT_PATH = path.join(import.meta.dir, '..', '..', '..', 'tools', 'run-stryker.sh');
const SCRIPT_TEXT = await Bun.file(SCRIPT_PATH).text();
const SCRIPT_LINES = SCRIPT_TEXT.split('\n');

/** Lines that carry code: neither blank nor a comment. */
const CODE_LINES = SCRIPT_LINES.filter(line => line.trim() !== '' && !line.trim().startsWith('#'));

describe('tools/run-stryker.sh', () => {
    const opCalls = CODE_LINES.filter(line => /\bop\s+read\b/u.test(line));

    test('reads the Claude token from 1Password in exactly one place', () => {
        expect(opCalls).toHaveLength(1);
    });

    test('calls the 1Password CLI nowhere else', () => {
        expect(CODE_LINES.filter(line => /(?:^|[\s$(`;|&])op\s/u.test(line) && !line.includes('op read'))).toStrictEqual([]);
    });

    test('reads the token only when MUTATE_DISCOVER is set and the token is not already set', () => {
        const opLine = CODE_LINES.indexOf(opCalls[0] ?? '');
        const guard = CODE_LINES.slice(0, opLine).findLast(line => line.trimStart().startsWith('if '));

        expect(guard).toContain('MUTATE_DISCOVER');
        expect(guard).toContain('CLAUDE_CODE_OAUTH_TOKEN');
        expect(guard).toMatch(/\[ -n "\$\{MUTATE_DISCOVER:-\}" \]/u);
        expect(guard).toMatch(/\[ -z "\$\{CLAUDE_CODE_OAUTH_TOKEN:-\}" \]/u);
    });

    test('does not export the token outside the guarded block', () => {
        const opLine = CODE_LINES.indexOf(opCalls[0] ?? '');
        const exportLines = CODE_LINES.map((line, index) => ({ line, index })).filter(({ line }) => line.includes('export CLAUDE_CODE_OAUTH_TOKEN'));

        expect(exportLines.length).toBeGreaterThan(0);
        for(const { index } of exportLines) {
            expect(index).toBeGreaterThan(opLine);
            expect(CODE_LINES.slice(opLine, index).some(line => line.trim() === 'fi')).toBe(false);
        }
    });

    test('keeps the CI path ahead of everything else and the locked run after it', () => {
        const text = CODE_LINES.join('\n');

        expect(text.indexOf('exec stryker run "$@"')).toBeLessThan(text.indexOf(opCalls[0] ?? ''));
        expect(text).toContain('lockf $WAIT "$LOCKFILE" sh -c "$INNER" sh "$@"');
    });
});
