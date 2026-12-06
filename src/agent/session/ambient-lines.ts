/**
 * The per-turn ambient lines (docs/plans/session-peers-and-quota.md, block 4).
 *
 * Two facts every turn of either session should carry without asking for them:
 *
 * 1. **What the other session is doing** — `Perch: slot "reflection" until 15:00, working on
 *    drafting the note, 1 workflow running`, or `Conversation: idle since 14:02`. Composed from
 *    the OTHER role's ledger: its open turn, that turn's phase, that turn's synopsis (the
 *    LLM-generated `LedgerTurn.synopsis`), its running tasks, and — for a live perch slot turn — the slot fields
 *    the perch envelope's {@link import('./types').EnvelopeMeta} put on `Ledger.perch`.
 * 2. **Vendor capacity** — a vendor-keyed JSON block under `Quota:`. Fresh utraque reports
 *    carry explicit lookup, observation, window, reset and balance fields. In SDK-only Anthropic
 *    mode, Anthropic instead comes solely from ledger updates whose last source is an SDK
 *    rate-limit event; a missing event is rendered explicitly as unknown. Ledger windows are
 *    merged PER WINDOW across both sessions by each window's own `observedAt` stamp — see
 *    {@link freshestWindow} — and their per-window age is labelled unknown.
 *
 * Both functions here are PURE: no clock, no I/O, no state. `now` is passed in the same way every
 * envelope builder takes it, and the once-after-boot "shared with Craig's own sessions" note is a
 * caller-owned flag ({@link ComposeAmbientLinesParams.sharedQuotaNote}) rather than a module-level
 * latch — the composition root (`src/app/sessions.ts`) owns that flag per role, so each session
 * sees the note exactly once, on the first turn where a quota line actually renders.
 * `src/agent/time-header.ts`'s `formatTimeHeader` stays pure and ledger-unaware for the same
 * reason: {@link withAmbientLines} is what joins the two.
 *
 * @module agent/session/ambient-lines
 */
import { DateTime } from 'luxon';
import type { ActivityPhase } from './activity-phase';
import type { Ledger, LedgerQuota, LedgerTask, QuotaWindow, QuotaWindowObservation, QuotaWindows } from './ledger';
import type {
    AnthropicQuotaSource,
    VendorBalance,
    VendorHistory,
    VendorQuota,
    VendorReferencePrice,
    VendorReferencePrices,
    VendorScopeLabel,
    VendorSnapshot,
    VendorStatus,
    VendorTokenMix
} from './provider-snapshot';
import type { SessionRole } from './types';

/**
 * How a producer of the per-turn time header asks for one: the optional argument is the same
 * user timezone `formatTimeHeader` itself takes (omitted where the producer has no user, e.g.
 * the boot catch-up envelopes), so a provider is a drop-in for `formatTimeHeader`.
 */
export type TimeHeaderProvider = (userTimezone?: string) => string;

/** Every rendered quota line starts with this; the composition root keys its once-note off it. */
export const QUOTA_LINE_PREFIX = 'Quota: ';
const QUOTA_GROUP_WINDOWS: Readonly<Record<string, string>> = { session: '5h', weekly: '1w' };

/** Parameters for {@link composeAmbientLines}. */
export interface ComposeAmbientLinesParams {
    /** The ledger of the session the header is being built for. */
    self:                  Ledger
    /** The other role's ledger, when this process has one (perch is optional). */
    other?:                Ledger
    /** Stamped by the caller from its own {@link import('./types').Clock}; never read here. */
    now:                   Date
    /** IANA zone every rendered wall-clock stamp is expressed in. */
    timezone:              string
    /** True to append the shared-subscription note to the quota line — see the module doc. */
    sharedQuotaNote?:      boolean
    /** Latest independently-fresh utraque provider report, when the report route is available. */
    providerSnapshot?:     VendorSnapshot
    /** Which Anthropic quota path this composition intentionally treats as authoritative. */
    anthropicQuotaSource?: AnthropicQuotaSource
}

/** The label each role is announced under in the other-session line. */
const ROLE_LABEL: Record<SessionRole, string> = { conversation: 'Conversation', perch: 'Perch' };

/**
 * A wall-clock stamp in `timezone`: bare `HH:mm` for a time on the same local day as `now`,
 * prefixed with the weekday (`Thu 09:00`) otherwise — so a weekly quota reset days out reads
 * unambiguously while today's five-hour reset stays terse.
 */
function formatStamp(when: Date, now: Date, timezone: string): string {
    const at = DateTime.fromJSDate(when).setZone(timezone);
    const today = DateTime.fromJSDate(now).setZone(timezone);
    return at.hasSame(today, 'day') ? at.toFormat('HH:mm') : at.toFormat('ccc HH:mm');
}

/** One verb per {@link ActivityPhase} type, for a turn that is not a perch slot turn. */
function phaseVerb(phase: ActivityPhase | null): string {
    if(phase === null) {
        return 'working';
    }
    switch(phase.type) {
        case 'thinking': {
            return 'thinking';
        }
        case 'using_tool': {
            return `using ${phase.toolName}`;
        }
        case 'responding': {
            return 'replying';
        }
    }
}

/**
 * The leading clause of the other-session line: the perch slot for a live perch slot turn,
 * `compacting` for any other open turn while `ledger.compaction` says so (the single "compacting"
 * authority), the phase verb otherwise, and `idle since <stamp>` (or a bare `idle`, before this
 * process has ever closed a turn on that session) when nothing is running. `ledger.perch` is
 * sticky — it survives the turn that set it — so the slot is only rendered while a `perch`-kind
 * turn is actually open, never afterwards and never for a Discord turn on the perch session.
 */
