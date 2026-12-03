import { SECRET_ENV_VAR_NAMES, type EnvSource } from './loader';

const sessionSecrets = new Set<string>(SECRET_ENV_VAR_NAMES);
sessionSecrets.delete('CLAUDE_CODE_OAUTH_TOKEN'); // The SDK authenticates with this on both routes.

const textVariables = ['PATH', 'HOME', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', '_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL'];

/**
 * Build a replacement environment for the SDK CLI after configureAgentGateway has selected the
 * route. The SDK reads the gateway token from ANTHROPIC_CUSTOM_HEADERS, not UTRAQUE_LOCAL_TOKEN.
 * One-turn text queries need no shell environment. Sessions run shell tools, so preserve ordinary
 * variables: an unrelated credential in the owner's shell can still reach a session subprocess.
 */
export function buildSdkEnvironment(kind: 'session' | 'text', source: EnvSource = process.env): Record<string, string | undefined> {
    const names = kind === 'session'
        ? Object.keys(source).filter(name => !sessionSecrets.has(name) && !name.startsWith('OP_') && !name.startsWith('AWS_') && !name.startsWith('SST_'))
        : textVariables.filter(name => Object.hasOwn(source, name));
    return Object.fromEntries(names.map(name => [name, source[name]]));
}
