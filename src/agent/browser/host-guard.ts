/**
 * Browser URL Host Guard
 *
 * Validates the URL given against a security policy before navigation, not
 * redirects or name resolution. Rejects dangerous schemes and literal
 * loopback/private IPs and cloud metadata endpoints, and enforces optional allowlists.
 *
 * Returns a discriminated union — callers use type narrowing. Does NOT throw.
 * The MCP tool layer converts { ok: false } results to mcpErrorResult().
 */
import { BlockList, isIP } from 'node:net';
import type { BrowserHostPolicy } from './types';

// ============================================================================
// Result types
// ============================================================================

interface ValidateUrlOk    { ok: true, url: URL }
interface ValidateUrlError { ok: false, reason: string }
type ValidateUrlResult = ValidateUrlOk | ValidateUrlError;

// ============================================================================
// Helpers — IP range checks
// ============================================================================

const BLOCKED_IPS = new BlockList();
BLOCKED_IPS.addAddress('::1', 'ipv6');
BLOCKED_IPS.addSubnet('fe80::', 10, 'ipv6'); // Link-local
BLOCKED_IPS.addSubnet('fc00::', 7, 'ipv6'); // Unique local
BLOCKED_IPS.addSubnet('64:ff9b:1::', 48, 'ipv6'); // Local-use NAT64

for(const [address, bits] of [
    ['0.0.0.0', 32],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16], // Link-local, including the metadata endpoint
    ['10.0.0.0', 8],
    ['172.16.0.0', 12],
    ['192.168.0.0', 16],
] as const) {
    // BlockList also applies IPv4 rules to mapped IPv6. Project them explicitly into
    // the other /96 prefixes: IPv4-compatible (includes ::), SIIT and well-known NAT64.
    BLOCKED_IPS.addSubnet(address, bits, 'ipv4');
    for(const prefix of ['::', '::ffff:0:', '64:ff9b::']) {
        BLOCKED_IPS.addSubnet(prefix + address, 96 + bits, 'ipv6');
    }
}

// ============================================================================
// Allowlist matching
// ============================================================================

/**
 * Returns true if `hostname` matches the given allowlist pattern.
 * - Exact patterns: must equal hostname.
 * - Wildcard patterns `*.example.com`: matches any subdomain of example.com
 *   but NOT bare example.com and NOT suffix attacks like example.com.attacker.net.
 */
function matchesPattern(hostname: string, pattern: string): boolean {
    if(pattern.startsWith('*.')) {
        // Stryker disable next-line ArithmeticOperator: for a length-N string, slice(-N + 1) and slice(1) are identical
        const suffix = pattern.slice(1); // '.example.com'
        // hostname must end with this suffix AND have at least one char before it.
        // Guards against bare domain match and suffix-hijack attacks:
        //   hostname = 'foo.example.com'         → ends with '.example.com' ✓
        //   hostname = 'example.com'              → does NOT end with '.example.com' ✗
        //   hostname = 'evil.example.com.net'     → ends with '.net', not '.example.com' ✗
        return hostname.endsWith(suffix) && hostname.length > suffix.length;
    }
    return hostname === pattern;
}

// ============================================================================
// Inner helpers called from validateUrl to keep cyclomatic complexity low
// ============================================================================

function checkHostname(hostname: string): ValidateUrlError | null {
    // Stryker disable next-line llm: hostname is already lowercased by the URL parser (see validateUrl's normalization comment), so toLowerCase() before this equality check cannot change the result for any reachable input
    const isExactLocalhostMatch = hostname === 'localhost';
    if(isExactLocalhostMatch || hostname.endsWith('.localhost')) {
        return { ok: false, reason: `host '${hostname}' is loopback` };
    }
    if(hostname === 'host.docker.internal') {
        return { ok: false, reason: `host 'host.docker.internal' is a container-internal alias` };
    }
    return null;
}

function checkIpRanges(hostname: string): ValidateUrlError | null {
    const family = isIP(hostname);
    if(family !== 0 && BLOCKED_IPS.check(hostname, family === 4 ? 'ipv4' : 'ipv6')) {
        return { ok: false, reason: `IP address ${hostname} is in a blocked range (loopback/private/link-local)` };
    }
    return null;
}

// ============================================================================
// Resolver answers
// ============================================================================

