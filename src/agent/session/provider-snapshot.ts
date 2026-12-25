export interface VendorScopeLabel { id?: string, displayName?: string }
export type VendorQuotaKind = 'session' | 'weekly' | 'weekly_scoped' | 'other';
export interface VendorQuota {
    id:               string
    bucket:           string
    kind:             VendorQuotaKind
    name?:            string
    group?:           string
    slot?:            string
    usedPercent:      number
    durationSeconds?: number
    resetsAt?:        Date
    scope?:           { model?: VendorScopeLabel, surface?: VendorScopeLabel }
    active?:          boolean
}
export interface VendorBalance {
    kind:        string
    limitId?:    string
    currency?:   string
    amountUnit?: string
    remaining?:  string
    available?:  boolean
    unlimited?:  boolean
}
export interface VendorSpendLimit {
    limitId?:     string
    enabled?:     boolean
    limit?:       string
    used?:        string
    amountUnit?:  string
    currency?:    string
    usedPercent?: number
    resetsAt?:    Date
    reached?:     boolean
}
export interface VendorObservation {
    collectedAt: Date
    quotas:      readonly VendorQuota[]
    balances:    readonly VendorBalance[]
    spendLimits: readonly VendorSpendLimit[]
    available?:  boolean
}
export interface VendorTokenMix {
    inputTokens:         number
    outputTokens:        number
    cacheCreationTokens: number
    cacheReadTokens:     number
    totalTokens:         number
}
export interface VendorHistoryModel { model: string, tokens: VendorTokenMix, costUsd?: number }
export interface VendorHistoryBlock {
    startTime:    Date
    endTime:      Date
    active:       boolean
    gap:          boolean
    mixedVendor:  boolean
    modelVendors: readonly string[]
    modelNames:   readonly string[]
    tokens:       VendorTokenMix
    costUsd?:     number
}
export interface VendorHistory {
    collector:    'ccusage'
    coverage:     string
    costBasis:    string
    startedAt:    Date
    finishedAt:   Date
    recentSince:  Date
    recentUntil:  Date
    recentDays:   number
    recentTokens: VendorTokenMix
    recentModels: readonly VendorHistoryModel[]
    blocks:       readonly VendorHistoryBlock[]
}
export interface VendorReferencePrice {
    model:       string
    input:       number
    output:      number
    cacheRead?:  number
    cacheWrite?: number
    eligible:    boolean
}
export interface VendorReferencePrices {
    catalog:     'models.dev'
    observedAt:  Date
    stale:       boolean
    unit:        'usd_per_million_tokens'
    models:      readonly VendorReferencePrice[]
    assumptions: readonly ('base_tier' | 'cache_write_5m')[]
}
export interface VendorStatus {
    provider:    string
    status:      string
    lastAttempt: Date
    freshness:   { cached: boolean, stale: boolean, ageSeconds: number }
    errors:      readonly { section: string, code: string, retryAt?: Date, attemptedAt?: Date }[]
    quota?:      VendorObservation
    history?:    VendorHistory
    prices?:     VendorReferencePrices
}
export interface VendorSnapshot {
    generatedAt: Date
    providers:   readonly VendorStatus[]
    expiresAt?:  Date
    previous?:   VendorSnapshot
}
