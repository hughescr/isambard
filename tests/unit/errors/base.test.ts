import { describe, test, expect, spyOn } from 'bun:test';
import * as errors from '@/errors';
import { IsambardError } from '@/errors/base';

const CONTEXT = { key: 'value', num: 42 };

type AnyErrorClass = abstract new (...args: never[]) => Error;

/**
 * Every class that `@/errors` exports: its name, its parent, an example, and what the example says.
 * The names are written out, because the log and texts that Izzy reads show them.
 */
const CLASSES: [name: string, parent: AnyErrorClass, make: () => IsambardError, message: string, context: unknown][] = [
    ['IsambardError', Error, () => new errors.IsambardError('m', CONTEXT), 'm', CONTEXT],
    ['InvariantViolationError', errors.IsambardError, () => new errors.InvariantViolationError('loadTask', 'missing task id'), 'Invariant violated in loadTask: missing task id', { location: 'loadTask', invariant: 'missing task id' }],
    ['ShutdownError', errors.IsambardError, () => new errors.ShutdownError('m', CONTEXT), 'm', CONTEXT],
    ['SessionError', errors.IsambardError, () => new errors.SessionError('m', CONTEXT), 'm', CONTEXT],
    ['ConfigValidationError', errors.IsambardError, () => new errors.ConfigValidationError('Config validation failed', [{ path: 'app.port', message: 'Expected number' }]), 'Config validation failed: [{"path":"app.port","message":"Expected number"}]', { validationErrors: [{ path: 'app.port', message: 'Expected number' }] }],
    ['PathSecurityError', errors.IsambardError, () => new errors.PathSecurityError('m', '/path', 'is_symlink'), 'm', { path: '/path', reason: 'is_symlink' }],
    ['MediaProcessingError', errors.IsambardError, () => new errors.MediaProcessingError('m', 'ffprobe'), 'm', { operation: 'ffprobe' }],

    ['StorageError', errors.IsambardError, () => new errors.StorageError('m', CONTEXT), 'm', CONTEXT],
    ['ItemNotFoundError', errors.StorageError, () => new errors.ItemNotFoundError('item-123'), 'Item not found: item-123', { itemId: 'item-123' }],
    ['ValidationError', errors.StorageError, () => new errors.ValidationError([{ path: 'id', message: 'invalid' }]), 'Validation failed: [{"path":"id","message":"invalid"}]', { issues: [{ path: 'id', message: 'invalid' }] }],
    ['ContactNotFoundError', errors.StorageError, () => new errors.ContactNotFoundError('alice-smith'), 'Contact not found: alice-smith', { personId: 'alice-smith' }],
    ['ContactLastIdentifierError', errors.StorageError, () => new errors.ContactLastIdentifierError('alice-smith'), 'Cannot remove last identifier from contact: alice-smith', { personId: 'alice-smith' }],
    ['ContactNoIdentifiersError', errors.StorageError, () => new errors.ContactNoIdentifiersError('alice-smith'), 'Contact "alice-smith" must have at least one identifier', { personId: 'alice-smith' }],
    ['DatabaseOpenRefusedError', errors.StorageError, () => new errors.DatabaseOpenRefusedError('/db', 'missing-file', 'no file'), 'Refusing to open the database /db (missing-file): no file.', { path: '/db', reason: 'missing-file', detail: 'no file' }],
    ['TransactionRollbackFailedError', errors.StorageError, () => new errors.TransactionRollbackFailedError('a', 'b'), 'A write transaction failed and rolling it back failed too; the cause is the transaction failure', { rollbackError: '[non-Error string]' }],
    ['ColumnDecryptionError', errors.StorageError, () => new errors.ColumnDecryptionError({ table: 'accounts', column: 'token', row: ['alice', '1'] }), 'The value stored in accounts.token cannot be decrypted with the configured key', { table: 'accounts', column: 'token', row: ['alice', '1'] }],
    ['IdentityUnreadableError', errors.StorageError, () => new errors.IdentityUnreadableError(new RangeError('private')), 'Izzy\'s identity could not be read in two attempts, so no session can open with it: RangeError', undefined],
    ['VectorIndexError', errors.StorageError, () => new errors.VectorIndexError('m', CONTEXT), 'm', CONTEXT],

    ['DiscordError', errors.IsambardError, () => new errors.DiscordError('m', CONTEXT), 'm', CONTEXT],
    ['ChannelNotFoundByIdError', errors.DiscordError, () => new errors.ChannelNotFoundByIdError('123'), 'Discord channel not found: 123', { channelId: '123' }],
    ['ChannelNotAccessibleError', errors.DiscordError, () => new errors.ChannelNotAccessibleError('123'), 'Discord channel not accessible: 123', { channelId: '123' }],
    ['ResponseUnavailableError', errors.DiscordError, () => new errors.ResponseUnavailableError(), 'Discord response unavailable', undefined],
    ['MessageFetchError', errors.DiscordError, () => new errors.MessageFetchError('123', 'timeout'), 'Failed to fetch messages from channel 123', { channelId: '123' }],
    ['InvalidSnowflakeError', errors.DiscordError, () => new errors.InvalidSnowflakeError('x'), 'Invalid Discord snowflake: x', { snowflake: 'x' }],
    ['InvalidDeliveryTokenError', errors.DiscordError, () => new errors.InvalidDeliveryTokenError('!'), 'Delivery token contains unsupported character: !', { character: '!' }],
    ['ChannelRegistryError', errors.DiscordError, () => new errors.ChannelRegistryError('m', CONTEXT), 'm', CONTEXT],
    ['ChannelNotFoundByNameError', errors.ChannelRegistryError, () => new errors.ChannelNotFoundByNameError('general'), 'Channel not found: general', { channelName: 'general' }],
    ['HomeServerNotReadyError', errors.ChannelRegistryError, () => new errors.HomeServerNotReadyError('general'), 'Discord has not sent the home server yet, so the name #general can mean a wrong channel: give the channel ID instead', { channelName: 'general' }],
    ['WellKnownChannelNotFoundError', errors.ChannelRegistryError, () => new errors.WellKnownChannelNotFoundError('general'), 'Required well-known channel not found: general', { channelType: 'general' }],

    ['BrowserError', errors.IsambardError, () => new errors.BrowserError('m', CONTEXT), 'm', CONTEXT],
    ['BrowserNavigateTimeoutError', errors.BrowserError, () => new errors.BrowserNavigateTimeoutError('https://example.org/a', 3), 'navigate() timed out after 3 attempts; view closed, next call will lazy-reinit', { host: 'example.org', attempts: 3 }],

    ['EmailError', errors.IsambardError, () => new errors.EmailError('m', CONTEXT), 'm', CONTEXT],
    ['ClassifierError', errors.EmailError, () => new errors.ClassifierError('m', CONTEXT), 'm', CONTEXT],
    ['EmailProcessingError', errors.EmailError, () => new errors.EmailProcessingError('m', CONTEXT), 'm', CONTEXT],
    ['ApprovedDraftChangedError', errors.EmailError, () => new errors.ApprovedDraftChangedError('m'), 'm', undefined],
    ['EmailPreviewError', errors.EmailError, () => new errors.EmailPreviewError('m'), 'm', undefined],
    ['WildDuckError', errors.EmailError, () => new errors.WildDuckError('m', { status: 503, kind: 'http' }), 'm', { status: 503, kind: 'http' }],
    ['WildDuckAuthError', errors.WildDuckError, () => new errors.WildDuckAuthError('m', { kind: 'auth' }), 'm', { kind: 'auth' }],

    ['BskyError', errors.IsambardError, () => new errors.BskyError('m', CONTEXT), 'm', CONTEXT],
    ['BskyAuthError', errors.BskyError, () => new errors.BskyAuthError('m', CONTEXT), 'm', CONTEXT],
    ['BskyRateLimitError', errors.BskyError, () => new errors.BskyRateLimitError('m', CONTEXT), 'm', CONTEXT],
    ['BskyValidationError', errors.BskyError, () => new errors.BskyValidationError('m', CONTEXT), 'm', CONTEXT],

    ['CaldavError', errors.IsambardError, () => new errors.CaldavError('m', CONTEXT), 'm', CONTEXT],
    ['CaldavAuthError', errors.CaldavError, () => new errors.CaldavAuthError('m', CONTEXT), 'm', CONTEXT],
    ['CaldavTimeoutError', errors.CaldavError, () => new errors.CaldavTimeoutError('m', CONTEXT), 'm', CONTEXT],
    ['AmbiguousCalendarMatchError', errors.CaldavError, () => new errors.AmbiguousCalendarMatchError('server', 'apple', [{ id: '1', label: 'Apple' }]), 'The given name matches 1 servers. Please use the exact ID.', { entityType: 'server', matchCount: 1 }],

    ['ZoteroError', errors.IsambardError, () => new errors.ZoteroError('m', CONTEXT), 'm', CONTEXT],
    ['ZoteroAuthError', errors.ZoteroError, () => new errors.ZoteroAuthError('m', { status: 403 }), 'm', { status: 403 }],
    ['ZoteroNotFoundError', errors.ZoteroError, () => new errors.ZoteroNotFoundError('m', { path: '/items/X' }), 'm', { path: '/items/X' }],
    ['ZoteroVersionConflictError', errors.ZoteroError, () => new errors.ZoteroVersionConflictError('m', { currentVersion: 7 }), 'm', { currentVersion: 7 }],
    ['ZoteroRateLimitError', errors.ZoteroError, () => new errors.ZoteroRateLimitError('m', { retryAfterMs: 5000, overBudget: false }), 'm', { retryAfterMs: 5000, overBudget: false }],
    ['ZoteroServerError', errors.ZoteroError, () => new errors.ZoteroServerError('m', { status: 502, idempotent: true }), 'm', { status: 502, idempotent: true }],
    ['ZoteroQuotaError', errors.ZoteroError, () => new errors.ZoteroQuotaError('m', { status: 413 }), 'm', { status: 413 }],
    ['ZoteroFileError', errors.ZoteroError, () => new errors.ZoteroFileError('m', { reason: 'too_large', limit: 10 }), 'm', { reason: 'too_large', limit: 10 }],
    ['ZoteroUrlFetchError', errors.ZoteroError, () => new errors.ZoteroUrlFetchError('m', { host: 'x.test', reason: 'blocked' }), 'm', { host: 'x.test', reason: 'blocked' }],
    ['ZoteroMetadataError', errors.ZoteroError, () => new errors.ZoteroMetadataError('m', { source: 'crossref', status: 500 }), 'm', { source: 'crossref', status: 500 }],

    ['MemoryVecError', errors.IsambardError, () => new errors.MemoryVecError('m', CONTEXT), 'm', CONTEXT],
    ['ModelFileNotFoundError', errors.MemoryVecError, () => new errors.ModelFileNotFoundError('/m.gguf', '0.6b', 'Q8_0'), 'Model file not found: /m.gguf\nRun `tools/generate-embedding-gguf.sh 0.6b Q8_0` to generate it.', { modelPath: '/m.gguf', slug: '0.6b', quant: 'Q8_0' }],
    ['IncompatibleLlamaCppError', errors.MemoryVecError, () => new errors.IncompatibleLlamaCppError({ repo: 'someone/llama.cpp-fork', release: 'b8390' }, { repo: 'ggml-org/llama.cpp', minimumBuild: 8950, minimumRelease: 'v0.1.0' }),
        'node-llama-cpp loaded llama.cpp release "b8390" from someone/llama.cpp-fork, which is not known to carry the Qwen3 non-causal embedding fix: need ggml-org/llama.cpp build ≥ b8950 or release ≥ v0.1.0.\n'
        + 'If a llama.cpp source download is overriding the prebuilt binaries, clear it:\n  bunx node-llama-cpp source clear\nOtherwise upgrade node-llama-cpp.',
        { repo: 'someone/llama.cpp-fork', release: 'b8390', requiredRepo: 'ggml-org/llama.cpp', minimumBuild: 8950, minimumRelease: 'v0.1.0' }],
    ['EmbedderClosedError', errors.MemoryVecError, () => new errors.EmbedderClosedError(), 'Embedder has been closed. Create a new Embedder with loadEmbedder().', undefined],
];

