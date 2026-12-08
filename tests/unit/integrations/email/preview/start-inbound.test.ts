import { describe, test, expect, beforeEach, afterEach, jest, mock } from 'bun:test';
import { mockLogger } from '../../../../setup';
import { EmailFolder, type EmailPreviewConfig } from '@/config';
import { withInboundPreviewMeta } from '@/integrations/email/inbound-preview-meta';
import { startDraftPreview, type PreviewServeOptions, type StartDraftPreviewDeps } from '@/integrations/email/preview';
import type { CommandResult } from '@/integrations/email/preview/bounded-runner';
import type { WildDuckEmailMetadata, WildDuckMessage } from '@/integrations/email/wildduck-client';

const TOKEN = 'A'.repeat(43);
const NOW = Date.parse('2026-09-27T12:00:00.000Z');
const HOUR_MS = 3_600_000;
const DNS = 'mac.tailnet.ts.net';
const CLI = '/usr/local/bin/tailscale';
const SERVE = 'serve --bg --https=443 --set-path=/izzy-preview-8787 http://127.0.0.1:8787';
const STATUS_CMD = 'serve status --json';

const AUTO: EmailPreviewConfig = { mode: 'auto', port: 8787, ttlHours: 2, inboundTtlHours: 168 };
const MANUAL: EmailPreviewConfig = { mode: 'auto', port: 8791, publicBaseUrl: 'https://mac.tailnet.ts.net', ttlHours: 2, inboundTtlHours: 168 };

const STATUS = {
    BackendState: 'Running',
    Self:         { DNSName: `${DNS}.`, UserID: 7 },
    CertDomains:  [DNS],
    User:         { '7': { LoginName: 'Craig@Example.com' } },
};

const PUBLISHED = { Web: { [`${DNS}:443`]: { Handlers: { '/izzy-preview-8787': { Proxy: 'http://127.0.0.1:8787' } } } } };

function reply(value: unknown): Partial<CommandResult> {
    return { stdout: JSON.stringify(value) };
}

interface Harness {
    deps:     StartDraftPreviewDeps
    /** The mailbox of every getMessage call, in order. */
    folders:  string[]
    serve:    ReturnType<typeof mock<(options: PreviewServeOptions) => { stop: () => Promise<void> }>>
    cleanups: { name: string, run: () => void | Promise<void> }[]
}

/** Both kinds of message are fresh as of `received` (a draft by its Date, an inbound message by its idate). */
function harness(received = new Date(NOW).toISOString()): Harness {
    const folders: string[] = [];
    const draft: WildDuckMessage = { id: 42, draft: true, date: received, metaData: { previewToken: TOKEN } };
    const inbound: WildDuckMessage = { id: 42, idate: received, date: '1999-01-01T00:00:00.000Z', metaData: withInboundPreviewMeta(undefined, { token: TOKEN, folder: EmailFolder.Review, uid: 42 }) };
    const cleanups: Harness['cleanups'] = [];
    const serve = mock((_options: PreviewServeOptions) => ({ stop: async () => undefined }));
    const script: Record<string, Partial<CommandResult>[]> = {
        'status --json': [reply(STATUS)],
        [STATUS_CMD]:    [reply(null), reply(PUBLISHED), reply(PUBLISHED)],
        [SERVE]:         [{}],
    };
    const run = mock(async (cmd: string[], _options: { timeout: number }): Promise<CommandResult> => {
        const next = script[cmd.slice(1).join(' ')]?.shift() ?? { exitCode: 99, stderr: 'unscripted' };
        return { stdout: '', stderr: '', exitCode: 0, ...next };
    });
    const email: WildDuckEmailMetadata = {
        uid:            42,
        messageId:      '<m@example.com>',
        from:           { address: 'sam@example.com' },
        to:             [{ address: 'izzy@example.com' }],
        cc:             [],
        subject:        'Hello',
        date:           new Date(NOW),
        bodyText:       'Hello',
        hasAttachments: false,
        headers:        {},
        attachments:    [],
        attachmentMeta: [],
    };
    const deps: StartDraftPreviewDeps = {
        wildDuckClient: {
            getMessage: mock(async (folder: string) => {
                folders.push(folder);
                return folder === EmailFolder.Drafts ? draft : inbound;
            }),
            getFullMessage:       mock(async () => email),
            openAttachmentStream: mock(async () => null),
        },
        serve,
        registerCleanup: (step) => {
            cleanups.push(step);
        },
        tailscale: { run, which: () => CLI, fileExists: async () => false, timeoutMs: 5000 },
    };
    return { deps, folders, serve, cleanups };
}