function describeActivity(ledger: Ledger, now: Date, timezone: string): string {
    const { turn } = ledger;
    if(turn === null) {
        return ledger.lastTurnEndedAt === undefined
            ? 'idle'
            : `idle since ${formatStamp(ledger.lastTurnEndedAt, now, timezone)}`;
    }
    if(turn.kind === 'perch' && ledger.perch.slot !== undefined) {
        const until = ledger.perch.endsAt === undefined ? '' : ` until ${formatStamp(ledger.perch.endsAt, now, timezone)}`;
        return `slot "${ledger.perch.slot}"${until}`;
    }
    if(ledger.compaction === 'compacting') {
        return 'compacting';
    }
    return phaseVerb(turn.phase);
}

/** `n` with `noun` pluralised the English way — the counts here are small and always concrete. */
function plural(n: number, noun: string): string {
    // Stryker disable next-line LlmComparison,LlmMethod: plural() is private and its only callers pass a running-workflow or running-task count already guarded by `> 0`, so n is always a positive integer and both `n <= 1` and `Math.abs(n) === 1` select the same arm as `n === 1`. Other LlmComparison mutants of this line are observable and are pinned by ambient-lines.test.ts "counts one running workflow" and "pluralises workflows and counts every other running task separately"; this line has no other LlmMethod mutant.
    return n === 1 ? `${n} ${noun}` : `${n} ${noun}s`;
}

/** Running-task clauses: workflows counted on their own, everything else lumped as "tasks". */
function taskClauses(tasks: readonly LedgerTask[]): string[] {
    const workflows = tasks.filter(entry => entry.kind === 'workflow').length;
    const others = tasks.length - workflows;
    const clauses: string[] = [];
    if(workflows > 0) {
        // Stryker disable next-line ArrayMethodSwap: clauses is newly allocated, so this first insertion has the same order.
        clauses.push(`${plural(workflows, 'workflow')} running`);
    }
    if(others > 0) {
        clauses.push(`${plural(others, 'task')} running`);
    }
    return clauses;
}

/** `<Label>: <activity>[, working on <synopsis>][, <n> workflows running][, <n> tasks running]`. */
function otherSessionLine(other: Ledger, now: Date, timezone: string): string {
    const synopsis = other.turn?.synopsis;
    const clauses = [
        describeActivity(other, now, timezone),
        ...synopsis === undefined ? [] : [`working on ${synopsis}`],
        ...taskClauses(other.tasks),
    ];
    return `${ROLE_LABEL[other.role]}: ${clauses.join(', ')}`;
}

function formatDuration(seconds: number): string {
    if(seconds % 604_800 === 0) {
        // Stryker disable next-line llm: the weekly branch already proved exact divisibility, so floor is a no-op
        return `${seconds / 604_800}w`;
    }
    if(seconds % 86_400 === 0) {
        // Stryker disable next-line llm: the daily branch already proved exact divisibility, so ceil is a no-op
        return `${seconds / 86_400}d`;
    }
    if(seconds % 3600 === 0) {
        // Stryker disable next-line llm: the hourly branch already proved exact divisibility, so trunc is a no-op
        return `${seconds / 3600}h`;
    }
    return `${seconds}s`;
}

function iso(when: Date): string {
    return when.toISOString();
}

function roundedComplement(percent: number): number {
    return Number((100 - percent).toFixed(10));
}

function roundedEstimate(value: number): number | undefined {
    // Stryker disable next-line LlmMethod: every caller passes a nonnegative value (usedPercent is validated 0-100 by percentValue and toQuotaWindow, cost and blended price are positive, the balance is checked >= 0), so Math.abs(value).toPrecision(2) equals value.toPrecision(2); the other toPrecision replacements are pinned by the two-significant-digit estimate tests
    const significant = value.toPrecision(2);
    const rounded = Number(significant);
    return Number.isFinite(rounded) ? rounded : undefined;
}

function tokenMixData(tokens: VendorTokenMix): Record<string, number> {
    return {
        input:          tokens.inputTokens,
        output:         tokens.outputTokens,
        cache_creation: tokens.cacheCreationTokens,
        cache_read:     tokens.cacheReadTokens,
        total:          tokens.totalTokens,
    };
}

function usableHistory(provider: VendorStatus | undefined): VendorHistory | undefined {
    return provider?.errors.some(error => error.section === 'history') === true ? undefined : provider?.history;
}

function excludedEstimateModel(provider: string, model: string): boolean {
    const normalized = model.toLowerCase();
    return provider === 'codex' && (normalized === 'gpt-5.3-codex-spark' || normalized === 'codex_bengalfox' || normalized === 'gpt-5.5');
}

function blendedPrice(provider: string, price: VendorReferencePrice, tokens: VendorTokenMix): number | undefined {
    if((tokens.cacheReadTokens > 0 && price.cacheRead === undefined)
      || (provider === 'anthropic' && tokens.cacheCreationTokens > 0 && price.cacheWrite === undefined)) {
        return undefined;
    }
    // Stryker disable next-line llm, NumberLiteralValue: an undefined anthropic cacheWrite price only reaches here with zero cache-creation tokens, so the fallback is multiplied by zero
    const cacheWrite = provider === 'anthropic' ? (price.cacheWrite ?? 0) : price.input;
    // Stryker disable llm,NumberLiteralValue: an undefined cacheRead price only reaches here with zero cache-read tokens, so the fallback is multiplied by zero
    const costPerMillion = tokens.inputTokens * price.input
      + tokens.outputTokens * price.output
      + tokens.cacheReadTokens * (price.cacheRead ?? 0)
      + tokens.cacheCreationTokens * cacheWrite;
    // Stryker restore llm,NumberLiteralValue
    const blended = costPerMillion / tokens.totalTokens;
    return Number.isFinite(blended) && blended > 0 ? blended : undefined;
}

