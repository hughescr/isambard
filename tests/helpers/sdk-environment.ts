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
