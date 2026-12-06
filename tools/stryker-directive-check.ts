/**
 * Stryker directive placement checker.
 *
 * @stryker-mutator/instrumenter's DirectiveBookkeeper (see
 * node_modules/@stryker-mutator/instrumenter/dist/src/transformers/directive-bookkeeper.js)
 * reads `// Stryker disable|restore [next-line] <Mutators>[: reason]` comments ONLY from
 * Babel's `leadingComments` on each AST node it visits. A comment that Babel does not attach
 * as a *leading* comment of some node — one written above a line that starts with an
 * operator, `?`, `:`, or a chained `.method(`, or above a closing brace — is invisible to
 * Stryker even though it reads like a directive to a human. This tool re-parses source with
 * the same parser/plugin set Stryker's instrumenter uses and reports directives that will
 * silently be ignored, so `bun run lint` catches the mistake instead of a mutation report
 * quietly under-testing a line a developer believed was protected.
 *
 * Persistent (region) directives are also paired up: names are tracked one by one, `all` is a wildcard, and a bare `llm`
 * covers all 16 model-proposed categories. A persistent restore that matches no disabled name is reported. `next-line`
 * directives are checked for placement and names only. A misplaced directive never changes the tracked state.
 *
 * Problem kinds:
 *   - misplaced:       the comment is not attached as any node's leading comment
 *   - wrong-line:      a `next-line` directive is attached to a node that does not start on
 *                       the line immediately after the comment (e.g. a blank line between them)
 *   - unknown-mutator:  a mutator name in the directive is not a known Stryker mutator
 *   - orphan-restore:   a `restore` directive names nothing that is currently disabled, so Stryker
 *                       treats it as a no-op. Disabled names are tracked one by one, as Stryker does:
 *                       `all` on either side covers every name, and a bare `llm` also names every
 *                       `Llm<Category>` (the @hughescr/stryker-llm-mutator plugin expands it)
 *   - error:            the file could not be read or parsed
 */
import { readFileSync } from 'node:fs';
import { parse } from '@babel/parser';

// Stryker disable next-line Regex: the uncaptured reason suffix is optional in a deliberately prefix-matching regex, so shortening it cannot change the consumed groups.
const DIRECTIVE_RE = /^\s?Stryker (disable|restore)(?: (next-line))? ([a-zA-Z, ]+)(?::.+)?/;
const WILDCARD_ALL = 'all';
const WILDCARD_LLM = 'llm';
// Per-kind names the @hughescr/stryker-llm-mutator plugin gives its mutants (LLM_CATEGORIES in dist/pipeline/classify.d.ts), lower case.
// The plugin reads a bare `llm` in any directive name list as also naming all of these, so one constant feeds both the known-name set and that expansion.
const LLM_CATEGORIES = [
    'llmcomparison', 'llmarithmetic', 'llmlogical', 'llmnullish',
    'llmnegate', 'llmawait', 'llmternary', 'llmmethod',
    'llmargument', 'llmproperty', 'llmidentifier', 'llmnumber',
    'llmstring', 'llmconstant', 'llmstatement', 'llmother',
];
const STOCK_MUTATORS = [
    'arithmeticoperator', 'arraydeclaration', 'arraymethodswap', 'arrowfunction',
    'assignmentoperator', 'awaitdrop', 'blockstatement', 'booleanliteral',
    'callargumenttweak', 'callexpression', 'conditionalexpression', 'equalityoperator',
    'logicaloperator', 'methodexpression', 'numberliteralvalue', 'objectliteral',
    'optionalchaining', 'promisecombinatorswap', 'regex', 'spreadoperanddrop',
    'stringliteral', 'stringmethodargswap', 'unaryoperator', 'updateoperator',
];
// The names that produce mutants. A directive can disable or restore only these (plus the `all` and `llm` wildcards), so they alone take part in the region bookkeeping.
const MUTANT_NAMES = new Set([...STOCK_MUTATORS, ...LLM_CATEGORIES]);
// Every name a directive may legally list: the mutant names plus `llm`, a registered mutator that produces no mutants of its own.
const KNOWN_MUTATORS = new Set([...MUTANT_NAMES, WILDCARD_LLM]);
// Stryker disable next-line StringLiteral: under the @babel/parser 8.x this file imports, these metadata keys lead only to primitives, inert comment records, or non-enumerable location metadata.
const SKIP_KEYS = new Set(['loc', 'start', 'end', 'range', 'leadingComments', 'trailingComments', 'innerComments', 'extra', 'tokens']);