function matchesModelScope(model: string, scope: VendorScopeLabel | undefined): boolean {
    if(scope === undefined) {
        return true;
    }
    const normalized = model.toLowerCase();
    return scope.id?.toLowerCase() === normalized || scope.displayName?.toLowerCase() === normalized;
}

function cheapestPrice(
    provider: string,
    prices: VendorReferencePrices,
    tokens: VendorTokenMix,
    scope?: VendorScopeLabel
): { model: string, blended: number } | undefined {
    const candidates = prices.models.flatMap((price) => {
        if(!price.eligible || excludedEstimateModel(provider, price.model) || !matchesModelScope(price.model, scope)) {
            return [];
        }
        const blended = blendedPrice(provider, price, tokens);
        // Stryker disable next-line llm: blendedPrice returns a number or undefined and never null, so == null and === undefined coincide
        return blended === undefined ? [] : [{ model: price.model, blended }];
    });
    candidates.sort((left, right) => left.blended - right.blended || left.model.localeCompare(right.model));
    return candidates[0];
}

function referenceCost(models: readonly VendorHistory['recentModels'][number][]): number | undefined {
    const usedModels = models.filter(model => model.tokens.totalTokens > 0);
    let cost = 0;
    for(const model of usedModels) {
        if(model.costUsd === undefined) {
            return undefined;
        }
        // Stryker disable next-line llm: the guard above returns before an undefined costUsd can reach the addition
        cost += model.costUsd;
    }
    return cost > 0 ? cost : undefined;
}

function combinedTokens(models: readonly VendorHistory['recentModels'][number][]): VendorTokenMix {
    const total: VendorTokenMix = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, totalTokens: 0 };
    for(const model of models) {
        total.inputTokens += model.tokens.inputTokens;
        total.outputTokens += model.tokens.outputTokens;
        total.cacheCreationTokens += model.tokens.cacheCreationTokens;
        total.cacheReadTokens += model.tokens.cacheReadTokens;
        // Stryker disable next-line llm: totalTokens is a validated safe integer, so || 0 never changes the sum
        total.totalTokens += model.tokens.totalTokens;
    }
    return total;
}

interface EstimateSample {
    basis:  'current_5h_local_ratio' | 'recent_7d_local_ratio'
    tokens: VendorTokenMix
    cost:   number
    since:  Date
    until:  Date
}

function fiveHourEstimateSample(
    provider: string,
    resetsAt: Date,
    history: VendorHistory,
    modelScope: VendorScopeLabel | undefined
): EstimateSample | undefined {
    const block = history.blocks.find(candidate => candidate.active && !candidate.gap && !candidate.mixedVendor
      && candidate.endTime.getTime() - candidate.startTime.getTime() === 5 * 3_600_000
      && candidate.endTime.getTime() === resetsAt.getTime()
      && candidate.modelVendors.length > 0
      && candidate.modelVendors.every(modelVendor => modelVendor === provider)
      && candidate.modelNames.every(model => matchesModelScope(model, modelScope))
      && !candidate.modelNames.some(model => excludedEstimateModel(provider, model)));
    return block?.costUsd === undefined || block.costUsd <= 0
        ? undefined
        : {
            basis:  'current_5h_local_ratio', tokens: block.tokens, cost:   block.costUsd,
            since:  block.startTime, until:  block.endTime,
        };
}

function weeklyEstimateSample(history: VendorHistory, modelScope: VendorScopeLabel | undefined): EstimateSample | undefined {
    const models = history.recentModels.filter(model => matchesModelScope(model.model, modelScope));
    const cost = referenceCost(models);
    const tokens = combinedTokens(models);
    return cost === undefined
        ? undefined
        : {
            basis: 'recent_7d_local_ratio', tokens, cost,
            since: history.recentSince, until: history.recentUntil,
        };
}

function estimateSample(
    provider: string,
    window: string | undefined,
    resetsAt: Date | undefined,
    history: VendorHistory,
    modelScope: VendorScopeLabel | undefined
): EstimateSample | undefined {
    if(window === '1w') {
        return weeklyEstimateSample(history, modelScope);
    }
    return window === '5h' && resetsAt !== undefined
        ? fiveHourEstimateSample(provider, resetsAt, history, modelScope)
        : undefined;
}

function quotaEstimateData(
    provider: string,
    window: string | undefined,
    usedPercent: number,
    resetsAt: Date | undefined,
    history: VendorHistory | undefined,
    prices: VendorReferencePrices | undefined,
    modelScope?: VendorScopeLabel
): Record<string, unknown> | undefined {
    if(history === undefined || prices === undefined || usedPercent < 1) {
        return undefined;
    }
    const sample = estimateSample(provider, window, resetsAt, history, modelScope);
    if(sample === undefined) {
        return undefined;
    }
    const cheapest = cheapestPrice(provider, prices, sample.tokens, modelScope);
    if(cheapest === undefined) {
        return undefined;
    }
    const estimate = roundedEstimate(sample.cost * (100 - usedPercent) / usedPercent * 1_000_000 / cheapest.blended);
    if(estimate === undefined) {
        return undefined;
    }
    return {
        estimate_tokens_remaining: estimate,
        estimate_model:            cheapest.model,
        estimate_basis:            sample.basis,
        estimate_sample_tokens:    tokenMixData(sample.tokens),
        estimate_sample_period:    { since: iso(sample.since), until: iso(sample.until) },
    };
}

