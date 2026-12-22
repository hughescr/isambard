import { expect, test } from 'bun:test';
import path from 'node:path';
import { baseOptions, runSpikeTasks } from '../../../scripts/spike-long-lived-session';

const ROOT = path.resolve(import.meta.dir, '../../..');
const SPIKE = path.join(ROOT, 'scripts/spike-long-lived-session.ts');

async function runSpike(args: string[]): Promise<{ status: number, output: string }> {
    const child = Bun.spawn({
        cmd:    [process.execPath, SPIKE, 'none', ...args],
        cwd:    ROOT,
        stdout: 'pipe',
        stderr: 'pipe',
    });
    const [status, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
    ]);
    return {
        status,
        output: stdout + stderr,
    };
}

test('the spike starts the SDK with a filtered direct-route environment', () => {
    const options = baseOptions({ resume: 'recorded-session' }, {
        PATH:                                     '/fake/bin',
        HOME:                                     '/fake/home',
        CLAUDE_CODE_OAUTH_TOKEN:                  'sdk-auth-marker',
        DISCORD_BOT_TOKEN:                        'integration-secret-marker',
        OP_SERVICE_ACCOUNT_TOKEN:                 'op-secret-marker',
        AWS_SESSION_TOKEN:                        'aws-secret-marker',
        UTRAQUE_LOCAL_TOKEN:                      'gateway-secret-marker',
        ANTHROPIC_BASE_URL:                       'https://gateway.invalid',
        ANTHROPIC_CUSTOM_HEADERS:                 'X-Utraque-Token: gateway-secret-marker',
        _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: '1',
        CLAUDE_CODE_DISABLE_CLAUDE_MDS:           '0',
        CLAUDE_CODE_DISABLE_AUTO_MEMORY:          '0',
    });

    expect(options.resume).toBe('recorded-session');
    expect(options.env).toStrictEqual({
        PATH:                                     '/fake/bin',
        HOME:                                     '/fake/home',
        CLAUDE_CODE_OAUTH_TOKEN:                  'sdk-auth-marker',
        ANTHROPIC_BASE_URL:                       undefined,
        ANTHROPIC_CUSTOM_HEADERS:                 undefined,
        _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: undefined,
        CLAUDE_CODE_DISABLE_CLAUDE_MDS:           '1',
        CLAUDE_CODE_DISABLE_AUTO_MEMORY:          '1',
    });
});

test('the spike exits successfully when no SDK questions are selected', async () => {
    const result = await runSpike([]);
    expect(result.status).toBe(0);
    expect(result.output).toContain('spike done');
    expect(result.output).not.toContain('spike FAILED');
});

test('a caught question failure returns an unsuccessful status after saving partial recordings', async () => {
    const failure = new Error('synthetic question failure');
    const reported: unknown[] = [];
    let saved = false;
    const unusedQuestion = async (): Promise<void> => undefined;
    const status = await runSpikeTasks(new Set(['q1']), {
        q1q2:          async () => { throw failure; },
        q3:            unusedQuestion,
        q4q5:          unusedQuestion,
        q6:            unusedQuestion,
        writeFixtures: () => { saved = true; },
    }, (error) => { reported.push(error); });

    expect(status).toBe(1);
    expect(saved).toBe(true);
    expect(reported).toEqual([failure]);
});

test('the spike exits unsuccessfully when recording fails without running the SDK', async () => {
    const result = await runSpike(['--record=/dev/null']);
    expect(result.status).toBe(1);
    expect(result.output).toContain('spike FAILED');
});
