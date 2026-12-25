/**
 * Text of other software (a server's answer, a program's output, a private URL, a calendar's name)
 * must not reach the log through Isambard's own errors (#276). Every case makes the error through the
 * code that throws it and reads what the real logger prints. `reader` is what a person or Izzy sees.
 */
import type { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import type { Client } from 'discord.js';
import { printedError } from '../../helpers/printed-log';
import { json, recordingFetch, status } from '../../helpers/zotero-fake';
import { mockHeicConvert, resetHeicConvertImpl } from '../../setup';
import { createChannelId } from '@/agent/types';
import { fetchUnderHostPolicy, type UrlFetchOptions } from '@/agent/zotero/url-fetch';
import { EmailFolder } from '@/config';
import { BrowserNavigateTimeoutError, readerString, readerText, TransactionRollbackFailedError, withCause, withReaderText } from '@/errors';
import { resolveCalendar, resolveServer } from '@/integrations/caldav/calendar-registry/resolve';
import type { CalendarServerEntry } from '@/integrations/caldav/calendar-registry/types';
import { CalDAVClient } from '@/integrations/caldav/client';
import { createMessageFetcher } from '@/integrations/discord/message-history/fetcher';
import { EmailClassifier } from '@/integrations/email/classifier';
import { EmailProcessor } from '@/integrations/email/email-processor';
import { openTailscaleCli } from '@/integrations/email/preview/tailscale';
import type { EmailMetadata } from '@/integrations/email/types';
import type { WildDuckClient } from '@/integrations/email/wildduck-client';
import { ArxivResolver } from '@/integrations/zotero/arxiv';
import { CrossrefResolver } from '@/integrations/zotero/crossref';
import { ZoteroRequester } from '@/integrations/zotero/request';
import type { PersonAllowlist } from '@/storage';
import { configureConnection, verifyDatabase } from '@/storage/sqlite/open';
import { convert } from '@/utils/media/converters/heic';
import { downloadVideo } from '@/utils/media/video/downloader';
import { extractMetadata, parseFfprobeOutput } from '@/utils/media/video/metadata';
import { generateSpectrogram } from '@/utils/media/video/spectrogram';
import { extractEmbeddedSubtitles } from '@/utils/media/video/subtitle-extractor';

const SECRET = 'Dear Alice, the biopsy result';

class ForeignError extends Error {
    override readonly name = 'ForeignError';
    readonly code = 'EFOREIGN';
}

const foreign = (): ForeignError => new ForeignError(SECRET);
const FOREIGN_CAUSE = { name: 'ForeignError', code: 'EFOREIGN' };

async function caught(run: () => unknown): Promise<Error> {
    try {
        await run();
    } catch (error) {
        return error as Error;
    }
    throw new Error('expected a failure');
}

const failingProgram = async () => ({ exitCode: 3, stdout: '', stderr: SECRET });

const tailscaleCli = async (run: typeof failingProgram) => openTailscaleCli({ which: () => '/ts', fileExists: async () => true, run, timeoutMs: 5 });

async function tailscaleSelf(run: typeof failingProgram): Promise<unknown> {
    const cli = await tailscaleCli(run);
    return cli.readSelf();
}

const OTHER_MOUNT = 'https://mac.example:443/izzy-preview-7777 already serves something other than this Izzy (http://127.0.0.1:7777); refusing to replace it: remove that mount (`tailscale serve status` shows it) or set EMAIL_PREVIEW_PORT to another port';

const email = { uid: 7, from: { address: 'alice@example.com' }, subject: SECRET, date: new Date(0), bodyText: SECRET, headers: { messageId: 'm' }, to: [], cc: [] } as unknown as EmailMetadata;

function emailProcessor(classify: () => Promise<unknown>, senderAllowed = false): EmailProcessor {
    return new EmailProcessor({
        allowlist:      { isAllowed: () => senderAllowed } as unknown as PersonAllowlist,
        classifier:     { classify } as unknown as EmailClassifier,
        wildDuckClient: { moveMessage: async () => { throw foreign(); } } as unknown as WildDuckClient,
    });
}

const server = (serverId: string): CalendarServerEntry => ({
    serverId,
    serverUrl:   'https://calendar.example.com',
    description: SECRET,
    username:    'u',
    password:    'p',
    calendars:   [{ calendarPath: `/${SECRET}/1`, label: SECRET }, { calendarPath: '/2', label: SECRET }],
}) as unknown as CalendarServerEntry;

const failingDatabase = {
    run:   () => undefined,
    query: () => ({
        get: () => { throw foreign(); },
        all: () => { throw foreign(); },
    }),
} as unknown as Database;

function zoteroRequester(respond: () => Response): ZoteroRequester {
    return new ZoteroRequester({ apiKey: 'k', groupId: 5, fetch: recordingFetch(respond).fetch, sleep: async () => undefined, now: () => 0 });
}
const zoteroGet = (respond: () => Response) => () => zoteroRequester(respond).request('GET', { scope: 'library', path: '/items' }, { idempotent: false });

const PRIVATE_URL = `https://files.example.com/paper.pdf?token=${encodeURIComponent(SECRET)}`;
const urlFetch = (options: Partial<UrlFetchOptions>) => () => fetchUnderHostPolicy(PRIVATE_URL, {
    policy:       {},
    accept:       'pdf',
    maxHtmlBytes: 10,
    maxPdfBytes:  10,
    ...options,
});

const urlFetchError = (outcome: string, reason: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({
    name:    'ZoteroUrlFetchError',
    code:    'ZOTERO_URL_FETCH_ERROR',
    message: `Fetching a URL ${outcome}: ${reason}`,
    context: { host: 'files.example.com', reason },
    ...more,
});

const AMBIGUOUS_WRITE = '; the write may or may not have been applied, so re-read before retrying';

interface PrivateTextCase {
    name:    string
    run:     () => unknown
    printed: Record<string, unknown>
    reader:  string
}

const cases: PrivateTextCase[] = [
    {
        name:    'a failed read of Discord messages',
        run:     () => createMessageFetcher({ channels: { fetch: async () => { throw foreign(); } } } as unknown as Client).fetchMessages({ channelId: createChannelId('123') }),
        printed: { name: 'MessageFetchError', code: 'MESSAGE_FETCH_ERROR', message: 'Failed to fetch messages from channel 123', context: { channelId: '123' }, cause: FOREIGN_CAUSE },
        reader:  `Failed to fetch messages from channel 123: ${SECRET}`,
    },
    {
        name: 'a calendar server that cannot be reached',
        run:  () => new CalDAVClient({ dependencies: { createDAVClient: async () => { throw foreign(); } } })
            .discoverCalendars('https://alice:pass@calendar.example.com/alice/', 'u', 'p'),
        printed: { name: 'CaldavAuthError', code: 'CALDAV_AUTH_ERROR', message: 'Failed to connect to CalDAV server', cause: FOREIGN_CAUSE },
        reader:  'Failed to connect to CalDAV server: https://alice:pass@calendar.example.com/alice/',
    },
    {
        name:    'a calendar server named ambiguously',
        run:     () => resolveServer([server('one'), server('two')], SECRET),
        printed: { name: 'AmbiguousCalendarMatchError', code: 'CALDAV_AMBIGUOUS_MATCH', message: 'The given name matches 2 servers. Please use the exact ID.', context: { entityType: 'server', matchCount: 2 } },
        reader:  `Multiple servers match "${SECRET}": "${SECRET}" (one), "${SECRET}" (two). Please use the exact ID.`,
    },
    {
        name:    'a calendar named ambiguously',
        run:     () => resolveCalendar(server('one'), SECRET),
        printed: { name: 'AmbiguousCalendarMatchError', code: 'CALDAV_AMBIGUOUS_MATCH', message: 'The given name matches 2 calendars. Please use the exact ID.', context: { entityType: 'calendar', matchCount: 2 } },
        reader:  `Multiple calendars match "${SECRET}": "${SECRET}" (/${SECRET}/1), "${SECRET}" (/2). Please use the exact ID.`,
    },
    {
        name:    'a database whose journal mode cannot be set',
        run:     () => configureConnection(failingDatabase, '/db'),
        printed: {
            name:    'DatabaseOpenRefusedError',
            code:    'DATABASE_OPEN_REFUSED',
            message: 'Refusing to open the database /db (wal-unavailable): setting journal_mode = WAL failed. See "When Izzy refuses to start" in docs/storage-operations.md.',
            context: { path: '/db', reason: 'wal-unavailable', detail: 'setting journal_mode = WAL failed' },
            cause:   FOREIGN_CAUSE,
        },
        reader: `Refusing to open the database /db (wal-unavailable): setting journal_mode = WAL failed: ForeignError: ${SECRET}. See "When Izzy refuses to start" in docs/storage-operations.md.`,
    },
    {
        name:    'a database check that fails to run',
        run:     () => verifyDatabase(failingDatabase, '/db'),
        printed: {
            name:    'DatabaseOpenRefusedError',
            code:    'DATABASE_OPEN_REFUSED',
            message: 'Refusing to open the database /db (quick-check-failed): PRAGMA quick_check failed. See "When Izzy refuses to start" in docs/storage-operations.md.',
            context: { path: '/db', reason: 'quick-check-failed', detail: 'PRAGMA quick_check failed' },
            cause:   FOREIGN_CAUSE,
        },
        reader: `Refusing to open the database /db (quick-check-failed): PRAGMA quick_check failed: ForeignError: ${SECRET}. See "When Izzy refuses to start" in docs/storage-operations.md.`,
    },
    {
        name:    'a database that SQLite reports as damaged',
        run:     () => verifyDatabase({ query: () => ({ all: () => [{ quick_check: SECRET }] }) } as unknown as Database, '/db'),
        printed: {
            name:    'DatabaseOpenRefusedError',
            code:    'DATABASE_OPEN_REFUSED',
            message: 'Refusing to open the database /db (quick-check-failed): PRAGMA quick_check reported damage. See "When Izzy refuses to start" in docs/storage-operations.md.',
            context: { path: '/db', reason: 'quick-check-failed', detail: 'PRAGMA quick_check reported damage' },
        },
        reader: `Refusing to open the database /db (quick-check-failed): PRAGMA quick_check reported damage: ${SECRET}. See "When Izzy refuses to start" in docs/storage-operations.md.`,
    },
    {
        name:    'a transaction that could not be rolled back',
        run:     () => { throw new TransactionRollbackFailedError(foreign(), foreign()); },
        printed: {
            name:    'TransactionRollbackFailedError',
            code:    'TRANSACTION_ROLLBACK_FAILED',
            message: 'A write transaction failed and rolling it back failed too; the cause is the transaction failure',
            context: { rollbackError: FOREIGN_CAUSE },
            cause:   FOREIGN_CAUSE,
        },
        reader: `A write transaction failed (ForeignError: ${SECRET}) and rolling it back failed too (ForeignError: ${SECRET}); the cause is the transaction failure`,
    },
    {
        name:    'a page that did not load in time',
        run:     () => { throw new BrowserNavigateTimeoutError(PRIVATE_URL, 3); },
        printed: { name: 'BrowserNavigateTimeoutError', code: 'BROWSER_NAVIGATE_TIMEOUT', message: 'navigate() timed out after 3 attempts; view closed, next call will lazy-reinit', context: { host: 'files.example.com', attempts: 3 } },
        reader:  `navigate(${PRIVATE_URL}) timed out after 3 attempts; view closed, next call will lazy-reinit`,
    },
    {
        name:    'an email that the classifier service refuses',
        run:     () => new EmailClassifier({ generateText: async () => { throw foreign(); } }).classify(email),
        printed: { name: 'ClassifierError', code: 'CLASSIFIER_ERROR', message: 'Classification API call failed', cause: FOREIGN_CAUSE },
        reader:  'Classification API call failed',
    },
    {
        name:    'an email that could not be classified',
        run:     () => emailProcessor(async () => { throw foreign(); }).processEmail(email),
        printed: { name: 'EmailProcessingError', code: 'EMAIL_PROCESSING_ERROR', message: 'Classification failed (uid=7)', context: { uid: 7 }, cause: FOREIGN_CAUSE },
        reader:  'Classification failed (uid=7)',
    },
    {
        name:    'an email of an allowed sender that could not be moved',
        run:     () => emailProcessor(async () => undefined, true).processEmail({ ...email, verificationResults: { spf: 'example.com', dkim: 'example.com' } }),
        printed: { name: 'EmailProcessingError', code: 'EMAIL_PROCESSING_ERROR', message: 'Failed to move allowlist-bypassed email (uid=7)', context: { uid: 7 }, cause: FOREIGN_CAUSE },
        reader:  'Failed to move allowlist-bypassed email (uid=7)',
    },
    {
        name:    'a classified email that could not be moved',
        run:     () => emailProcessor(async () => ({ verdict: 'safe', confidence: 1, reason: SECRET })).processEmail(email),
        printed: { name: 'EmailProcessingError', code: 'EMAIL_PROCESSING_ERROR', message: `Failed to move email (uid=7, destination=${EmailFolder.CleanInbox})`, context: { uid: 7, destination: EmailFolder.CleanInbox }, cause: FOREIGN_CAUSE },
        reader:  `Failed to move email (uid=7, destination=${EmailFolder.CleanInbox})`,
    },
    {
        name:    'a Tailscale command that failed',
        run:     () => tailscaleSelf(failingProgram),
        printed: { name: 'EmailPreviewError', code: 'EMAIL_PREVIEW_ERROR', message: '`tailscale status --json` failed (exit 3); run it by hand to see why' },
        reader:  '`tailscale status --json` failed (exit 3); run it by hand to see why',
    },
    {
        name:    'a Tailscale command that did not finish',
        run:     () => tailscaleSelf(async () => { throw foreign(); }),
        printed: { name: 'EmailPreviewError', code: 'EMAIL_PREVIEW_ERROR', message: '`tailscale status --json` did not finish', cause: FOREIGN_CAUSE },
        reader:  '`tailscale status --json` did not finish',
    },
    {
        name:    'Tailscale in a state that it names itself',
        run:     () => tailscaleSelf(async () => ({ exitCode: 0, stdout: JSON.stringify({ BackendState: SECRET }), stderr: '' })),
        printed: { name: 'EmailPreviewError', code: 'EMAIL_PREVIEW_ERROR', message: 'Tailscale is not connected on this Mac; open Tailscale and sign in' },
        reader:  'Tailscale is not connected on this Mac; open Tailscale and sign in',
    },
    {
        name: 'a preview path that serves something else',
        run:  async () => {
            const Web = { 'mac.example:443': { Handlers: { '/izzy-preview-7777': { Proxy: `http://127.0.0.1:7777/${SECRET}` } } } };
            const cli = await tailscaleCli(async () => ({ exitCode: 0, stdout: JSON.stringify({ Web }), stderr: '' }));
            return cli.preflight('mac.example', 7777);
        },
        printed: { name: 'EmailPreviewError', code: 'EMAIL_PREVIEW_ERROR', message: OTHER_MOUNT },
        reader:  OTHER_MOUNT,
    },
    {
        name:    'a spectrogram that ffmpeg could not make',
        run:     () => generateSpectrogram('/v', async () => ({ exitCode: 3, stdout: Buffer.alloc(0), stderr: SECRET })),
        printed: { name: 'MediaProcessingError', code: 'MEDIA_PROCESSING_ERROR', message: 'Spectrogram generation failed with exit code 3', context: { operation: 'ffmpeg-spectrogram' } },
        reader:  `Spectrogram generation failed with exit code 3: ${SECRET}`,
    },
    {
        name:    'subtitles that ffmpeg could not read',
        run:     () => extractEmbeddedSubtitles('/v', 0, failingProgram),
        printed: { name: 'MediaProcessingError', code: 'MEDIA_PROCESSING_ERROR', message: 'Subtitle extraction failed with exit code 3', context: { operation: 'ffmpeg-subtitle' } },
        reader:  `Subtitle extraction failed with exit code 3: ${SECRET}`,
    },
    {
        name:    'a stream that ffmpeg could not download',
        run:     () => downloadVideo(`https://video.example.com/a.m3u8?token=${SECRET}`, '/out', failingProgram),
        printed: { name: 'MediaProcessingError', code: 'MEDIA_PROCESSING_ERROR', message: 'HLS download failed with exit code 3', context: { operation: 'ffmpeg-hls' } },
        reader:  `HLS download failed with exit code 3: ${SECRET}`,
    },
    {
        name:    'a video that ffprobe could not read',
        run:     () => extractMetadata('/v', failingProgram),
        printed: { name: 'MediaProcessingError', code: 'MEDIA_PROCESSING_ERROR', message: 'ffprobe failed with exit code 3', context: { operation: 'ffprobe' } },
        reader:  `ffprobe failed with exit code 3: ${SECRET}`,
    },
    {
        name:    'an answer of ffprobe that is not JSON',
        run:     () => parseFfprobeOutput(SECRET),
        printed: { name: 'MediaProcessingError', code: 'MEDIA_PROCESSING_ERROR', message: 'Failed to parse ffprobe output', context: { operation: 'ffprobe' }, cause: { name: 'SyntaxError' } },
        reader:  `Failed to parse ffprobe output: ${SECRET}`,
    },
    {
        name: 'an image that could not be converted',
        run:  () => {
            mockHeicConvert.mockRejectedValueOnce(foreign());
            return convert(Buffer.from('x'), 'image/heic');
        },
        printed: { name: 'MediaProcessingError', code: 'MEDIA_PROCESSING_ERROR', message: 'HEIC conversion failed', context: { operation: 'heic-convert' }, cause: FOREIGN_CAUSE },
        reader:  `HEIC conversion failed: ${SECRET}`,
    },
    {
        name:    'a Zotero request that got no answer',
        run:     zoteroGet(() => { throw foreign(); }),
        printed: { name: 'ZoteroServerError', code: 'ZOTERO_SERVER_ERROR', message: `Zotero request to /items failed${AMBIGUOUS_WRITE}`, context: { idempotent: false, path: '/items' }, cause: FOREIGN_CAUSE },
        reader:  `Zotero request to /items failed: ${SECRET}${AMBIGUOUS_WRITE}`,
    },
    {
        name:    'a Zotero request without access',
        run:     zoteroGet(() => status(403, SECRET)),
        printed: { name: 'ZoteroAuthError', code: 'ZOTERO_AUTH_ERROR', message: 'Zotero refused access to /items (HTTP 403): the API key is invalid or cannot reach group 5.', context: { status: 403, path: '/items' } },
        reader:  `Zotero refused access to /items (HTTP 403): the API key is invalid or cannot reach group 5. ${SECRET}`,
    },
    {
        name:    'a Zotero version conflict',
        run:     zoteroGet(() => status(412, SECRET)),
        printed: { name: 'ZoteroVersionConflictError', code: 'ZOTERO_VERSION_CONFLICT', message: 'Zotero rejected a version precondition on /items (HTTP 412)', context: { path: '/items' } },
        reader:  `Zotero rejected a version precondition on /items (HTTP 412): ${SECRET}`,
    },
    {
        name:    'a Zotero server error',
        run:     zoteroGet(() => status(500, SECRET)),
        printed: { name: 'ZoteroServerError', code: 'ZOTERO_SERVER_ERROR', message: `Zotero server error on /items (HTTP 500)${AMBIGUOUS_WRITE}`, context: { status: 500, idempotent: false, path: '/items' } },
        reader:  `Zotero server error on /items (HTTP 500): ${SECRET}${AMBIGUOUS_WRITE}`,
    },
    {
        name:    'a rejected Zotero request',
        run:     zoteroGet(() => status(400, SECRET)),
        printed: { name: 'ZoteroError', code: 'ZOTERO_ERROR', message: 'Zotero rejected the request to /items (HTTP 400)', context: { status: 400, path: '/items' } },
        reader:  `Zotero rejected the request to /items (HTTP 400): ${SECRET}`,
    },
    {
        name:    'a Crossref lookup that got no answer',
        run:     () => new CrossrefResolver({ fetch: async () => { throw foreign(); } }).lookupDois(['10.1/x']),
        printed: { name: 'ZoteroMetadataError', code: 'ZOTERO_METADATA_ERROR', message: 'Crossref lookup failed', context: { source: 'crossref' }, cause: FOREIGN_CAUSE },
        reader:  `Crossref lookup failed: ${SECRET}`,
    },
    {
        name:    'a request that Crossref rejected',
        run:     () => new CrossrefResolver({ fetch: async () => json({ status: 'failed', message: [{ message: SECRET }] }) }).lookupDois(['10.1/x']),
        printed: { name: 'ZoteroMetadataError', code: 'ZOTERO_METADATA_ERROR', message: 'Crossref rejected the request', context: { source: 'crossref', status: 200, reason: 'request rejected' } },
        reader:  `Crossref rejected the request: ${SECRET}`,
    },
    {
        name:    'an arXiv lookup that got no answer',
        run:     () => new ArxivResolver({ fetch: async () => { throw foreign(); }, sleep: async () => undefined, now: () => 0 }).lookupIds(['1706.03762']),
        printed: { name: 'ZoteroMetadataError', code: 'ZOTERO_METADATA_ERROR', message: 'arXiv lookup failed: the export API and the abs page for 1706.03762 did not give an answer', context: { source: 'arxiv' }, cause: FOREIGN_CAUSE },
        reader:  `arXiv lookup failed: export API ${SECRET}; abs page for 1706.03762 ${SECRET}`,
    },
    {
        name:    'a file whose host has no address',
        run:     urlFetch({ resolve: async () => { throw foreign(); } }),
        printed: urlFetchError('failed', 'could not resolve the host', { cause: FOREIGN_CAUSE }),
        reader:  `Fetching ${PRIVATE_URL} failed: could not resolve the host (${SECRET})`,
    },
    {
        name:    'a file whose host is refused',
        run:     urlFetch({ resolve: async () => [{ address: '10.0.0.1', family: 4 }] }),
        printed: urlFetchError('was refused', 'resolves to a blocked address'),
        reader:  `Fetching ${PRIVATE_URL} was refused: resolves to a blocked address (IP address 10.0.0.1 is in a blocked range (loopback/private/link-local))`,
    },
];

describe('the log and the text of other software', () => {
    afterEach(() => {
        resetHeicConvertImpl();
    });

    test.each(cases)('$name is logged without it, and the reader gets it', async ({ run, printed, reader }) => {
        const error = await caught(run);

        expect(printedError(error)).toEqual(printed);
        expect(readerText(error)).toBe(reader);
    });

    const full = withReaderText(new Error('own words'), 'the full answer');
    async function refuse(): Promise<never> {
        throw full;
    }

    test.each<[string, () => unknown, string]>([
        ['a Zotero request', zoteroGet(() => { throw full; }), `Zotero request to /items failed: the full answer${AMBIGUOUS_WRITE}`],
        ['a Crossref lookup', () => new CrossrefResolver({ fetch: refuse }).lookupDois(['10.1/x']), 'Crossref lookup failed: the full answer'],
        ['an arXiv lookup', () => new ArxivResolver({ fetch: refuse, sleep: async () => undefined, now: () => 0 }).lookupIds(['1706.03762']), 'arXiv lookup failed: export API the full answer; abs page for 1706.03762 the full answer'],
        ['the address of a host', urlFetch({ resolve: refuse }), `Fetching ${PRIVATE_URL} failed: could not resolve the host (the full answer)`],
    ])('the reader of a failure of %s gets the fuller text of its cause', async (_name, run, reader) => {
        expect(readerText(await caught(run))).toBe(reader);
    });

    test('no case can pass because the text is missing altogether', () => {
        expect(JSON.stringify(cases.map(({ printed }) => printed))).not.toContain(SECRET);
    });
});

describe('readerText', () => {
    test('is the message of an error without a fuller text, and the text of any other value', () => {
        expect(readerText(new Error('plain'))).toBe('plain');
        expect(readerText('only words')).toBe('only words');
        expect(readerText(undefined)).toBe('undefined');
    });

    test('is the fuller text that was given to that error only', () => {
        const error = new Error('short');

        expect(withReaderText(error, 'long')).toBe(error);
        expect(readerText(error)).toBe('long');
        expect(readerText(new Error('short'))).toBe('short');
        expect(error.message).toBe('short');
        expect(Object.keys(error)).toEqual([]);
    });

    test('an empty fuller text counts', () => {
        expect(readerText(withReaderText(new Error('short'), ''))).toBe('');
        expect(readerString(withReaderText(new Error('short'), ''))).toBe('Error: ');
    });
});

describe('readerString', () => {
    test('is what String() gives when there is no fuller text', () => {
        expect(readerString(new TypeError('plain'))).toBe('TypeError: plain');
        expect(readerString('only words')).toBe('only words');
        expect(readerString(undefined)).toBe('undefined');
    });

    test('puts the name before a fuller text', () => {
        expect(readerString(withReaderText(new TypeError('short'), 'long'))).toBe('TypeError: long');
    });
});

test('withCause records the cause on the error itself', () => {
    const error = new Error('own words');
    const cause = foreign();

    expect(withCause(error, cause)).toBe(error);
    expect(error.cause).toBe(cause);
});