/** A resolver answer after canonicalisation: `address` is the string to pin the connection to. */
export type ResolvedAddressResult = { ok: true, address: string, family: 4 | 6 } | { ok: false, reason: string };

const MALFORMED_ADDRESS = 'resolver returned a malformed address';

/**
 * Checks one DNS answer against the same range logic as {@link validateUrl}.
 *
 * The range checks assume the URL parser's normalised form (`::ffff:7f00:1`), but a resolver can
 * return `::ffff:127.0.0.1` or `0:0:0:0:0:0:0:1` verbatim. So the answer is canonicalised first,
 * exactly as `validateUrl` sees an IP literal: IPv4 only in strict dotted-decimal form, IPv6
 * through the URL parser. Zone ids, hostnames and anything else are rejected as malformed. The
 * returned `address` is the canonical string that was checked, so callers pin what they validated.
 */
export function checkResolvedAddress(raw: string): ResolvedAddressResult {
    let canonical = raw;
    const kind = isIP(raw) as 0 | 4 | 6;
    if(kind === 6 && !raw.includes('%')) {
        // isIP()===6 guarantees the bracketed literal parses; hostname keeps the brackets in Bun.
        canonical = new URL(`http://[${raw}]/`).hostname.slice(1, -1);
    } else if(kind !== 4) {
        return { ok: false, reason: MALFORMED_ADDRESS };
    }
    const blocked = checkIpRanges(canonical);
    if(blocked !== null) {
        return blocked;
    }
    return { ok: true, address: canonical, family: kind };
}

// ============================================================================
// Main export
// ============================================================================

/**
 * Validate a URL string against the browser security policy.
 *
 * Returns { ok: true, url } on success, or { ok: false, reason } on failure.
 * Never throws.
 *
 * @param rawUrl - The URL string to validate.
 * @param policy - Optional host policy (allowlist patterns).
 */

export function validateUrl(rawUrl: string, policy: BrowserHostPolicy): ValidateUrlResult {
    // ---- Parse ----
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch{
        return { ok: false, reason: `invalid URL: ${rawUrl}` };
    }

    // ---- Scheme ----
    const scheme = parsed.protocol; // includes trailing ':'
    if(scheme !== 'http:' && scheme !== 'https:') {
        return { ok: false, reason: `scheme '${scheme.slice(0, -1)}' is not allowed; only http/https` };
    }

    // ---- Hostname normalisation ----
    // URL.hostname in Bun keeps brackets for IPv6 literals (e.g. "[::1]").
    // Strip them so isIP() and our range checks work correctly.
    const rawHostname = parsed.hostname; // already lower-cased by URL parser
    // Stryker disable LogicalOperator,StringLiteral: URL parser enforces matching bracket pairs; && vs || and '['/']' literal mutations are equivalent because malformed brackets are rejected at parse time
    // Stryker disable next-line StringMethodArgSwap: URL parsing admits brackets only as the canonical IPv6 pair, so startsWith/includes and endsWith/includes agree
    const unbracketed = rawHostname.startsWith('[') && rawHostname.endsWith(']')
        ? rawHostname.slice(1, -1)
        : rawHostname;
    // Stryker restore LogicalOperator,StringLiteral

    // Normalise trailing dots: DNS allows trailing dots (e.g. 'localhost.') but some URL
    // parsers preserve them. Strip all trailing dots to prevent bypass attacks where a
    // blocklisted hostname like 'localhost' is sent as 'localhost.' and passes the check.
    let hostname = unbracketed;
    while(hostname.endsWith('.')) {
        hostname = hostname.slice(0, -1);
    }
    if(hostname.length === 0) {
        return { ok: false, reason: `invalid URL: ${rawUrl}` };
    }

    // ---- Blocked hostnames ----
    const hostnameError = checkHostname(hostname);
    if(hostnameError !== null) {
        return hostnameError;
    }

    // ---- IP range checks ----
    const ipError = checkIpRanges(hostname);
    if(ipError !== null) {
        return ipError;
    }

    // ---- Allowlist ----
    const { allowlist } = policy;
    if(allowlist && allowlist.length > 0) {
        const allowed = allowlist.some(pattern => matchesPattern(hostname, pattern));
        if(!allowed) {
            return { ok: false, reason: `host '${hostname}' is not in the allowlist` };
        }
    }

    return { ok: true, url: parsed };
}