/** One Stryker-directive placement problem found in a source file. */
export interface Problem {
    file:    string
    line:    number
    col:     number
    kind:    'misplaced' | 'wrong-line' | 'unknown-mutator' | 'orphan-restore' | 'error'
    message: string
}

interface BabelLoc { start: { line: number, column: number }, end: { line: number, column: number } }
interface BabelComment { type: string, value: string, start: number, end: number, loc: BabelLoc }
interface BabelNode { type?: string, loc?: BabelLoc, leadingComments?: BabelComment[], [key: string]: unknown }
interface BabelFile { program: BabelNode, comments?: BabelComment[] }
/**
 * Which mutator names the persistent (non-next-line) directives seen so far leave disabled, tracked the way Stryker's
 * DirectiveBookkeeper resolves them: the most recent `disable`/`restore` naming a mutator (or `all`) decides that mutator.
 * `all` is the status of every name not listed in `exceptions`; `exceptions` holds the names whose status is the opposite
 * (enabled names while `all` is true, disabled names while it is false).
 */
interface DisabledState { all: boolean, exceptions: Set<string> }

// Recursively walk every AST node, invoking `visit` on each. A simple object-key walk over
// anything carrying a `type` field is enough — no scope/parent bookkeeping needed, just "does
// this comment appear as *some* node's leadingComments".
function walk(node: unknown, visit: (n: BabelNode) => void): void {
    // Stryker disable next-line ConditionalExpression: the root is an AST object, object-property recursion is pre-filtered below, and Babel AST arrays contain only nodes/objects or null; no reachable call passes the truthy primitive needed to distinguish this disjunct from false.
    if(!node || typeof node !== 'object') {
        return;
    }
    // Stryker disable next-line BlockStatement: an emptied array branch falls through to Object.keys, which visits the same indexed elements in the same order.
    if(Array.isArray(node)) {
        for(const item of node) {
            walk(item, visit);
        }
        return;
    }
    const n = node as BabelNode;
    // Stryker disable next-line ConditionalExpression: reachable untyped Babel objects have neither leadingComments nor loc, so visiting them is inert.
    if(typeof n.type === 'string') {
        visit(n);
    }
    for(const key of Object.keys(n)) {
        // Stryker disable next-line ConditionalExpression, BlockStatement: traversing skipped Babel metadata finds no visitable AST nodes.
        if(SKIP_KEYS.has(key)) {
            continue;
        }
        const val = n[key];
        // Stryker disable next-line ConditionalExpression, LogicalOperator: walk repeats this null/non-object guard, making broader recursive calls inert.
        if(val && typeof val === 'object') {
            walk(val, visit);
        }
    }
}

/** For every node with leadingComments, map each comment's char offset to the line the node it leads starts on. */
function findLeadingCommentLines(program: BabelNode): Map<number, number> {
    const leadingLineByCommentStart = new Map<number, number>();
    walk(program, (node) => {
        if(!node.leadingComments || !node.loc) {
            return;
        }
        for(const c of node.leadingComments) {
            // Stryker disable next-line ConditionalExpression: Babel attaches a comment to at most one reachable leading-node line, so a later write cannot change this map.
            if(!leadingLineByCommentStart.has(c.start)) {
                leadingLineByCommentStart.set(c.start, node.loc.start.line);
            }
        }
    });
    return leadingLineByCommentStart;
}

/** Problems for mutator names in a directive that aren't `all` and aren't a known Stryker mutator. */
function checkMutatorNames(names: string[], file: string, line: number, col: number): Problem[] {
    const problems: Problem[] = [];
    for(const name of names) {
        const lower = name.toLowerCase();
        if(lower !== 'all' && !KNOWN_MUTATORS.has(lower)) {
            problems.push({ file, line, col, kind: 'unknown-mutator', message: `Unknown Stryker mutator name: ${name}` });
        }
    }
    return problems;
}

/**
 * The names a directive effectively lists, as Stryker's bookkeeping can act on them: `all`, and every name that produces mutants.
 * A bare `llm` stands for every `Llm<Category>`, as the @hughescr/stryker-llm-mutator plugin reads it; `llm` itself produces no
 * mutants, so it never appears in the result, and a restore that could only ever re-enable `llm` is a no-op, and so an orphan.
 * An unknown name matches no mutant and is dropped too (it is reported separately), so it can never count as disabled.
 */