async function statusVia(h: Harness, path: string, init: RequestInit = {}): Promise<number> {
    const response = await h.serve.mock.calls[0][0].fetch(new Request(`http://127.0.0.1:8787${path}`, init));
    return response.status;
}

describe('the inbound preview in startDraftPreview', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date(NOW));
        mockLogger.info.mockClear();
        mockLogger.warn.mockClear();
    });

    afterEach(() => {
        jest.useRealTimers();
        mockLogger.info.mockClear();
        mockLogger.warn.mockClear();
        mockLogger.error.mockClear();
    });

    describe('inboundUrlFor', () => {
        test('builds the Review and Quarantine links under the manual base URL', async () => {
            const preview = startDraftPreview(MANUAL, harness().deps);

            expect(preview?.inboundUrlFor(EmailFolder.Review, 42, TOKEN)).toBe(`https://mac.tailnet.ts.net/i/review/42/${TOKEN}`);
            expect(preview?.inboundUrlFor(EmailFolder.Quarantine, 7, TOKEN)).toBe(`https://mac.tailnet.ts.net/i/quarantine/7/${TOKEN}`);
            expect(await preview?.ready).toBe(true);
        });

        test.each([EmailFolder.CleanInbox, EmailFolder.Drafts, EmailFolder.Sent, EmailFolder.Archive])('builds no link for %s', (folder) => {
            const preview = startDraftPreview(MANUAL, harness().deps);

            expect(preview?.inboundUrlFor(folder, 42, TOKEN)).toBeUndefined();
        });

        test('builds no link for a folder name that merely looks like one', () => {
            const preview = startDraftPreview(MANUAL, harness().deps);

            expect(preview?.inboundUrlFor('review' as EmailFolder, 42, TOKEN)).toBeUndefined();
            expect(preview?.inboundUrlFor('constructor' as EmailFolder, 42, TOKEN)).toBeUndefined();
        });

        test('builds none until the auto-mode preview is published, then links under the mount', async () => {
            const preview = startDraftPreview(AUTO, harness().deps);
            expect(preview?.inboundUrlFor(EmailFolder.Review, 42, TOKEN)).toBeUndefined();

            expect(await preview?.ready).toBe(true);

            expect(preview?.inboundUrlFor(EmailFolder.Review, 42, TOKEN)).toBe(`https://${DNS}/izzy-preview-8787/i/review/42/${TOKEN}`);
            expect(preview?.inboundUrlFor(EmailFolder.Quarantine, 42, TOKEN)).toBe(`https://${DNS}/izzy-preview-8787/i/quarantine/42/${TOKEN}`);
            expect(preview?.inboundUrlFor(EmailFolder.Drafts, 42, TOKEN)).toBeUndefined();
        });
    });

    describe('the shared server', () => {
        test('sends /i/ requests to the inbound handler and everything else to the draft handler', async () => {
            const h = harness();
            startDraftPreview(MANUAL, h.deps);

            expect(await statusVia(h, `/i/review/42/${TOKEN}`)).toBe(200);
            expect(await statusVia(h, `/d/42/${TOKEN}`)).toBe(200);
            expect(await statusVia(h, `/i/quarantine/42/${TOKEN}`)).toBe(404);

            expect(h.folders).toEqual(['Review', 'Drafts', 'Quarantine']);
        });

        test('answers 404 from the draft handler for paths outside /i/ and /d/', async () => {
            const h = harness();
            startDraftPreview(MANUAL, h.deps);

            for(const path of ['/', '/i', '/I/review/42/x', '/x/i/review/42/x', `/ii/review/42/${TOKEN}`]) {
                // eslint-disable-next-line no-await-in-loop -- one request at a time keeps the call log in order
                expect(await statusVia(h, path)).toBe(404);
            }
            expect(h.folders).toEqual([]);
        });

        test('keeps the draft handler\'s method and login checks for draft paths', async () => {
            const h = harness();
            startDraftPreview({ ...MANUAL, allowedLogins: ['craig@example.com'] }, h.deps);

            expect(await statusVia(h, `/d/42/${TOKEN}`, { method: 'POST', headers: { 'Tailscale-User-Login': 'craig@example.com' } })).toBe(405);
            expect(await statusVia(h, `/d/42/${TOKEN}`)).toBe(403);
            expect(await statusVia(h, '/nonsense', { headers: { 'Tailscale-User-Login': 'craig@example.com' } })).toBe(404);
            expect(await statusVia(h, `/d/42/${TOKEN}`, { headers: { 'Tailscale-User-Login': 'craig@example.com' } })).toBe(200);
            expect(h.folders).toEqual(['Drafts']);
        });

        test('applies the same method and login checks to inbound paths', async () => {
            const h = harness();
            startDraftPreview({ ...MANUAL, allowedLogins: ['craig@example.com'] }, h.deps);

            expect(await statusVia(h, `/i/review/42/${TOKEN}`, { method: 'POST', headers: { 'Tailscale-User-Login': 'craig@example.com' } })).toBe(405);
            expect(await statusVia(h, `/i/review/42/${TOKEN}`)).toBe(403);
            expect(await statusVia(h, `/i/review/42/${TOKEN}`, { headers: { 'Tailscale-User-Login': 'craig@example.com' } })).toBe(200);
            expect(h.folders).toEqual(['Review']);
        });

        test('routes under the manual base URL\'s path, stripped or not', async () => {
            const h = harness();
            startDraftPreview({ ...MANUAL, publicBaseUrl: 'https://mac.tailnet.ts.net/preview' }, h.deps);

            expect(await statusVia(h, `/preview/i/review/42/${TOKEN}`)).toBe(200);
            expect(await statusVia(h, `/i/review/42/${TOKEN}`)).toBe(200);
            expect(await statusVia(h, `/other/i/review/42/${TOKEN}`)).toBe(404);
            expect(h.folders).toEqual(['Review', 'Review']);
        });

        test('routes under the auto-mode mount, and admits the Mac owner only', async () => {
            const h = harness();
            await startDraftPreview(AUTO, h.deps)?.ready;
            const owner = { headers: { 'Tailscale-User-Login': 'craig@example.com' } };

            expect(await statusVia(h, `/izzy-preview-8787/i/review/42/${TOKEN}`, owner)).toBe(200);
            expect(await statusVia(h, `/i/review/42/${TOKEN}`, owner)).toBe(200);
            expect(await statusVia(h, `/i/review/42/${TOKEN}`, { headers: { 'Tailscale-User-Login': 'other@example.com' } })).toBe(403);
        });
    });

    describe('the inbound TTL', () => {
        test('is inboundTtlHours from when WildDuck received the message, whatever the Date header says', async () => {
            const fresh = harness(new Date(NOW - (168 * HOUR_MS)).toISOString());
            const stale = harness(new Date(NOW - (168 * HOUR_MS) - 1).toISOString());
            startDraftPreview(MANUAL, fresh.deps);
            startDraftPreview(MANUAL, stale.deps);

            expect(await statusVia(fresh, `/i/review/42/${TOKEN}`)).toBe(200);
            expect(await statusVia(stale, `/i/review/42/${TOKEN}`)).toBe(410);
        });

        test('follows the configured hours, apart from the draft TTL', async () => {
            const h = harness(new Date(NOW - (3 * HOUR_MS)).toISOString());
            startDraftPreview({ ...MANUAL, inboundTtlHours: 3, ttlHours: 1 }, h.deps);

            expect(await statusVia(h, `/i/review/42/${TOKEN}`)).toBe(200);
            expect(await statusVia(h, `/d/42/${TOKEN}`)).toBe(410);
        });

        test('uses the clock at the time of the request', async () => {
            const h = harness(new Date(NOW).toISOString());
            startDraftPreview({ ...MANUAL, inboundTtlHours: 1 }, h.deps);

            jest.setSystemTime(new Date(NOW + HOUR_MS));
            expect(await statusVia(h, `/i/review/42/${TOKEN}`)).toBe(200);
            jest.setSystemTime(new Date(NOW + HOUR_MS + 1));
            expect(await statusVia(h, `/i/review/42/${TOKEN}`)).toBe(410);
        });
    });
});
