import { expect, spyOn } from 'bun:test';
import { SECRET_ENV_VAR_NAMES } from '../../src/config';

/** Two snapshots after configureAgentGateway has set (or cleared) the SDK routing variables. */
export const sdkRoutes = [
    { route: 'direct', routing: { ANTHROPIC_CUSTOM_HEADERS: 'X-Trace: direct' } },
    {
        route:   'gateway',
        routing: {
            ANTHROPIC_CUSTOM_HEADERS:                 'X-Trace: gateway\nX-Utraque-Token: gateway-marker',
            ANTHROPIC_BASE_URL:                       'http://127.0.0.1:9876',
            _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: '1',
        },
    },
] as const;

export function sdkEnvMarkers() {
    return {
        ...Object.fromEntries(SECRET_ENV_VAR_NAMES.map(name => [name, `marker-${name}`])),
        CLAUDE_CODE_OAUTH_TOKEN: 'sdk-marker',
        UTRAQUE_LOCAL_TOKEN:     'gateway-marker',
        PATH:                    '/test/bin',
        HOME:                    '/test/home',
        OP_MARKER:               'op',
        AWS_MARKER:              'aws',
        SST_MARKER:              'sst',
        SHELL_MARKER:            'ordinary',
    };
}

/**
 * A source for a child process that is not the SDK: every secret, the gateway headers and a
 * variable of each credential-tool prefix, each with a marker value, next to ordinary variables.
 */
export function childEnvMarkers() {
    return { ...sdkEnvMarkers(), ANTHROPIC_CUSTOM_HEADERS: 'X-Utraque-Token: header-marker' };
}

/** What a child process must be given from `childEnvMarkers()`: only the ordinary variables. */
export const ORDINARY_CHILD_ENVIRONMENT = { PATH: '/test/bin', HOME: '/test/home', SHELL_MARKER: 'ordinary' };

function closedStream(): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
        start(controller) {
            controller.close();
        },
    });
}

/** The `env` of the child process that `run` starts, with `Bun.spawn` stubbed so nothing really runs. */
export async function spawnedEnvironment(run: ((cmd: string[]) => Promise<unknown>) | undefined): Promise<unknown> {
    if(!run) {
        return expect.unreachable('the code under test passed no command runner');
    }
    const spawnSpy = spyOn(Bun, 'spawn').mockImplementation((() => ({ stdout: closedStream(), stderr: closedStream(), exited: Promise.resolve(0), kill: () => undefined })) as unknown as typeof Bun.spawn);
    try {
        await run(['tool']);
        return (spawnSpy.mock.calls[0]?.[1] as { env?: unknown } | undefined)?.env;
    } finally {
        spawnSpy.mockRestore();
    }
}