function effectiveNames(lowerNames: string[]): Set<string> {
    const names = new Set<string>();
    for(const name of lowerNames) {
        if(name === WILDCARD_LLM) {
            for(const category of LLM_CATEGORIES) {
                names.add(category);
            }
        } else if(name === WILDCARD_ALL || MUTANT_NAMES.has(name)) {
            names.add(name);
        }
    }
    return names;
}

function isNameDisabled(state: DisabledState, name: string): boolean {
    return state.all !== state.exceptions.has(name);
}

/**
 * Whether a restore listing `names` would change anything: other names while one of them is disabled, `all` while any mutant name is.
 * `exceptions` only ever holds mutant names, so with `all` set a mutant name is still disabled unless every one of them is excepted,
 * and with `all` unset one is disabled as soon as `exceptions` is not empty.
 */
function restoresSomething(state: DisabledState, names: Set<string>): boolean {
    if(names.has(WILDCARD_ALL)) {
        return state.all ? state.exceptions.size < MUTANT_NAMES.size : state.exceptions.size > 0;
    }
    return [...names].some(name => isNameDisabled(state, name));
}

/** Apply one persistent directive to `state`: `all` in the list sets every name at once (Stryker's rule matches on `all` before any other name), otherwise each listed name is set on its own. */
function setNamesDisabled(state: DisabledState, names: Set<string>, disabled: boolean): void {
    if(names.has(WILDCARD_ALL)) {
        state.all = disabled;
        state.exceptions.clear();
        return;
    }
    for(const name of names) {
        if(state.all === disabled) {
            state.exceptions.delete(name);
        } else {
            state.exceptions.add(name);
        }
    }
}

/**
 * Non-next-line region bookkeeping. A `disable` is never a problem. A `restore` is an orphan, a no-op for Stryker, when none of the
 * names it lists is currently disabled (`all` counts as listing every name). A restore naming several mutators of which at least
 * one is disabled is not an orphan: Stryker applies each name on its own, and the others it lists are harmlessly already enabled.
 * Returns false for an orphan restore.
 */
function updateOpenRegions(directiveType: string, lowerNames: string[], state: DisabledState): boolean {
    const names = effectiveNames(lowerNames);
    if(directiveType === 'disable') {
        setNamesDisabled(state, names, true);
        return true;
    }
    const restores = restoresSomething(state, names);
    setNamesDisabled(state, names, false);
    return restores;
}

/** Analyse one already-matched directive comment, updating `state` bookkeeping in place (a misplaced directive leaves `state` untouched). */
function processDirectiveComment(comment: BabelComment, leadingLineByCommentStart: Map<number, number>, state: DisabledState, file: string): Problem[] {
    const m = DIRECTIVE_RE.exec(comment.value);
    if(!m) {
        return [];
    }
    const [, directiveType, scope, mutatorsRaw] = m;
    const line = comment.loc.start.line;
    const col = comment.loc.start.column + 1;
    const trimmed = comment.value.trim();
    const isLeading = leadingLineByCommentStart.has(comment.start);
    const problems: Problem[] = [];

    if(!isLeading) {
        // Stryker disable next-line ArrayMethodSwap: this is the first possible insertion into the local problems array, so push and unshift are identical.
        problems.push({ file, line, col, kind: 'misplaced', message: `Stryker directive is not attached to any statement as a leading comment, so Stryker will silently ignore it: ${trimmed}` });
    }

    if(scope === 'next-line' && isLeading) {
        const annotatedLine = leadingLineByCommentStart.get(comment.start)!;
        if(annotatedLine !== comment.loc.end.line + 1) {
            // Stryker disable next-line ArrayMethodSwap: the leading-only branch excludes the earlier misplaced insertion, so the local problems array is still empty.
            problems.push({ file, line, col, kind: 'wrong-line', message: `Stryker next-line directive covers line ${annotatedLine}, not the line immediately below it: ${trimmed}` });
        }
    }

    const names = mutatorsRaw.split(',').map(s => s.trim());
    problems.push(...checkMutatorNames(names, file, line, col));

    // Stryker never sees a misplaced directive, so it is judged against the state but cannot change it.
    const regionState = isLeading ? state : { all: state.all, exceptions: new Set(state.exceptions) };
    if(scope !== 'next-line' && !updateOpenRegions(directiveType, names.map(n => n.toLowerCase()), regionState)) {
        problems.push({ file, line, col, kind: 'orphan-restore', message: `Stryker restore has no matching open disable: ${trimmed}` });
    }

    return problems;
}

