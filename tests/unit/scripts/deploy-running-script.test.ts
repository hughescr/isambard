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

    test('never kills a process or closes a pane or session', () => {
        expect(CODE_LINES.filter(line => /\b(?:kill|pkill|killall|close-pane|kill-session|delete-session)\b/u.test(line))).toEqual([]);
    });
});
