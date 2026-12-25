const STEEPNESS = 0.5;
const MIDPOINT = 5;
const DECAY_RATE = Math.LN2 / (7 * 24 * 60 * 60 * 1000); // 7-day half-life in milliseconds

/** Calculate a memory priority score from its access count and milliseconds since its last access. */
export function sigmoidScore(accessCount: number, timeSinceLastAccessMs: number): number {
    // Clamp inputs to prevent nonsensical scores from negative values or clock skew
    const clampedCount = Math.max(0, accessCount);
    const clampedTime = Math.max(0, timeSinceLastAccessMs);

    // Frequency component: sigmoid activation
    // Stryker disable next-line llm: Math.pow(Math.exp(1), x) is the same function as Math.exp(x); the score diverges by at most one ulp, unobservable without pinning an exact float literal
    const frequencyScore = 1 / (1 + Math.exp(-STEEPNESS * (clampedCount - MIDPOINT)));
    const recencyDecay = Math.exp(-DECAY_RATE * clampedTime);
    return frequencyScore * recencyDecay;
}
