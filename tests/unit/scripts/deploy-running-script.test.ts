import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import packageJson from '../../../package.json';

/** The committed script, read once at import time from the repository root (never from the working directory). */
const SCRIPT_PATH = path.join(import.meta.dir, '..', '..', '..', 'scripts', 'deploy-running.sh');
const SCRIPT_TEXT = await Bun.file(SCRIPT_PATH).text();

/** Lines that carry code: neither blank nor a comment. */
const CODE_LINES = SCRIPT_TEXT.split('\n').filter(line => line.trim() !== '' && !line.trim().startsWith('#'));

/** Indexes of the code lines that contain `text` (and not as the start of a longer number: byte 3 is not byte 32). */
function linesWith(text: string): number[] {
    return CODE_LINES.keys().filter(index => CODE_LINES[index].split(text).slice(1).some(rest => !/^\d/u.test(rest))).toArray();
}

/** Index of the only code line that contains `text`, as {@link linesWith} finds it. */
function onlyLine(text: string): number {
    const matches = linesWith(text);
    expect(matches).toHaveLength(1);
    return matches[0];
}

describe('scripts/deploy-running.sh', () => {
    test('is what bun run deploy:running runs', () => {
        expect(packageJson.scripts['deploy:running']).toBe('scripts/deploy-running.sh');
    });

    test('has one Ctrl-C and one Space: a second Ctrl-C would close the held pane', () => {
        expect(linesWith('send_byte 3')).toHaveLength(1);
        expect(linesWith('send_byte 32')).toHaveLength(1);
        expect(linesWith('action write')).toHaveLength(1);
    });

    test('checks the merge before it stops Izzy, deploys only after Izzy has exited, and restarts last', () => {
        const order = [
            onlyLine('status --porcelain'),
            onlyLine('merge-base --is-ancestor'),
            onlyLine('send_byte 3'),
            onlyLine('merge --ff-only develop'),
            onlyLine('bun install'),
            onlyLine('node-llama-cpp source clear'),
            onlyLine('send_byte 32'),
        ];
        expect(order).toEqual(order.toSorted((a, b) => a - b));
    });

    test('refuses an app process with parent PID 1 before stopping the pane', () => {
        const guard = onlyLine('orphaned Isambard process PID $pid');

        expect(CODE_LINES[guard]).toContain('die "orphaned Isambard process PID $pid (parent PID 1); let it exit or stop it manually, then rerun the deploy; nothing was changed"');
        expect(CODE_LINES[guard - 1]).toBe('    if [[ "$(ps -o ppid= -p $pid)" =~ \'^[[:space:]]*1[[:space:]]*$\' ]]; then');
        expect(CODE_LINES[guard - 2]).toBe('for pid in $(pgrep -f -x -- $app_command || true); do');
        expect(guard).toBeLessThan(onlyLine('send_byte 3'));
    });

    test.each([
        ['bun --no-env-file src/index.ts', true],
        ['bun --no-env-file --hot src/index.ts', true],
        ['bun --no-env-file src/index_ts', false],
        ['bun --no-env-file --watch src/index.ts', false],
    ])('finds Izzy by the command of this start script and of the one before it: %s', (command, found) => {
        const [, pattern] = /^readonly app_command='(.+)'$/u.exec(CODE_LINES[onlyLine('readonly app_command=')])!;

        // `pgrep -f -x` matches the whole command against an extended regular expression.
        expect(new RegExp(`^(?:${pattern})$`, 'u').test(command)).toBe(found);
    });

    test('never kills a process or closes a pane or session', () => {
        expect(CODE_LINES.filter(line => /\b(?:kill|pkill|killall|close-pane|kill-session|delete-session)\b/u.test(line))).toEqual([]);
    });
});