function historyEstimateData(history: VendorHistory | undefined): Record<string, unknown> | undefined {
    return history === undefined
        ? undefined
        : {
            collector:        history.collector,
            coverage:         history.coverage,
            cost_basis:       history.costBasis,
            finished_at:      iso(history.finishedAt),
            recent_7d_tokens: tokenMixData(history.recentTokens),
            recent_7d_period: { since: iso(history.recentSince), until: iso(history.recentUntil) },
        };
}

function referencePriceData(prices: VendorReferencePrices | undefined): Record<string, unknown> | undefined {
    return prices === undefined
        ? undefined
        : {
            catalog:     prices.catalog,
            observed_at: iso(prices.observedAt),
            stale:       prices.stale ? true : undefined,
            unit:        prices.unit,
            assumptions: prices.assumptions.length === 0 ? undefined : prices.assumptions,
        };
}

function deepSeekRemainingData(
    provider: VendorStatus,
    history: VendorHistory | undefined,
    quotaFresh: boolean
): readonly Record<string, unknown>[] {
    const prices = provider.prices;
    // providerData passes true only after quotaLookupData verified this observation.
    const observation = provider.quota!;
    // utraque's error sections are only 'quota', 'history' and 'reference_prices' (README
    // Vocabularies) — there is no 'balances' section to check here.
    if(provider.provider !== 'deepseek' || history === undefined || prices === undefined || !quotaFresh
      || observation.spendLimits.some(limit => limit.reached === true)) {
        return [];
    }
    const balance = observation.balances.find(candidate => candidate.currency === 'USD'
      && candidate.limitId === undefined && candidate.available !== false && candidate.unlimited !== true && candidate.remaining !== undefined);
    if(balance?.remaining === undefined) {
        return [];
    }
    const balanceValue = Number(balance.remaining);
    if(!Number.isFinite(balanceValue) || balanceValue < 0) {
        return [];
    }
    return prices.models.flatMap((price) => {
        const blended = price.eligible && !excludedEstimateModel(provider.provider, price.model)
            ? blendedPrice(provider.provider, price, history.recentTokens)
            : undefined;
        const tokensPerUsd = blended === undefined ? undefined : roundedEstimate(1_000_000 / blended);
        const tokensRemaining = blended === undefined ? undefined : roundedEstimate(balanceValue * 1_000_000 / blended);
        return tokensPerUsd === undefined || tokensRemaining === undefined
            ? []
            : [{
                estimate_model:            price.model,
                currency:                  'USD',
                remaining:                 balance.remaining,
                estimate_tokens_remaining: tokensRemaining,
                estimate_tokens_per_usd:   tokensPerUsd,
                basis:                     'models_dev_observed_mix',
            }];
    });
}

function providerEstimatesData(
    provider: VendorStatus,
    history: VendorHistory | undefined,
    remaining: readonly Record<string, unknown>[]
): Record<string, unknown> | undefined {
    const historyData = historyEstimateData(history);
    const priceData = referencePriceData(provider.prices);
    return historyData === undefined && priceData === undefined
        ? undefined
        : {
            history:            historyData,
            reference_prices:   priceData,
            remaining_by_model: remaining.length === 0 ? undefined : remaining,
        };
}

function freshEstimateContext(
    provider: VendorStatus | undefined,
    history: VendorHistory | undefined,
    reportExpiredAt: Date | undefined
): { history?: VendorHistory, prices?: VendorReferencePrices } {
    return reportExpiredAt === undefined ? { history, prices: provider?.prices } : {};
}

function scopeLabel(label: { id?: string, displayName?: string } | undefined): { id?: string, name?: string } | undefined {
    if(label?.id === undefined && label?.displayName === undefined) {
        return undefined;
    }
    return { id: label.id, name: label.displayName };
}

/**
 * The reported duration wins: Codex assigns `kind` by slot position, not by length, so live Codex Pro
 * labels its one-week window `session`. The closed `kind` is only the fallback when no duration is reported.
 */
function quotaWindow(quota: VendorQuota): string | undefined {
    if(quota.durationSeconds !== undefined) {
        return formatDuration(quota.durationSeconds);
    }
    if(quota.kind === 'session') {
        return '5h';
    }
    if(quota.kind === 'weekly' || quota.kind === 'weekly_scoped') {
        return '1w';
    }
    return undefined;
}

/** Spark was retired from Isambard; hide its dedicated bucket without hiding the shared Codex one. */
function isSparkQuota(provider: string, quota: VendorQuota): boolean {
    return provider === 'codex' && (quota.bucket === 'codex_bengalfox'
      || quota.name === 'GPT-5.3-Codex-Spark'
      || quota.scope?.model?.id === 'gpt-5.3-codex-spark'
      || quota.scope?.model?.displayName === 'GPT-5.3-Codex-Spark');
}

/**
 * A slot is only worth labelling when it tells sibling rows of one bucket apart (Codex's
 * `codex:primary` / `codex:secondary` both draw on the `codex` bucket); a row without a slot has nothing to label.
 */