describe('the error classes', () => {
    test('are all in the table', () => {
        const exported = Object.entries(errors).filter(([, value]) => value === IsambardError || value.prototype instanceof IsambardError);

        expect(exported.map(([name]) => name).toSorted((a, b) => a.localeCompare(b))).toEqual(CLASSES.map(([name]) => name).toSorted((a, b) => a.localeCompare(b)));
    });

    test.each(CLASSES)('%s has its own name, its parent, its message, its context and no code', (name, parent, make, message, context) => {
        const error = make();

        expect(error.name).toBe(name);
        expect(error.constructor).toBe(errors[name as keyof typeof errors]);
        expect(Object.getPrototypeOf(error.constructor)).toBe(parent);
        expect(error.message).toBe(message);
        expect(error.context).toEqual(context as Record<string, unknown>);
        expect(error.stack?.startsWith(`${name}: ${message}\n`)).toBe(true);
        expect('code' in error).toBe(false);
    });
});

describe('IsambardError', () => {
    test('defines the context as an own field, also when there is none', () => {
        expect(Object.getOwnPropertyDescriptor(new IsambardError('test'), 'context')).toMatchObject({
            value: undefined, writable: true, enumerable: true, configurable: true,
        });
    });

    test('takes the cause from the normal error options, and has none without them', () => {
        const cause = new RangeError('behind it');

        expect(new IsambardError('test', undefined, { cause }).cause).toBe(cause);
        expect(Object.hasOwn(new IsambardError('test'), 'cause')).toBe(false);
    });
});

describe('Error.captureStackTrace handling', () => {
    test('leaves the constructors of the class out of the stack', () => {
        const spy = spyOn(Error, 'captureStackTrace');
        try {
            const error = new errors.BskyAuthError('test');
            expect(spy).toHaveBeenCalledWith(error, errors.BskyAuthError);
        } finally {
            spy.mockRestore();
        }
    });

    test('should handle missing captureStackTrace gracefully', () => {
        const descriptor = Object.getOwnPropertyDescriptor(Error, 'captureStackTrace');
        Object.defineProperty(Error, 'captureStackTrace', {
            value:        undefined,
            writable:     true,
            configurable: true,
        });

        try {
            const error = new IsambardError('test without capture');
            expect(error.message).toBe('test without capture');
            expect(error.name).toBe('IsambardError');
            expect(error.stack).toContain('test without capture');
        } finally {
            if(descriptor) {
                Object.defineProperty(Error, 'captureStackTrace', descriptor);
            } else {
                Reflect.deleteProperty(Error, 'captureStackTrace');
            }
        }
    });
});
