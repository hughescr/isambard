/**
 * Optional environment overrides for the LLM mutator's discovery limits.
 *
 * `stryker.conf.mjs` spreads the result into `llmMutator.dynamicLLM` for a discovery run
 * (`bun run mutate:discover`); the frozen gate (`bun mutate`) makes no model calls and never reads them.
 * A variable that is unset or empty leaves its key out, so `@hughescr/stryker-llm-mutator`'s own default
 * applies (no number is repeated here). Anything else must be a positive number, or loading the config
 * fails with a message naming the variable: a typo never silently falls back to the default.
 *
 * This file is imported by `stryker.conf.mjs`, which Node loads directly: keep it free of imports and of
 * syntax that type stripping cannot erase (enums, parameter properties, namespaces).
 */

/** The environment variables read, as an object so a test can pass any environment. */
type Environment = Readonly<Record<string, string | undefined>>;

/** The `dynamicLLM` keys a discovery run may override; only the keys whose variable is set are present. */
interface DiscoverLimitOverrides {
    budget:    { maxLlmCallsPerRun?: number, maxCostUsd?: number }
    targeting: { topSpansPerFile?: number }
}

/**
 * Parses one positive number from the environment.
 * @param env - The environment to read
 * @param name - The variable name, used in the error message
 * @param pattern - The accepted spelling: plain decimal digits, so signs, exponents, hex and padding are refused
 * @param kind - What the value must be, used in the error message
 * @param accept - Whether the parsed number is usable (positive, and for a count a safe integer)
 * @returns The number, or undefined when the variable is unset or empty
 * @throws {Error} When the variable is set to anything that is not an accepted positive number
 */
function parseLimit(env: Environment, name: string, pattern: RegExp, kind: string, accept: (value: number) => boolean): number | undefined {
    const raw = env[name];
    if(raw === undefined || raw === '') {
        return undefined;
    }
    const value = Number(raw);
    if(!pattern.test(raw) || !accept(value)) {
        throw new Error(`${name} must be a positive ${kind}, got "${raw}"`);
    }
    return value;
}

/**
 * Reads the discovery limit overrides from the environment.
 * @param env - The environment to read (`process.env` at config load)
 * @returns The `dynamicLLM` overrides: `budget` and `targeting`, each holding only the keys that were set
 * @throws {Error} When a variable is set to something other than a positive number (an integer for the two counts)
 */
export function discoverLimitOverrides(env: Environment): DiscoverLimitOverrides {
    // Stryker disable next-line LlmString,LlmMethod,LlmComparison: parseLimit calls the accept callback only after pattern.test(raw) matched a non-empty raw, so value is a number spelled with digits only: `\d*` matches the same non-empty strings as `\d+`, and `Math.abs(value) > 0` and `value !== 0` equal `value > 0` because value is never negative and never NaN. Other LlmString, LlmMethod and LlmComparison mutants of this line are observable and are pinned by discover-limits.test.ts "MUTATE_DISCOVER_MAX_CALLS rejects zero, signs, fractions, exponents, hex, padding, text and unsafe integers, naming the variable and the value" and "maps each variable to its plugin setting".
    const count = (name: string): number | undefined => parseLimit(env, name, /^\d+$/u, 'integer', value => Number.isSafeInteger(value) && value > 0);
    const maxCalls = count('MUTATE_DISCOVER_MAX_CALLS');
    // Stryker disable next-line LlmMethod,LlmComparison: value is Number(raw) after pattern.test(raw) accepted a digits-with-optional-fraction spelling, so it is never negative and never NaN; the global isFinite on a number equals Number.isFinite, and `value !== 0` equals `value > 0`. Other LlmMethod and LlmComparison mutants of this line are observable and are pinned by discover-limits.test.ts "rejects an amount too large to be a finite number", "maps each variable to its plugin setting" and "MUTATE_DISCOVER_MAX_USD rejects zero, signs, exponents, hex, padding, a bare dot and text, naming the variable and the value".
    const maxUsd = parseLimit(env, 'MUTATE_DISCOVER_MAX_USD', /^\d+(?:\.\d+)?$/u, 'number', value => Number.isFinite(value) && value > 0);
    const spans = count('MUTATE_DISCOVER_SPANS_PER_FILE');
    return {
        budget:    { ...maxCalls === undefined ? {} : { maxLlmCallsPerRun: maxCalls }, ...maxUsd === undefined ? {} : { maxCostUsd: maxUsd } },
        targeting: spans === undefined ? {} : { topSpansPerFile: spans },
    };
}