function needsSlot(quota: VendorQuota, quotas: readonly VendorQuota[]): boolean {
    return quotas.some(candidate => candidate.bucket === quota.bucket && candidate.slot !== quota.slot);
}

function quotaScope(quota: VendorQuota, includeSlot: boolean): Record<string, unknown> | undefined {
    const model = scopeLabel(quota.scope?.model);
    const surface = scopeLabel(quota.scope?.surface);
    const slot = includeSlot ? quota.slot : undefined;
    if(quota.group === undefined && model === undefined && surface === undefined && slot === undefined) {
        return undefined;
    }
    return { group: quota.group, model, surface, slot };
}

function quotaIdentity(quota: VendorQuota): string {
    const model = quota.scope?.model, surface = quota.scope?.surface;
    return JSON.stringify([quota.id, quota.group, quota.slot, quota.durationSeconds, quota.resetsAt?.toISOString(),
        model?.id, model?.displayName, surface?.id, surface?.displayName]);
}

function burnPace(quota: VendorQuota, currentAt: Date, previous: VendorStatus | undefined): number | undefined {
    if(quota.resetsAt === undefined) {
        return undefined;
    }
    const priorObservation = previous?.quota;
    if(priorObservation === undefined) {
        return undefined;
    }
    const prior = priorObservation.quotas.find(candidate => quotaIdentity(candidate) === quotaIdentity(quota));
    if(prior === undefined) {
        return undefined;
    }
    const elapsedHours = (currentAt.getTime() - priorObservation.collectedAt.getTime()) / 3_600_000;
    const increase = quota.usedPercent - prior.usedPercent;
    if(elapsedHours < 1 / 60 || increase <= 0) {
        return undefined;
    }
    const rate = increase / elapsedHours;
    return Number(rate.toFixed(1));
}

function providerQuotaData(
    provider: string,
    quota: VendorQuota,
    quotas: readonly VendorQuota[],
    collectedAt: Date,
    previous: VendorStatus | undefined,
    now: Date,
    history: VendorHistory | undefined,
    prices: VendorReferencePrices | undefined
): Record<string, unknown> {
    const window = quotaWindow(quota);
    const scope = quotaScope(quota, needsSlot(quota, quotas));
    const identity = {
        id:   quota.id,
        name: quota.name === quota.id ? undefined : quota.name,
        window,
        scope,
    };
    if(quota.active === false) {
        return { ...identity, status: 'inactive' };
    }
    if(quota.resetsAt !== undefined && quota.resetsAt.getTime() <= now.getTime()) {
        return { ...identity, status: 'expired' };
    }
    const pace = burnPace(quota, collectedAt, previous);
    const groupMatchesWindow = quota.group === undefined || QUOTA_GROUP_WINDOWS[quota.group] === window;
    const estimate = quota.scope?.surface === undefined && groupMatchesWindow
        ? quotaEstimateData(provider, window, quota.usedPercent, quota.resetsAt, history, prices, quota.scope?.model)
        : undefined;
    return {
        ...identity,
        used_percent:                 quota.usedPercent,
        remaining_percent:            roundedComplement(quota.usedPercent),
        resets_at:                    quota.resetsAt === undefined ? undefined : iso(quota.resetsAt),
        shared_burn_percent_per_hour: pace,
        ...estimate,
    };
}

function providerBalanceData(balance: VendorBalance): Record<string, unknown> {
    const identity = {
        kind:     balance.kind,
        limit_id: balance.limitId,
    };
    if(balance.unlimited === true) {
        return { ...identity, status: 'unlimited' };
    }
    if(balance.available === false) {
        return { ...identity, status: 'unknown' };
    }
    return {
        ...identity,
        currency:    balance.currency,
        remaining:   balance.remaining,
        amount_unit: balance.amountUnit,
        status:      balance.remaining === undefined ? 'reported' : undefined,
    };
}

function quotaApiError(code: string): string {
    const normalized = code.toLowerCase().replaceAll('-', '_').replaceAll(' ', '_');
    return normalized === 'http_429'
        ? 'quota_api_rate_limited'
        : `quota_api_${normalized}`;
}

function quotaLookupData(provider: VendorStatus, reportExpiredAt: Date | undefined, generatedAt: Date, now: Date): Record<string, unknown> {
    const quotaErrors = provider.errors.filter(error => error.section === 'quota');
    const elapsed = Math.max(0, (now.getTime() - generatedAt.getTime()) / 1000);
    const base = {
        last_attempt_at:   iso(provider.lastAttempt),
        cached:            provider.freshness.cached ? true : undefined,
        age_seconds:       provider.freshness.cached ? Math.round(provider.freshness.ageSeconds + elapsed) : undefined,
        report_expired_at: reportExpiredAt === undefined ? undefined : iso(reportExpiredAt),
    };
    if(quotaErrors.length === 0) {
        if(provider.freshness.stale || reportExpiredAt !== undefined) {
            return { status: 'unknown', error: 'quota_data_stale', ...base };
        }
        if(provider.quota === undefined) {
            return { status: 'unknown', error: 'quota_api_no_observation', ...base };
        }
        return provider.quota.available === false
            ? { status: 'unknown', error: 'quota_api_no_reading', ...base }
            : { status: 'ok', ...base };
    }
    if(quotaErrors.length === 1) {
        const failure = quotaErrors[0]!;
        return {
            status:       'unknown', error:        quotaApiError(failure.code), ...base,
            retry_at:     failure.retryAt === undefined ? undefined : iso(failure.retryAt),
            attempted_at: failure.attemptedAt === undefined ? undefined : iso(failure.attemptedAt),
        };
    }
    return { status: 'unknown', error: 'quota_api_multiple_errors', ...base, errors: quotaErrors.map(entry => quotaApiError(entry.code)) };
}

