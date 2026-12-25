import { describe, expect, test } from 'bun:test';
import { createNetworkGuard, networkGuard } from '../../helpers/network-guard';

describe('network guard', () => {
    test.each([
        ['a string', 'https://a.test/x'],
        ['a URL', new URL('https://a.test/x')],
        ['a Request', new Request('https://a.test/x')],
    ])('refuses and records a request whose address is %s', async (_kind, address) => {
        const guard = createNetworkGuard();

        await expect(guard.fetch(address)).rejects.toThrow('Tests have no network: https://a.test/x');
        expect(guard.takeRequests()).toEqual(['https://a.test/x']);
    });

    test('refuses and records an early connection', () => {
        const guard = createNetworkGuard();

        expect(() => guard.fetch.preconnect('https://b.test/')).toThrow('Tests have no network: https://b.test/');
        expect(guard.takeRequests()).toEqual(['https://b.test/']);
    });

    test('hands over each request once', async () => {
        const guard = createNetworkGuard();
        await Promise.allSettled([guard.fetch('https://a.test/1'), guard.fetch('https://a.test/2')]);

        expect(guard.takeRequests()).toEqual(['https://a.test/1', 'https://a.test/2']);
        expect(guard.takeRequests()).toEqual([]);
    });

    test('stands in for the global fetch of every test', async () => {
        await expect(fetch('http://127.0.0.1:1/quota')).rejects.toThrow('Tests have no network: http://127.0.0.1:1/quota');
        // Taken here, or the shared set-up fails this test for the request.
        expect(networkGuard.takeRequests()).toEqual(['http://127.0.0.1:1/quota']);
    });
});
