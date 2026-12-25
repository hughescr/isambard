/**
 * Checks the llama.cpp release that node-llama-cpp actually loaded: its prebuilt binaries, or a local
 * source build that replaced them.
 *
 * llama.cpp builds before b8950 have a bug in Qwen3 non-causal embeddings, so an older release is
 * refused. So is any repo but upstream's, because the tags of a fork could say anything, and any tag
 * that is neither a `bNNNN` build nor a `vX.Y.Z` release.
 */
import { IncompatibleLlamaCppError } from '@/errors';

/** The only repo whose release tags this check can interpret */
const UPSTREAM_LLAMA_CPP_REPO = 'ggml-org/llama.cpp';

/** Minimum llama.cpp build required for correct Qwen3 non-causal embeddings */
const MINIMUM_LLAMA_CPP_BUILD = 8950;

/**
 * Upstream's first semver release, which already carries the b8950 fix.
 * {@link isCompatibleSemver} encodes this floor as `major > 0 || minor >= 1`.
 */
const MINIMUM_LLAMA_CPP_RELEASE = 'v0.1.0';

const BUILD_TAG = /^b(\d+)$/;
const SEMVER_RELEASE = /^v(\d+)\.(\d+)\.\d+$/;

/** True for vX.Y.Z at or above v0.1.0; the patch number never decides it. */
function isCompatibleSemver(major: number, minor: number): boolean {
    // Stryker disable next-line LlmComparison: major comes from the \d+ group of SEMVER_RELEASE, so it is never negative and `major > 0` equals `major !== 0`.
    const isPastZeroMajor = major > 0;
    return isPastZeroMajor || minor >= 1;
}

function isCompatibleRelease(release: string): boolean {
    const semver = SEMVER_RELEASE.exec(release);
    if(semver !== null) {
        return isCompatibleSemver(Number(semver[1]), Number(semver[2]));
    }
    const match = BUILD_TAG.exec(release);
    if(match === null) {
        return false;
    }
    const build = Number(match[1]);
    // A very long numeric tag can parse to Infinity or lose integer precision.
    // Neither is a trustworthy build number for a compatibility decision.
    return Number.isSafeInteger(build) && build >= MINIMUM_LLAMA_CPP_BUILD;
}

/**
 * Refuses a llama.cpp release that does not have the fix for Qwen3 embeddings. Both arguments come
 * from `llama.llamaCppRelease`, after `getLlama()`.
 *
 * @throws {IncompatibleLlamaCppError}
 */
export function assertLlamaCppCompatible(repo: string, release: string): void {
    if(repo !== UPSTREAM_LLAMA_CPP_REPO || !isCompatibleRelease(release)) {
        throw new IncompatibleLlamaCppError(
            { repo, release },
            {
                repo:           UPSTREAM_LLAMA_CPP_REPO,
                minimumBuild:   MINIMUM_LLAMA_CPP_BUILD,
                minimumRelease: MINIMUM_LLAMA_CPP_RELEASE,
            }
        );
    }
}