function providerData(provider: VendorStatus, previous: VendorStatus | undefined, reportExpiredAt: Date | undefined, generatedAt: Date, now: Date): Record<string, unknown> {
    const quotaLookup = quotaLookupData(provider, reportExpiredAt, generatedAt, now);
    const reportErrors = provider.errors.filter(error => error.section !== 'quota');
    const history = usableHistory(provider);
    const remaining = deepSeekRemainingData(provider, history, quotaLookup.status === 'ok');
    const base = {
        quota_lookup:  quotaLookup,
        report_status: provider.status === 'ok' ? undefined : provider.status,
        errors:        reportErrors.length === 0 ? undefined : reportErrors,
        estimates:     providerEstimatesData(provider, history, remaining),
    };
    if(quotaLookup.status !== 'ok') {
        return base;
    }
    // `quotaLookupData` returns `ok` only for a present, available observation.
    const observation = provider.quota!;
    // Spark's dedicated meter, credits and spend limit all key off its bucket (`balances[].limit_id` and
    // `spend_limits[].limit_id` equal the paired `quotas[].bucket`); rows without a limit id are never Spark's.
    const excludedBuckets = new Set<string>();
    if(provider.provider === 'codex') {
        excludedBuckets.add('codex_bengalfox');
    }
    const quotas = observation.quotas.filter((quota) => {
        if(isSparkQuota(provider.provider, quota)) {
            excludedBuckets.add(quota.bucket);
            return false;
        }
        return true;
    });
    const balances = observation.balances.filter(balance => balance.limitId === undefined || !excludedBuckets.has(balance.limitId));
    const spendLimits = observation.spendLimits.filter(limit => limit.limitId === undefined || !excludedBuckets.has(limit.limitId));
    const reachedSpendLimits = spendLimits.filter(limit => limit.reached === true);
    return {
        ...base,
        observed_at: iso(observation.collectedAt),
        quotas:      quotas.length === 0
            ? undefined
            : quotas.map(quota => providerQuotaData(
                provider.provider, quota, quotas, observation.collectedAt, previous, now, history, provider.prices
            )),
        balances:     balances.length === 0 ? undefined : balances.map(balance => providerBalanceData(balance)),
        spend_limits: reachedSpendLimits.length === 0
            ? undefined
            : reachedSpendLimits.map(limit => ({ limit_id: limit.limitId, reached: true })),
    };
}

function providerUnavailable(provider: VendorStatus, reportExpired: boolean): boolean {
    if(provider.freshness.stale || reportExpired || provider.errors.some(error => error.section === 'quota')) {
        return true;
    }
    return provider.quota === undefined || provider.quota.available === false;
}

function windowData(
    id: string,
    window: QuotaWindow,
    now: Date,
    provider?: string,
    history?: VendorHistory,
    prices?: VendorReferencePrices
): Record<string, unknown> {
    const identity = { id, window: id === 'five_hour' ? '5h' : '1w' };
    return window.resetsAt !== undefined && window.resetsAt <= now
        ? { ...identity, status: 'expired' }
        : {
            ...identity,
            used_percent:      window.utilization,
            remaining_percent: roundedComplement(window.utilization),
            resets_at:         window.resetsAt === undefined ? undefined : iso(window.resetsAt),
            ...provider === undefined ? {} : quotaEstimateData(provider, identity.window, window.utilization, window.resetsAt, history, prices),
        };
}

function directFallbackData(windows: QuotaWindows, collectedAt: Date, now: Date): Record<string, unknown> {
    const quotas = [
        ...windows.fiveHour === undefined ? [] : [windowData('five_hour', windows.fiveHour, now)],
        ...windows.sevenDay === undefined ? [] : [windowData('seven_day', windows.sevenDay, now)],
    ];
    if(quotas.length === 0) {
        return { quota_lookup: { status: 'unknown', error: 'quota_api_no_reading', last_attempt_at: iso(collectedAt), source: 'direct_anthropic' } };
    }
    return {
        quota_lookup: { status: 'ok', last_attempt_at: iso(collectedAt), source: 'direct_anthropic' },
        observed_at:  iso(collectedAt),
        quotas,
    };
}

function quotaBlock(data: Record<string, unknown>): string {
    // Stryker disable next-line NumberLiteralValue: JSON indent width is presentation-only whitespace inside the fenced block
    return `${QUOTA_LINE_PREFIX}\n\`\`\`json\n${JSON.stringify(data, undefined, 2)}\n\`\`\``;
}

