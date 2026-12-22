import { withTestFilesExcludedFromTypeCheck } from '@hughescr/stryker-bun-runner';
import { withLlmMutators } from '@hughescr/stryker-llm-mutator';
import { discoverLimitOverrides } from './tools/discover-limits.ts';

const isCI = Boolean(process.env.GITHUB_SHA);

const withMutators = isCI ? async x => x : withLlmMutators;

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
const strykerConfig = await withTestFilesExcludedFromTypeCheck(await withMutators({
    checkers:          ['typescript'],
    typescriptChecker: { experimentalNativePreview: true },
    packageManager:    'npm', // Stryker doesn't support bun yet, but works via npx
    // Incremental everywhere. Locally: reports/stryker-incremental.json (gitignored, never
    // leaves this machine). NOTE a red LOCAL run still writes Survived verdicts into it, and
    // the upstream differ gap — a Survived mutant with ONLY static coverage is never
    // invalidated by an added test — can then hold local red after a genuine fix: delete the
    // file and re-run, or use the surgical jq scrub in ci.yml's runbook. In CI the same file
    // is restored from actions/cache and saved back ONLY from green trusted gate runs
    // (break=100) or from a slice refresh that deleted the Survived/NoCoverage entries it
    // found, so saved baselines contain no Survived verdicts and a nuked cache degrades to
    // an honest red. Requires @hughescr/stryker-bun-runner >= 1.3.1: earlier versions
    // promoted multi-test-covered mutants to static coverage, blinding the differ to added
    // tests. Keys, save gating and the ops runbook: .github/workflows/ci.yml; the nightly
    // slice refresh and seed: .github/workflows/mutation-baseline.yml.
    incremental:       true,
    reporters:         isCI ? ['clear-text', 'progress', 'dashboard'] : ['llm-mutator', 'progress', 'json', 'html'],
    testRunner:        'bun',
    // bun.timeout bounds only the dry run (the whole suite, once). Mutant runs use Stryker's
    // per-mutant timeout: timeoutFactor × dry-run time of the tests run + timeoutMS + overhead.
    // A static mutant runs the whole suite, about 3x slower under local concurrency 18 than in
    // the dry run. Mutant runs stop at the first failing test, so the static mutants that run
    // longest are the ones no test kills; a limit close to the whole-suite time records those
    // survivors as Timeout, which counts as detected (#207). Hence a factor well above the
    // slowdown; the cost is that each genuinely hanging static mutant waits that much longer.
    bun:               { inspectorTimeout: isCI ? 30_000 : 5000, timeout: 180_000 },
    timeoutFactor:     isCI ? 3 : 8, // per-mutant factor, well above the ~3x static slowdown (see above)
    plugins:           isCI ? ['@hughescr/stryker-bun-runner', '@stryker-mutator/typescript-checker'] : ['@hughescr/stryker-bun-runner', '@stryker-mutator/typescript-checker', '@hughescr/stryker-llm-mutator'],
    coverageAnalysis:  'perTest',
    // Bun runner's dry run remains full; mutant runs stop after the first failing test.
    // An exhaustive mutant-to-killer-test map is optional.
    disableBail:       false,
    mutate:            ['src/**/*.ts', '!src/index.ts', 'tools/**/*.ts'], // Do not mutate the entry point; tools/ included so disable comments take effect
    ignorePatterns:    ['**', '!src/**/*.ts', '!tests/**/*.ts', '!tests/**/*.json', '!tools/**/*.ts', '!bunfig.toml', '!tsconfig.json', '!*.ts', '!*.mjs', '!.ast-grep/**', '!sgconfig.yml', '!package.json', '!scripts/**/*.ts', '!isambard.op.env', '!isambard.local.env.example', '!scripts/start.sh', '!scripts/deploy-running.sh', '!tools/run-stryker.sh'], // Only include source and test files in the mutation testing process, plus .ast-grep/ (ast-grep-rules.test.ts reads rule YAML from RULE_PATH inside the sandbox — without this the dry run fails with ENOENT before any mutant can run), package.json (tests/unit/helpers/sdk-frames.test.ts imports it directly) and scripts/**/*.ts (tests/unit/scripts/spike-argv.test.ts imports scripts/spike-argv) — without these two the sandbox throws "Cannot find module" for any mutant run that loads those tests, which Stryker reports as RuntimeError (excluded from the mutation score) rather than Killed/Survived, silently hiding real survivors. LOAD-BEARING breadth: these patterns must stay BROADER than any --mutate scope (incl. the CI refresh slices in .github/workflows/mutation-baseline.yml) — the incremental differ preserves out-of-scope baseline entries only for files it can still read; narrow this and out-of-scope files look deleted, silently discarding their cached verdicts (degrades to re-execution, not unsoundness). sgconfig.yml is included because ast-grep-rules.test.ts parses it. isambard.op.env, isambard.local.env.example and scripts/start.sh are included because tests/unit/config/sdk-environment.test.ts reads them from the repository root to check that the committed files hold only references and empty assignments, and that the start script strips the service account token before the application starts. scripts/deploy-running.sh is included because tests/unit/scripts/deploy-running-script.test.ts reads it. tools/run-stryker.sh is included because tests/unit/tools/run-stryker-script.test.ts reads it to check that only a discovery run reads the Claude token from 1Password.
    thresholds:        { high: 100, low: 100, 'break': 100 },
    concurrency:       isCI ? 2 : 18,
    tempDirName:       '.stryker-tmp',
    warnings:          { slow: false },
    llmMutator:        {
        heuristics: { enabled: true },
        // Costs money, needs credentials; frozen (cache-only) at the gate, unfrozen by `bun run mutate:discover` (see docs/mutation-testing.md).
        // A discovery run's limits come from the plugin's defaults unless MUTATE_DISCOVER_MAX_CALLS, MUTATE_DISCOVER_MAX_USD or
        // MUTATE_DISCOVER_SPANS_PER_FILE is set (tools/discover-limits.ts: an invalid value fails here, at config load). The frozen gate never reads them.
        dynamicLLM: { enabled: !isCI, frozen: !process.env.MUTATE_DISCOVER, parallelBatches: 12, ...process.env.MUTATE_DISCOVER ? discoverLimitOverrides(process.env) : {} },
        provider:   'anthropic-agent-sdk',
        cacheDir:   '.stryker-llm-cache',
    },
}));

export default strykerConfig;
