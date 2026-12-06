import { SECRET_ENV_VAR_NAMES, type EnvSource } from './loader';

/** Variable-name prefixes of the credential tooling (1Password, AWS): never passed to a child process. */
const CREDENTIAL_PREFIXES = ['OP_', 'AWS_'] as const;

/** The variable that carries the SDK's gateway token: not for children that are not the SDK. */
const GATEWAY_HEADER_VARIABLE = 'ANTHROPIC_CUSTOM_HEADERS';

const sessionSecrets = new Set<string>(SECRET_ENV_VAR_NAMES);
sessionSecrets.delete('CLAUDE_CODE_OAUTH_TOKEN'); // The SDK authenticates with this on both routes.

const childSecrets = new Set<string>([...SECRET_ENV_VAR_NAMES, GATEWAY_HEADER_VARIABLE]);

const textVariables = ['PATH', 'HOME', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL', GATEWAY_HEADER_VARIABLE, '_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL'];

/** Everything in `source` except the names in `secrets` and the names with a credential-tooling prefix. */
function withoutSecrets(source: EnvSource, secrets: ReadonlySet<string>): Record<string, string | undefined> {
    return Object.fromEntries(Object.entries(source).filter(([name]) => !secrets.has(name) && !CREDENTIAL_PREFIXES.some(prefix => name.startsWith(prefix))));
}

/**
 * Build a replacement environment for the SDK CLI after configureAgentGateway has selected the
 * route. The SDK reads the gateway token from ANTHROPIC_CUSTOM_HEADERS, not UTRAQUE_LOCAL_TOKEN.
 * One-turn text queries need no shell environment. Sessions run shell tools, so preserve ordinary
 * variables: an unrelated credential in the owner's shell can still reach a session subprocess.
 */
export function buildSdkEnvironment(kind: 'session' | 'text', source: EnvSource = process.env): Record<string, string | undefined> {
    if(kind === 'session') {
        return withoutSecrets(source, sessionSecrets);
    }
    const owned = textVariables.filter(name => Object.hasOwn(source, name));
    // Stryker disable next-line LlmMethod,LlmTernary: name is already a string from textVariables, so String(name) is name, and owned holds only names the source owns, so a hasOwn ternary inside the map can only take its true branch
    return Object.fromEntries(owned.map(name => [name, source[name]]));
}

/**
 * The environment for a child process that is not the SDK (ffmpeg, yt-dlp, the Tailscale CLI, ...):
 * everything in `source` except every name in `SECRET_ENV_VAR_NAMES` (the OAuth token included),
 * `ANTHROPIC_CUSTOM_HEADERS` (it can carry the gateway token) and every name starting with `OP_`
 * or `AWS_`. The application process holds the integration secrets, and a child inherits
 * whatever it is given, so every place that starts one passes this as its `env`.
 */
export function buildChildEnvironment(source: EnvSource = process.env): Record<string, string | undefined> {
    return withoutSecrets(source, childSecrets);
}