function sdkProviderLine(
    snapshot: VendorSnapshot,
    selfQuota: LedgerQuota | undefined,
    otherQuota: LedgerQuota | undefined,
    now: Date,
    sharedNote: boolean
): string {
    const reportExpiredAt = snapshot.expiresAt !== undefined && snapshot.expiresAt <= now ? snapshot.expiresAt : undefined;
    const entries = snapshot.providers.filter(provider => provider.provider !== 'anthropic').map(provider => [
        provider.provider,
        providerData(
            provider,
            snapshot.previous?.providers.find(previous => previous.provider === provider.provider),
            reportExpiredAt,
            snapshot.generatedAt,
            now
        ),
    ] as const);
    const data: Record<string, unknown> = Object.fromEntries(entries);
    const anthropic = snapshot.providers.find(provider => provider.provider === 'anthropic');
    const history = usableHistory(anthropic);
    const estimateContext = freshEstimateContext(anthropic, history, reportExpiredAt);
    const ledger = sdkLedgerFallbackData(
        selfQuota,
        otherQuota,
        now,
        estimateContext.history,
        estimateContext.prices
    );
    data.anthropic = {
        ...(ledger ?? { quota_values: { status: 'unknown', reason: 'no_sdk_quota_reading' } }),
        estimates: anthropic === undefined ? undefined : providerEstimatesData(anthropic, history, []),
    };
    data.note = sharedNote ? 'Subscription quotas are shared; provider balances are separate.' : undefined;
    return quotaBlock(data);
}

function providerLine(
    snapshot: VendorSnapshot,
    selfQuota: LedgerQuota | undefined,
    otherQuota: LedgerQuota | undefined,
    now: Date,
    _timezone: string,
    sharedNote: boolean,
    anthropicQuotaSource: AnthropicQuotaSource
): string {
    if(anthropicQuotaSource === 'sdk') {
        return sdkProviderLine(snapshot, selfQuota, otherQuota, now, sharedNote);
    }
    const reportExpiredAt = snapshot.expiresAt !== undefined && snapshot.expiresAt <= now ? snapshot.expiresAt : undefined;
    const fallback = snapshot.anthropicFallback === undefined || snapshot.anthropicFallback.expiresAt <= now
        ? undefined
        : directFallbackData(snapshot.anthropicFallback.windows, snapshot.anthropicFallback.collectedAt, now);
    const anthropicReport = snapshot.providers.find(provider => provider.provider === 'anthropic');
    const anthropicHistory = usableHistory(anthropicReport);
    const estimateContext = freshEstimateContext(anthropicReport, anthropicHistory, reportExpiredAt);
    const sdkFallback = sdkLedgerFallbackData(
        selfQuota,
        otherQuota,
        now,
        estimateContext.history,
        estimateContext.prices
    );
    const entries = snapshot.providers.map((provider) => {
        const unavailableAnthropic = provider.provider === 'anthropic' && providerUnavailable(provider, reportExpiredAt !== undefined);
        if(unavailableAnthropic && fallback !== undefined) {
            return [provider.provider, fallback] as const;
        }
        const data = providerData(
            provider,
            snapshot.previous?.providers.find(previous => previous.provider === provider.provider),
            reportExpiredAt,
            snapshot.generatedAt,
            now
        );
        return [provider.provider, unavailableAnthropic && sdkFallback !== undefined
            ? { ...data, quota_values: sdkFallback.quota_values, quotas: sdkFallback.quotas }
            : data] as const;
    });
    const data: Record<string, unknown> = Object.fromEntries(entries);
    const anthropicFallback = fallback ?? sdkFallback;
    if(!Object.hasOwn(data, 'anthropic') && anthropicFallback !== undefined) {
        data.anthropic = anthropicFallback;
    }
    // Stryker disable next-line llm: Object.keys(...).length is never negative, so <= 0 and === 0 coincide
    if(Object.keys(data).length === 0) {
        data.anthropic = { quota_lookup: { status: 'unknown', error: 'quota_api_no_reading', last_attempt_at: iso(snapshot.generatedAt) } };
    }
    data.note = sharedNote ? 'Subscription quotas are shared; provider balances are separate.' : undefined;
    return quotaBlock(data);
}

/** The two unified windows either session paces itself against; per-model windows are not rendered. */
type UnifiedWindowName = 'fiveHour' | 'sevenDay';

/**
 * The freshest known reading of ONE unified window across both ledgers, by each window's own
 * {@link QuotaWindowObservation.observedAt}.
 *
 * The subscription is one account, so either ledger describes the same windows — but they are
 * refreshed independently: a `rate_limit_event` frame folds only into the emitting role's ledger,
 * emission is change-driven rather than per-turn, and the usage poller (the only path that writes
 * both at once) targets an endpoint whose shape is UNVERIFIED. So neither ledger is reliably the
 * fresher one, and a ledger can legitimately know a window the other does not (a frame with no
 * `unifiedWindows` files only the window that tripped the emit). Per window, then: the reading
 * with the later `observedAt` wins, a ledger carrying no such window never wins, and a tie goes
 * to `self` — the session actually about to spend. Reading each window's OWN stamp (rather than a
 * whole-ledger stamp) is what stops a retained-but-stale window from out-aging a genuinely
 * fresher one just because a SIBLING window in the same ledger happened to refresh more recently.
 */
function freshestWindow(name: UnifiedWindowName, self: LedgerQuota | undefined, other: LedgerQuota | undefined): QuotaWindowObservation | undefined {
    const mine = self?.[name];
    const theirs = other?.[name];
    if(mine === undefined) {
        return theirs;
    }
    if(theirs === undefined) {
        return mine;
    }
    return theirs.observedAt.getTime() > mine.observedAt.getTime() ? theirs : mine;
}

/**
 * `quota` with every window that is NOT headers-sourced dropped, window by window — used by
 * {@link sdkLedgerFallbackData} so a ledger whose five-hour window came from `rate_limit_event`
 * still renders that window in SDK-only mode even when the SAME ledger's seven-day window came
 * from the poller, rather than nulling the whole ledger over one poll-sourced sibling. `perModel`
 * is dropped outright rather than filtered: {@link ledgerFallbackData}'s unified-window path never
 * reads it, so there is nothing to filter, and threading it through would invite a future caller
 * to assume it had been.
 */