/**
 * Parse and analyse one file's source text for Stryker directive placement problems.
 * Pure: takes source text directly and performs no I/O.
 */
export function checkSource(code: string, file: string): Problem[] {
    let ast: BabelFile;
    try {
        ast = parse(code, { sourceType: 'module', plugins: ['typescript', 'decorators-legacy'], attachComment: true, errorRecovery: true }) as unknown as BabelFile;
    } catch (err) {
        const loc = (err as { loc?: { line: number, column: number } }).loc;
        return [{ file, line: loc?.line ?? 1, col: (loc?.column ?? 0) + 1, kind: 'error', message: `parse failed: ${String(err)}` }];
    }

    const leadingLineByCommentStart = findLeadingCommentLines(ast.program);
    const state: DisabledState = { all: false, exceptions: new Set() };
    const problems: Problem[] = [];
    for(const comment of ast.comments ?? []) {
        problems.push(...processDirectiveComment(comment, leadingLineByCommentStart, state, file));
    }

    return problems;
}

/** Read and check each file in `files`; a file that cannot be read produces a single `error` problem. */
export function checkFiles(files: string[]): Problem[] {
    const problems: Problem[] = [];
    for(const file of files) {
        let code: string;
        try {
            // eslint-disable-next-line n/no-sync -- reads every candidate file up front; no async win for a CLI that must finish before reporting exit code
            code = readFileSync(file, 'utf8');
        } catch (err) {
            problems.push({ file, line: 1, col: 1, kind: 'error', message: `cannot read file: ${String(err)}` });
            continue;
        }
        problems.push(...checkSource(code, file));
    }
    return problems;
}

/** Render one problem in ESLint's `unix` formatter style, so it reads like the rest of `lint`. */
export function formatProblem(problem: Problem): string {
    return `${problem.file}:${problem.line}:${problem.col}: ${problem.message} [stryker-directive/${problem.kind}]`;
}

/** Every `.ts` file under `src/` and `tools/` — the same tree `bun mutate` mutates (stryker.conf.mjs). */
export async function scanRepoFiles(): Promise<string[]> {
    // Stryker disable next-line StringLiteral: Bun 1.4.2 treats scan('') and scan('.') identically; asserting this argument would pin an undocumented implementation detail.
    return Array.fromAsync(new Bun.Glob('{src,tools}/**/*.ts').scan('.'));
}

export interface CliDeps {
    scan?:       () => Promise<string[]>
    checkFiles?: (files: string[]) => Problem[]
    write?:      (text: string) => void
    exit?:       (code: number) => void
}

export async function runCli(argv: string[], deps: CliDeps = {}): Promise<void> {
    const scan = deps.scan ?? scanRepoFiles;
    const check = deps.checkFiles ?? checkFiles;
    const write = deps.write ?? ((text: string) => {
        process.stdout.write(text);
    });
    const exit = deps.exit ?? ((code: number) => {
        // eslint-disable-next-line n-js/no-process-exit, unicorn/no-process-exit -- the one place this process actually terminates; the CLI's own exit code is the whole point
        process.exit(code);
    });

    const files = argv.length > 0 ? argv : await scan();
    const problems = check(files);
    for(const p of problems) {
        write(`${formatProblem(p)}\n`);
    }
    if(problems.length > 0) {
        write(`${problems.length} problems in ${files.length} files\n`);
    }
    exit(problems.length > 0 ? 1 : 0);
}

// Stryker disable next-line ConditionalExpression, BlockStatement: import.meta.main is only true when this file runs as the CLI entry point; a test harness never satisfies it (and can't, short of a real subprocess launch), so this guard and its block are structurally unreachable from `bun test`.
if(import.meta.main) {
    // Stryker disable next-line AwaitDrop, MethodExpression, NumberLiteralValue: entrypoint call with nothing following it in this block; telling a top-level rejection from an unhandled rejection needs a main-entry subprocess, beyond the sub-1ms test budget. process.argv.slice(2) is likewise only exercised when this file runs as the CLI entry point.
    await runCli(process.argv.slice(2));
}
