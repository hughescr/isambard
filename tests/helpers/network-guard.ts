/**
 * Keeps the tests off the network: the global `fetch` refuses every request and records its address.
 * tests/setup.ts fails the test that made one, also when the code under test catches the refusal.
 * A test that needs an answer supplies its own `fetch`.
 *
 * Importing this module installs the guard. tests/setup.ts imports it before anything else, because
 * some packages (`@discordjs/rest`) keep the `fetch` that they find when they are loaded.
 *
 * @module tests/helpers/network-guard
 */

/** A `fetch` that refuses, with the addresses that it was asked for. */
export interface NetworkGuard {
    fetch:        typeof fetch
    /** Returns the addresses requested since the last call, and forgets them. */
    takeRequests: () => string[]
}

/** Creates a guard without installing it. */
export function createNetworkGuard(): NetworkGuard {
    let requests: string[] = [];
    const refuse = (request: string | URL | Request): never => {
        const address = request instanceof Request ? request.url : String(request);
        requests.push(address);
        throw new Error(`Tests have no network: ${address}`);
    };
    return {
        fetch:        Object.assign(async (request: string | URL | Request) => refuse(request), { preconnect: refuse }),
        takeRequests: () => {
            const taken = requests;
            requests = [];
            return taken;
        },
    };
}

/** The guard behind the global `fetch` of this process. */
export const networkGuard = createNetworkGuard();
globalThis.fetch = networkGuard.fetch;