function headersOnly(quota: LedgerQuota | undefined): LedgerQuota | undefined {
    if(quota === undefined) {
        return undefined;
    }
    return {
        fiveHour:  quota.fiveHour?.source === 'headers' ? quota.fiveHour : undefined,
        sevenDay:  quota.sevenDay?.source === 'headers' ? quota.sevenDay : undefined,
        revisedAt: quota.revisedAt,
    };
}

function ledgerFallbackData(
    self: LedgerQuota | undefined,
    other: LedgerQuota | undefined,
    now: Date,
    provider?: string,
    history?: VendorHistory,
    prices?: VendorReferencePrices
): Record<string, unknown> | undefined {
    const fiveHour = freshestWindow('fiveHour', self, other);
    const sevenDay = freshestWindow('sevenDay', self, other);
    const quotas = [
        ...fiveHour === undefined ? [] : [windowData('five_hour', fiveHour, now, provider, history, prices)],
        ...sevenDay === undefined ? [] : [windowData('seven_day', sevenDay, now, provider, history, prices)],
    ];
    if(quotas.length === 0) {
        return undefined;
    }
    const sources = new Set([fiveHour?.source, sevenDay?.source]);
    sources.delete(undefined);
    let lastUpdateSource = 'mixed';
    // Stryker disable next-line llm: quotas is non-empty here and every QuotaWindowObservation carries a defined source, so the set holds one or two entries and size <= 1 coincides with size === 1
    if(sources.size === 1) {
        lastUpdateSource = sources.has('headers') ? 'sdk_rate_limit_event' : 'quota_poller';
    }
    return {
        quota_lookup: { status: 'unknown', error: 'quota_api_not_checked' },
        quota_values: { source: 'session_ledger', last_update_source: lastUpdateSource, age: 'unknown' },
        quotas,
    };
}

function sdkLedgerFallbackData(
    self: LedgerQuota | undefined,
    other: LedgerQuota | undefined,
    now: Date,
    history?: VendorHistory,
    prices?: VendorReferencePrices
): Record<string, unknown> | undefined {
    const fallback = ledgerFallbackData(
        headersOnly(self),
        headersOnly(other),
        now,
        'anthropic',
        history,
        prices
    );
    return fallback === undefined
        ? undefined
        : {
            quota_values: { status: 'ok', source: 'session_ledger', last_update_source: 'sdk_rate_limit_event', age: 'unknown' },
            quotas:       fallback.quotas,
        };
}

function quotaLine(
    self: LedgerQuota | undefined,
    other: LedgerQuota | undefined,
    now: Date,
    _timezone: string,
    sharedNote: boolean,
    anthropicQuotaSource: AnthropicQuotaSource
): string | undefined {
    if(anthropicQuotaSource === 'sdk') {
        return quotaBlock({
            anthropic: sdkLedgerFallbackData(self, other, now) ?? { quota_values: { status: 'unknown', reason: 'no_sdk_quota_reading' } },
            note:      sharedNote ? 'Anthropic quota is shared with Craig\'s own sessions.' : undefined,
        });
    }
    const fallback = ledgerFallbackData(self, other, now);
    if(fallback === undefined) {
        return undefined;
    }
    return quotaBlock({
        anthropic: fallback,
        note:      sharedNote ? 'Anthropic quota is shared with Craig\'s own sessions.' : undefined,
    });
}

/**
 * Composes the ambient lines for one session's next turn — at most one other-session line and
 * at most one quota line, in that order. See the module doc for the shapes and for why this is
 * pure.
 * @param params See {@link ComposeAmbientLinesParams}.
 * @returns Zero to two lines, ready for {@link withAmbientLines}.
 */
export function composeAmbientLines(params: ComposeAmbientLinesParams): string[] {
    const { self, other, now, timezone, sharedQuotaNote = false, providerSnapshot, anthropicQuotaSource = 'provider' } = params;
    // Merged per window from both ledgers rather than taken from one of them — see freshestWindow.
    const quota = providerSnapshot === undefined
        ? quotaLine(self.quota, other?.quota, now, timezone, sharedQuotaNote, anthropicQuotaSource)
        : providerLine(providerSnapshot, self.quota, other?.quota, now, timezone, sharedQuotaNote, anthropicQuotaSource);
    return [
        ...other === undefined ? [] : [otherSessionLine(other, now, timezone)],
        // Stryker disable next-line llm: quota is a non-empty string or undefined (quotaBlock always returns the prefix), so !quota and quota === undefined coincide
        ...quota === undefined ? [] : [quota],
    ];
}

/**
 * Appends `lines` to an already-formatted time header as further bullets of its list, so the
 * ambient facts arrive inside the block the model already reads for "where am I in time" rather
 * than as a second stanza it has to correlate. An empty `lines` needs no special case: joining a
 * one-element array yields `timeHeader` itself, unchanged.
 * @param timeHeader The header `formatTimeHeader` produced
 * @param lines The output of {@link composeAmbientLines}
 * @returns The header, with one `- ` bullet appended per line
 */
export function withAmbientLines(timeHeader: string, lines: readonly string[]): string {
    return [timeHeader, ...lines.map(line => `- ${line}`)].join('\n');
}
