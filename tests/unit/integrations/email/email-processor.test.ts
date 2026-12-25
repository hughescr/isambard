import { describe, test, expect, beforeEach, mock } from 'bun:test';
import { mockLogger } from '../../../setup';
import { EmailFolder } from '@/config';
import { EmailProcessingError } from '@/errors';
import type { EmailClassifier } from '@/integrations/email/classifier';
import { EmailProcessor, type EmailStep } from '@/integrations/email/email-processor';
import type { EmailMetadata, ClassifierVerdict } from '@/integrations/email/types';
import type { WildDuckClient } from '@/integrations/email/wildduck-client';
import type { PersonAllowlist } from '@/storage';

// ---------------------------------------------------------------------------
// Test fixture helpers
// ---------------------------------------------------------------------------

/** The EmailProcessingError with which `processing` fails. */
async function rejection(processing: Promise<unknown>): Promise<EmailProcessingError> {
    const error = await processing.catch((err: unknown) => err);
    expect(error).toBeInstanceOf(EmailProcessingError);
    return error as EmailProcessingError;
}

/** Lets promise callbacks that are already due run. */
async function flush(remaining = 20): Promise<void> {
    await Promise.resolve();
    if(remaining > 1) {
        await flush(remaining - 1);
    }
}

function makeEmail(overrides: Partial<EmailMetadata> = {}): EmailMetadata {
    return {
        uid:      42,
        from:     { name: 'Alice', address: 'alice@example.com' },
        to:       [{ name: 'Bob', address: 'bob@rungie.com' }],
        cc:       [],
        subject:  'Hello there',
        date:     new Date('2024-01-15T10:00:00Z'),
        bodyText: 'This is a normal email body.',
        headers:  {
            messageId:    '<test-123@example.com>',
            xRspamdScore: '1.2',
        },
        verificationResults: {
            spf:  'example.com',
            dkim: 'example.com',
        },
        ...overrides,
    };
}

function makeVerdict(
    verdict: ClassifierVerdict['verdict'],
    overrides: Partial<Pick<ClassifierVerdict, 'confidence' | 'reason'>> = {}
): ClassifierVerdict {
    const fields = {
        confidence: overrides.confidence ?? 0.9,
        reason:     overrides.reason ?? 'Test reason',
    };

    if(verdict === 'spam' || verdict === 'unsafe') {
        return { verdict, ...fields };
    }
    return { verdict, ...fields };
}

// ---------------------------------------------------------------------------
// Mock factories
// ---------------------------------------------------------------------------

function makeAllowlist(isAllowed: boolean): PersonAllowlist {
    return { isAllowed: mock((_platform: string, _value: string) => isAllowed) } as unknown as PersonAllowlist;
}

function makeClassifier(verdict: ClassifierVerdict | Error): EmailClassifier {
    if(verdict instanceof Error) {
        const err = verdict;
        return { classify: mock(async () => {
            throw err;
        }) } as unknown as EmailClassifier;
    }
    return { classify: mock(async () => verdict) } as unknown as EmailClassifier;
}

/**
 * Default moveMessage mock echoes the source uid back as the destination uid (as a real move
 * often does), so existing assertions keyed on the fixture's uid=42 keep working. Tests that
 * specifically cover the destination-uid behaviour (WildDuck assigning a *different* uid in the
 * destination mailbox — the #<uid-staleness> bug) override this with a distinct value.
 */
function makeImap(): { conn: WildDuckClient, moveMessage: ReturnType<typeof mock> } {
    const moveMessage = mock(async (_sourceMailbox: string, uid: number, _destMailbox: string) => uid);
    return {
        conn: { moveMessage } as unknown as WildDuckClient,
        moveMessage,
    };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('EmailProcessor', () => {
    beforeEach(() => {
        mockLogger.info.mockClear();
        mockLogger.error.mockClear();
        mockLogger.warn.mockClear();
    });

    describe('allowlist bypass path', () => {
        test('sender on allowlist + SPF pass → CleanInbox, no classifier', async () => {
            const email      = makeEmail();
            const classifier = makeClassifier(makeVerdict('safe'));
            const { conn, moveMessage } = makeImap();

            const processor = new EmailProcessor({
                allowlist:      makeAllowlist(true),
                classifier,
                wildDuckClient: conn,
            });

            const result = await processor.processEmail(email);

            expect(result.verdict).toBeNull();
            expect(result.destinationFolder).toBe(EmailFolder.CleanInbox);
            expect(result.allowlistBypassed).toBe(true);
            expect(moveMessage).toHaveBeenCalledWith(EmailFolder.Inbox, 42, EmailFolder.CleanInbox);
            expect(classifier.classify).not.toHaveBeenCalled();
        });

        test('sender on allowlist + DKIM pass (no SPF) → CleanInbox bypass', async () => {
            const email = makeEmail({
                verificationResults: { dkim: 'example.com' },
            });
            const classifier = makeClassifier(makeVerdict('safe'));
            const { conn, moveMessage } = makeImap();

            const processor = new EmailProcessor({
                allowlist:      makeAllowlist(true),
                classifier,
                wildDuckClient: conn,
            });

            const result = await processor.processEmail(email);

            expect(result.verdict).toBeNull();
            expect(result.destinationFolder).toBe(EmailFolder.CleanInbox);
            expect(result.allowlistBypassed).toBe(true);
            expect(moveMessage).toHaveBeenCalledWith(EmailFolder.Inbox, 42, EmailFolder.CleanInbox);
            expect(classifier.classify).not.toHaveBeenCalled();
        });

        test('sender on allowlist + SPF pass (no DKIM) → CleanInbox bypass', async () => {
            const email = makeEmail({
                verificationResults: { spf: 'example.com', dkim: false },
            });
            const classifier = makeClassifier(makeVerdict('safe'));
            const { conn, moveMessage } = makeImap();

            const processor = new EmailProcessor({
                allowlist:      makeAllowlist(true),
                classifier,
                wildDuckClient: conn,
            });

            const result = await processor.processEmail(email);

            expect(result.verdict).toBeNull();
            expect(result.destinationFolder).toBe(EmailFolder.CleanInbox);
            expect(result.allowlistBypassed).toBe(true);
            expect(moveMessage).toHaveBeenCalledWith(EmailFolder.Inbox, 42, EmailFolder.CleanInbox);
            expect(classifier.classify).not.toHaveBeenCalled();
        });

        test('sender on allowlist but no auth pass → falls through to classifier', async () => {
            const email = makeEmail({
                verificationResults: { spf: false, dkim: false },
            });
            const classifier = makeClassifier(makeVerdict('safe'));
            const { conn, moveMessage } = makeImap();

            const processor = new EmailProcessor({
                allowlist:      makeAllowlist(true),
                classifier,
                wildDuckClient: conn,
            });

            const result = await processor.processEmail(email);

            expect(result.allowlistBypassed).toBe(false);
            expect(classifier.classify).toHaveBeenCalledTimes(1);
            // safe → CleanInbox
            expect(result.destinationFolder).toBe(EmailFolder.CleanInbox);
            expect(moveMessage).toHaveBeenCalledWith(EmailFolder.Inbox, 42, EmailFolder.CleanInbox);
        });

        test('logs the numeric classifier confidence', async () => {
            const email      = makeEmail();
            const verdict    = makeVerdict('safe', { confidence: 0.42 });
            const classifier = makeClassifier(verdict);
            const { conn }   = makeImap();
            const processor = new EmailProcessor({
                allowlist:      makeAllowlist(false),
                classifier,
                wildDuckClient: conn,
            });

            await processor.processEmail(email);

            expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({
                verdict:    'safe',
                confidence: 0.42,
            }));
        });

        test('sender on allowlist with no verificationResults → falls through to classifier', async () => {
            const email = makeEmail({ verificationResults: undefined });
            const classifier = makeClassifier(makeVerdict('spam'));
            const { conn, moveMessage } = makeImap();

            const processor = new EmailProcessor({
                allowlist:      makeAllowlist(true),
                classifier,
                wildDuckClient: conn,
            });

            const result = await processor.processEmail(email);

            expect(result.allowlistBypassed).toBe(false);
            expect(classifier.classify).toHaveBeenCalledTimes(1);
            expect(result.destinationFolder).toBe(EmailFolder.Junk);
            expect(moveMessage).toHaveBeenCalledWith(EmailFolder.Inbox, 42, EmailFolder.Junk);
        });

        test('sender on allowlist + auth failed → onAuthFailed callback invoked', async () => {
            const email      = makeEmail({ verificationResults: { spf: false, dkim: false } });
            const classifier = makeClassifier(makeVerdict('safe'));
            const { conn }   = makeImap();
            const onAuthFailed = mock(async (_email: EmailMetadata, _folder: EmailFolder) => undefined);

            const processor = new EmailProcessor(
                {
                    allowlist:      makeAllowlist(true),
                    classifier,
                    wildDuckClient: conn,
                },
                { onAuthFailed }
            );

            const result = await processor.processEmail(email);

            expect(onAuthFailed.mock.calls).toEqual([[email, EmailFolder.CleanInbox]]);
            expect(result.allowlistBypassed).toBe(false);
            expect(classifier.classify).toHaveBeenCalledTimes(1);
        });

        test.each([
            ['safe', EmailFolder.CleanInbox],
            ['spam', EmailFolder.Junk],
            ['uncertain', EmailFolder.Review],
            ['unsafe', EmailFolder.Quarantine],
        ] as const)('sender on allowlist + auth failed + classified %s → one onAuthFailed, after the move, with the new uid and %s', async (verdict, folder) => {
            const email  = makeEmail({ uid: 9, verificationResults: { spf: false, dkim: false } });
            const events: string[] = [];
            const moveMessage = mock(async () => {
                events.push('move');
                return 42;
            });
            const onAuthFailed = mock(async (_email: EmailMetadata, _folder: EmailFolder) => {
                events.push('auth-failed:start');
                await Promise.resolve();
                events.push('auth-failed:end');
            });
            const onVerdict = mock(async () => {
                events.push('verdict');
            });

            await new EmailProcessor(
                { allowlist: makeAllowlist(true), classifier: makeClassifier(makeVerdict(verdict)), wildDuckClient: { moveMessage } as unknown as WildDuckClient },
                { onAuthFailed, onReview: onVerdict, onUnsafe: onVerdict }
            ).processEmail(email);

            expect(onAuthFailed.mock.calls).toEqual([[{ ...email, uid: 42 }, folder]]);
            const hasCard = verdict === 'uncertain' || verdict === 'unsafe';
            expect(events).toEqual(['move', 'auth-failed:start', 'auth-failed:end', ...(hasCard ? ['verdict'] : [])]);
        });

        test.each([
            ['classification', makeClassifier(new Error('API failed')), 'Classification failed (uid=9)', { uid: 9 }, 'API failed'],
            ['the move', makeClassifier(makeVerdict('safe')), 'Failed to move email (uid=9, destination=CleanInbox)', { uid: 9, destination: EmailFolder.CleanInbox }, 'move failed'],
        ])('sender on allowlist + auth failed + %s fails → one onAuthFailed with the INBOX uid, before the failure is thrown', async (_label, classifier, message, context, cause) => {
            const email = makeEmail({ uid: 9, verificationResults: { spf: false, dkim: false } });
            const onAuthFailed = mock(async (_email: EmailMetadata, _folder: EmailFolder) => undefined);
            const moveMessage = mock(async () => {
                throw new Error('move failed');
            });

            const processing = new EmailProcessor(
                { allowlist: makeAllowlist(true), classifier, wildDuckClient: { moveMessage } as unknown as WildDuckClient },
                { onAuthFailed }
            ).processEmail(email);

            const error = await rejection(processing);
            expect(error.message).toBe(message);
            expect(error.context).toEqual(context);
            expect(error.cause).toEqual(new Error(cause));
            expect(onAuthFailed.mock.calls).toEqual([[email, EmailFolder.Inbox]]);
        });

        test('a failing onAuthFailed is logged, and the review callback of the moved email still runs', async () => {
            mockLogger.error.mockClear();
            const err = new Error('no notice');
            const onReview = mock(async (_email: EmailMetadata) => undefined);
            const moveMessage = mock(async () => 42);

            await new EmailProcessor(
                { allowlist: makeAllowlist(true), classifier: makeClassifier(makeVerdict('uncertain')), wildDuckClient: { moveMessage } as unknown as WildDuckClient },
                { onAuthFailed: async () => { throw err; }, onReview }
            ).processEmail(makeEmail({ uid: 9, verificationResults: { spf: false, dkim: false } }));

            expect(onReview.mock.calls[0]?.[0].uid).toBe(42);
            expect(mockLogger.error.mock.calls).toEqual([[{ err, uid: 42, folder: EmailFolder.Review, msg: 'Failed to report an allowlisted sender that failed the auth check' }]]);
        });

        test('a failed classification is thrown only after onAuthFailed has finished', async () => {
            const events: string[] = [];
            const notice = Promise.withResolvers<undefined>();
            const settled = new EmailProcessor(
                { allowlist: makeAllowlist(true), classifier: makeClassifier(new Error('API failed')), wildDuckClient: makeImap().conn },
                { onAuthFailed: async () => notice.promise }
            ).processEmail(makeEmail({ verificationResults: { spf: false, dkim: false } })).catch(() => events.push('thrown'));

            await flush();
            events.push('notice finished');
            notice.resolve(undefined);
            await settled;

            expect(events).toEqual(['notice finished', 'thrown']);
        });

        test('a failing onAuthFailed does not replace the error of a failed classification', async () => {
            const processing = new EmailProcessor(
                { allowlist: makeAllowlist(true), classifier: makeClassifier(new Error('API failed')), wildDuckClient: makeImap().conn },
                { onAuthFailed: async () => { throw new Error('no notice'); } }
            ).processEmail(makeEmail({ uid: 9, verificationResults: { spf: false, dkim: false } }));

            const error = await rejection(processing);
            expect(error.message).toBe('Classification failed (uid=9)');
        });

        test('sender not on allowlist + classification fails → onAuthFailed never called', async () => {
            const onAuthFailed = mock(async (_email: EmailMetadata, _folder: EmailFolder) => undefined);
            const processor = new EmailProcessor(
                { allowlist: makeAllowlist(false), classifier: makeClassifier(new Error('API failed')), wildDuckClient: makeImap().conn },
                { onAuthFailed }
            );

            await expect(processor.processEmail(makeEmail())).rejects.toBeInstanceOf(EmailProcessingError);
            expect(onAuthFailed).not.toHaveBeenCalled();
        });

        test('sender on allowlist + auth failed + classified safe → onAuthFailed fires, onSafe does NOT fire', async () => {
            const email        = makeEmail({ verificationResults: { spf: false, dkim: false } });
            const classifier   = makeClassifier(makeVerdict('safe'));
            const { conn }     = makeImap();
            const onAuthFailed = mock(async (_email: EmailMetadata, _folder: EmailFolder) => undefined);
            const onSafe       = mock(async () => undefined);

            const processor = new EmailProcessor(
                {
                    allowlist:      makeAllowlist(true),
                    classifier,
                    wildDuckClient: conn,
                },
                { onAuthFailed, onSafe }
            );

            await processor.processEmail(email);

            expect(onAuthFailed.mock.calls).toEqual([[email, EmailFolder.CleanInbox]]);
            expect(onSafe).not.toHaveBeenCalled();
        });

        test('sender on allowlist + auth failed + classified unsafe → both onAuthFailed and onUnsafe fire', async () => {
            const email        = makeEmail({ verificationResults: { spf: false, dkim: false } });
            const verdict      = makeVerdict('unsafe');
            const classifier   = makeClassifier(verdict);
            const { conn }     = makeImap();
            const onAuthFailed = mock(async (_email: EmailMetadata, _folder: EmailFolder) => undefined);
            const onUnsafe     = mock(async () => undefined);
            const onSafe       = mock(async () => undefined);

            const processor = new EmailProcessor(
                {
                    allowlist:      makeAllowlist(true),
                    classifier,
                    wildDuckClient: conn,
                },
                { onAuthFailed, onUnsafe, onSafe }
            );

            await processor.processEmail(email);

            expect(onAuthFailed.mock.calls).toEqual([[email, EmailFolder.Quarantine]]);
            expect(onUnsafe).toHaveBeenCalledWith(email, verdict);
            expect(onSafe).not.toHaveBeenCalled();
        });

        test('sender on allowlist + auth failed → onAuthFailed not called when not provided', async () => {
            const email      = makeEmail({ verificationResults: { spf: false, dkim: false } });
            const classifier = makeClassifier(makeVerdict('safe'));
            const { conn }   = makeImap();

            const processor = new EmailProcessor({
                allowlist:      makeAllowlist(true),
                classifier,
                wildDuckClient: conn,
            });

            // Should not throw when onAuthFailed is not provided
            const result = await processor.processEmail(email);
            expect(result.allowlistBypassed).toBe(false);
        });

        test('sender not on allowlist → onAuthFailed never called', async () => {
            const email        = makeEmail({ verificationResults: { spf: false, dkim: false } });
            const classifier   = makeClassifier(makeVerdict('safe'));
            const { conn }     = makeImap();
            const onAuthFailed = mock(async (_email: EmailMetadata, _folder: EmailFolder) => undefined);

            const processor = new EmailProcessor(
                {
                    allowlist:      makeAllowlist(false),
                    classifier,
                    wildDuckClient: conn,
                },
                { onAuthFailed }
            );

            await processor.processEmail(email);

            expect(onAuthFailed).not.toHaveBeenCalled();
        });
    });

    describe('non-allowlist routing', () => {
        test.each([
            ['safe', 'onSafe'],
            ['uncertain', 'onReview'],
            ['unsafe', 'onUnsafe'],
        ] as const)('waits for the %s callback before processEmail resolves', async (verdictValue, callbackName) => {
            const email           = makeEmail();
            const verdict         = makeVerdict(verdictValue);
            const classifier      = makeClassifier(verdict);
            const { conn }        = makeImap();
            const callbackStarted = Promise.withResolvers<void>();
            const callbackGate    = Promise.withResolvers<void>();
            const callback        = mock(async () => {
                callbackStarted.resolve();
                await callbackGate.promise;
            });
            const processor = new EmailProcessor(
                {
                    allowlist:      makeAllowlist(false),
                    classifier,
                    wildDuckClient: conn,
                },
                { [callbackName]: callback }
            );
            let settled = false;
            const processing = processor.processEmail(email).then(() => {
                settled = true;
                return undefined;
            });
            await callbackStarted.promise;

            try {
                await new Promise<void>((resolve) => {
                    globalThis.setImmediate(resolve);
                });
                expect(settled).toBe(false);
                expect(mockLogger.info).not.toHaveBeenCalled();
            } finally {
                callbackGate.resolve();
                await processing;
            }

            expect(callback).toHaveBeenCalledWith(email, verdict);
        });

        test('safe verdict → CleanInbox', async () => {
            const email      = makeEmail();
            const verdict    = makeVerdict('safe');
            const classifier = makeClassifier(verdict);
            const { conn, moveMessage } = makeImap();

            const processor = new EmailProcessor({
                allowlist:      makeAllowlist(false),
                classifier,
                wildDuckClient: conn,
            });

            const result = await processor.processEmail(email);

            expect(result.verdict).toEqual(verdict);
            expect(result.destinationFolder).toBe(EmailFolder.CleanInbox);
            expect(result.allowlistBypassed).toBe(false);
            expect(moveMessage).toHaveBeenCalledWith(EmailFolder.Inbox, 42, EmailFolder.CleanInbox);
        });

        test('spam verdict → Junk', async () => {
            const verdict    = makeVerdict('spam');
            const classifier = makeClassifier(verdict);
            const { conn, moveMessage } = makeImap();

            const processor = new EmailProcessor({
                allowlist:      makeAllowlist(false),
                classifier,
                wildDuckClient: conn,
            });

            const result = await processor.processEmail(makeEmail());

            expect(result.verdict).toEqual(verdict);
            expect(result.destinationFolder).toBe(EmailFolder.Junk);
            expect(result.allowlistBypassed).toBe(false);
            expect(moveMessage).toHaveBeenCalledWith(EmailFolder.Inbox, 42, EmailFolder.Junk);
        });

        test('safe verdict → onReview and onUnsafe not invoked, onSafe is invoked', async () => {
            const verdict    = makeVerdict('safe');
            const email      = makeEmail();
            const classifier = makeClassifier(verdict);
            const { conn }   = makeImap();
            const onReview = mock(async () => undefined);
            const onUnsafe = mock(async () => undefined);
            const onSafe   = mock(async () => undefined);

            const processor = new EmailProcessor(
                {
                    allowlist:      makeAllowlist(false),
                    classifier,
                    wildDuckClient: conn,
                },
                { onReview, onUnsafe, onSafe }
            );

            await processor.processEmail(email);

            expect(onReview).not.toHaveBeenCalled();
            expect(onUnsafe).not.toHaveBeenCalled();
            expect(onSafe).toHaveBeenCalledWith(email, verdict);
        });

        test('safe verdict → onSafe not called when not provided', async () => {
            const verdict    = makeVerdict('safe');
            const classifier = makeClassifier(verdict);
            const { conn }   = makeImap();

            const processor = new EmailProcessor({
                allowlist:      makeAllowlist(false),
                classifier,
                wildDuckClient: conn,
            });

            // Should not throw when onSafe is not provided
            const result = await processor.processEmail(makeEmail());
            expect(result.verdict).toEqual(verdict);
            expect(result.destinationFolder).toBe(EmailFolder.CleanInbox);
        });

        test('uncertain verdict → Review, onReview callback invoked', async () => {
            const verdict    = makeVerdict('uncertain');
            const email      = makeEmail();
            const classifier = makeClassifier(verdict);
            const { conn, moveMessage } = makeImap();
            const onReview = mock(async () => undefined);
            const onUnsafe = mock(async () => undefined);

            const processor = new EmailProcessor(
                {
                    allowlist:      makeAllowlist(false),
                    classifier,
                    wildDuckClient: conn,
                },
                { onReview, onUnsafe }
            );

            const result = await processor.processEmail(email);

            expect(result.verdict).toEqual(verdict);
            expect(result.destinationFolder).toBe(EmailFolder.Review);
            expect(result.allowlistBypassed).toBe(false);
            expect(moveMessage).toHaveBeenCalledWith(EmailFolder.Inbox, 42, EmailFolder.Review);
            expect(onReview).toHaveBeenCalledWith(email, verdict);
            expect(onUnsafe).not.toHaveBeenCalled();
        });

        test('uncertain verdict → onReview callback gets the destination uid WildDuck assigned in Review, not the inbox uid', async () => {
            // Regression test: WildDuck (like IMAP) assigns a new uid on move. The review card built
            // from onReview's email must carry that new uid, or clicking its buttons 404s against the
            // stale inbox uid paired with the Review folder.
            const verdict     = makeVerdict('uncertain');
            const email       = makeEmail({ uid: 42 });
            const classifier  = makeClassifier(verdict);
            const moveMessage = mock(async () => 99); // WildDuck assigns uid 99 in Review, not 42
            const conn        = { moveMessage } as unknown as WildDuckClient;
            const onReview    = mock(async () => undefined);

            const processor = new EmailProcessor(
                { allowlist: makeAllowlist(false), classifier, wildDuckClient: conn },
                { onReview }
            );

            await processor.processEmail(email);

            expect(onReview).toHaveBeenCalledWith(expect.objectContaining({ uid: 99 }), verdict);
        });

        test('uncertain verdict → onSafe not invoked even when all callbacks provided', async () => {
            const verdict    = makeVerdict('uncertain');
            const email      = makeEmail();
            const classifier = makeClassifier(verdict);
            const { conn }   = makeImap();
            const onSafe   = mock(async () => undefined);
            const onReview = mock(async () => undefined);
            const onUnsafe = mock(async () => undefined);

            const processor = new EmailProcessor(
                {
                    allowlist:      makeAllowlist(false),
                    classifier,
                    wildDuckClient: conn,
                },
                { onSafe, onReview, onUnsafe }
            );

            await processor.processEmail(email);

            expect(onSafe).not.toHaveBeenCalled();
            expect(onReview).toHaveBeenCalledWith(email, verdict);
        });

        test('unsafe verdict → Quarantine, onUnsafe callback invoked', async () => {
            const verdict    = makeVerdict('unsafe');
            const email      = makeEmail();
            const classifier = makeClassifier(verdict);
            const { conn, moveMessage } = makeImap();
            const onReview = mock(async () => undefined);
            const onUnsafe = mock(async () => undefined);

            const processor = new EmailProcessor(
                {
                    allowlist:      makeAllowlist(false),
                    classifier,
                    wildDuckClient: conn,
                },
                { onReview, onUnsafe }
            );

            const result = await processor.processEmail(email);

            expect(result.verdict).toEqual(verdict);
            expect(result.destinationFolder).toBe(EmailFolder.Quarantine);
            expect(result.allowlistBypassed).toBe(false);
            expect(moveMessage).toHaveBeenCalledWith(EmailFolder.Inbox, 42, EmailFolder.Quarantine);
            expect(onUnsafe).toHaveBeenCalledWith(email, verdict);
            expect(onReview).not.toHaveBeenCalled();
        });

        test('unsafe verdict → onUnsafe callback gets the destination uid WildDuck assigned in Quarantine, not the inbox uid', async () => {
            const verdict     = makeVerdict('unsafe');
            const email       = makeEmail({ uid: 42 });
            const classifier  = makeClassifier(verdict);
            const moveMessage = mock(async () => 123); // WildDuck assigns uid 123 in Quarantine, not 42
            const conn        = { moveMessage } as unknown as WildDuckClient;
            const onUnsafe    = mock(async () => undefined);

            const processor = new EmailProcessor(
                { allowlist: makeAllowlist(false), classifier, wildDuckClient: conn },
                { onUnsafe }
            );

            await processor.processEmail(email);

            expect(onUnsafe).toHaveBeenCalledWith(expect.objectContaining({ uid: 123 }), verdict);
        });

        test('unsafe verdict → onReview not invoked even when all callbacks provided', async () => {
            const verdict    = makeVerdict('unsafe');
            const email      = makeEmail();
            const classifier = makeClassifier(verdict);
            const { conn }   = makeImap();
            const onSafe   = mock(async () => undefined);
            const onReview = mock(async () => undefined);
            const onUnsafe = mock(async () => undefined);

            const processor = new EmailProcessor(
                {
                    allowlist:      makeAllowlist(false),
                    classifier,
                    wildDuckClient: conn,
                },
                { onSafe, onReview, onUnsafe }
            );

            await processor.processEmail(email);

            expect(onReview).not.toHaveBeenCalled();
            expect(onUnsafe).toHaveBeenCalledWith(email, verdict);
        });

        test('safe verdict → onUnsafe not invoked when onSafe is absent', async () => {
            // When safe verdict and onSafe not provided, no callbacks should fire
            // This test specifically kills the mutation: verdict.verdict === 'unsafe' → true
            // (which would cause onUnsafe to be invoked for safe emails)
            const verdict    = makeVerdict('safe');
            const email      = makeEmail();
            const classifier = makeClassifier(verdict);
            const { conn }   = makeImap();
            const onUnsafe = mock(async () => undefined);

            const processor = new EmailProcessor(
                {
                    allowlist:      makeAllowlist(false),
                    classifier,
                    wildDuckClient: conn,
                },
                // onSafe intentionally not provided — ensures mutant at line 183 is caught
                { onUnsafe }
            );

            await processor.processEmail(email);

            expect(onUnsafe).not.toHaveBeenCalled();
        });
    });

    describe('no callbacks provided', () => {
        test('uncertain verdict routes correctly with no onReview callback', async () => {
            const verdict    = makeVerdict('uncertain');
            const classifier = makeClassifier(verdict);
            const { conn, moveMessage } = makeImap();

            const processor = new EmailProcessor({
                allowlist:      makeAllowlist(false),
                classifier,
                wildDuckClient: conn,
            });

            const result = await processor.processEmail(makeEmail());

            expect(result.destinationFolder).toBe(EmailFolder.Review);
            expect(moveMessage).toHaveBeenCalledWith(EmailFolder.Inbox, 42, EmailFolder.Review);
        });

        test('unsafe verdict routes correctly with no onUnsafe callback', async () => {
            const verdict    = makeVerdict('unsafe');
            const classifier = makeClassifier(verdict);
            const { conn, moveMessage } = makeImap();

            const processor = new EmailProcessor({
                allowlist:      makeAllowlist(false),
                classifier,
                wildDuckClient: conn,
            });

            const result = await processor.processEmail(makeEmail());

            expect(result.destinationFolder).toBe(EmailFolder.Quarantine);
            expect(moveMessage).toHaveBeenCalledWith(EmailFolder.Inbox, 42, EmailFolder.Quarantine);
        });
    });

    describe('onStep', () => {
        const movable = async (): Promise<number> => 5;
        const immovable = async (): Promise<never> => {
            throw new Error('move failed');
        };

        /** The steps told for one email, which may fail. */
        async function stepsOf(bypasses: boolean, verdict: ClassifierVerdict | Error, moveMessage: () => Promise<number>, onSafe?: () => Promise<void>): Promise<EmailStep[]> {
            const steps: EmailStep[] = [];
            const processor = new EmailProcessor(
                { allowlist: makeAllowlist(bypasses), classifier: makeClassifier(verdict), wildDuckClient: { moveMessage } as unknown as WildDuckClient },
                { onSafe }
            );
            await Promise.allSettled([processor.processEmail(makeEmail(), (step) => {
                steps.push(step);
            })]);
            return steps;
        }

        test('is told each step that a classified email reaches, up to the one that fails', async () => {
            expect(await stepsOf(false, new Error('no model'), movable)).toEqual(['check']);
            expect(await stepsOf(false, makeVerdict('safe'), immovable)).toEqual(['check', 'move']);
            expect(await stepsOf(false, makeVerdict('safe'), movable)).toEqual(['check', 'move', 'other']);
        });

        test('is told that the move is over before the card, so that a card that fails is not a failed move', async () => {
            const cardFails = mock(async (): Promise<void> => {
                throw new Error('no channel');
            });

            expect(await stepsOf(false, makeVerdict('safe'), movable, cardFails)).toEqual(['check', 'move', 'other']);
            expect(cardFails).toHaveBeenCalledTimes(1);
        });

        test('is told of no check for an email that bypasses the classifier', async () => {
            expect(await stepsOf(true, makeVerdict('safe'), immovable)).toEqual(['move']);
            expect(await stepsOf(true, makeVerdict('safe'), movable)).toEqual(['move', 'other']);
        });
    });

    describe('error handling', () => {
        test('names the mail and keeps the cause at every routing boundary, without the sender or the text of the cause', async () => {
            const email = makeEmail();
            const allowlistMove = mock(async () => {
                throw new Error('allowlist move failed');
            });
            const bypass = new EmailProcessor({ allowlist: makeAllowlist(true), classifier: makeClassifier(makeVerdict('safe')), wildDuckClient: { moveMessage: allowlistMove } as unknown as WildDuckClient });
            const bypassError = await rejection(bypass.processEmail(email));
            expect(bypassError.message).toBe('Failed to move allowlist-bypassed email (uid=42)');
            expect(bypassError.context).toEqual({ uid: 42 });
            expect(bypassError.cause).toEqual(new Error('allowlist move failed'));

            const classify = new EmailProcessor({ allowlist: makeAllowlist(false), classifier: makeClassifier(new Error('classifier failed')), wildDuckClient: makeImap().conn });
            const classifyError = await rejection(classify.processEmail(email));
            expect(classifyError.message).toBe('Classification failed (uid=42)');
            expect(classifyError.context).toEqual({ uid: 42 });
            expect(classifyError.cause).toEqual(new Error('classifier failed'));

            const move = new EmailProcessor({
                allowlist:      makeAllowlist(false),
                classifier:     makeClassifier(makeVerdict('spam')),
                wildDuckClient: { moveMessage: mock(async () => {
                    throw new Error('route move failed');
                }) } as unknown as WildDuckClient,
            });
            const moveError = await rejection(move.processEmail(email));
            expect(moveError.message).toBe('Failed to move email (uid=42, destination=Junk)');
            expect(moveError.context).toEqual({ uid: 42, destination: EmailFolder.Junk });
            expect(moveError.cause).toEqual(new Error('route move failed'));
        });
        test('keeps a non-Error failure of the allowlist-bypass move as the cause', async () => {
            const bypass = new EmailProcessor({
                allowlist:      makeAllowlist(true),
                classifier:     makeClassifier(makeVerdict('safe')),
                wildDuckClient: { moveMessage: mock(async () => {
                    throw 'mailbox locked';
                }) } as unknown as WildDuckClient,
            });

            const error = await rejection(bypass.processEmail(makeEmail()));
            expect(error.message).toBe('Failed to move allowlist-bypassed email (uid=42)');
            expect(error.cause).toBe('mailbox locked');
        });

        test('classifier error → throws EmailProcessingError', async () => {
            const classifier = makeClassifier(new Error('API failed'));
            const { conn }   = makeImap();

            const processor = new EmailProcessor({
                allowlist:      makeAllowlist(false),
                classifier,
                wildDuckClient: conn,
            });

            await expect(processor.processEmail(makeEmail())).rejects.toBeInstanceOf(EmailProcessingError);
        });

        test('IMAP move error → throws EmailProcessingError', async () => {
            const verdict     = makeVerdict('safe');
            const classifier  = makeClassifier(verdict);
            const moveMessage = mock(async () => {
                throw new Error('IMAP failed');
            });
            const conn = { moveMessage } as unknown as WildDuckClient;

            const processor = new EmailProcessor({
                allowlist:      makeAllowlist(false),
                classifier,
                wildDuckClient: conn,
            });

            await expect(processor.processEmail(makeEmail())).rejects.toBeInstanceOf(EmailProcessingError);
        });

        test('IMAP move error on allowlist bypass → throws EmailProcessingError', async () => {
            const classifier  = makeClassifier(makeVerdict('safe'));
            const moveMessage = mock(async () => {
                throw new Error('IMAP move failed');
            });
            const conn = { moveMessage } as unknown as WildDuckClient;

            const processor = new EmailProcessor({
                allowlist:      makeAllowlist(true),
                classifier,
                wildDuckClient: conn,
            });

            await expect(processor.processEmail(makeEmail())).rejects.toBeInstanceOf(EmailProcessingError);
        });
    });

    describe('INFO logging', () => {
        test('logs routing decision for allowlist bypass', async () => {
            const email    = makeEmail();
            const { conn } = makeImap();

            const processor = new EmailProcessor({
                allowlist:      makeAllowlist(true),
                classifier:     makeClassifier(makeVerdict('safe')),
                wildDuckClient: conn,
            });

            await processor.processEmail(email);

            expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({
                uid:               42,
                from:              'alice@example.com',
                allowlistBypassed: true,
                msg:               'Email routed (allowlist bypass)',
            }));
        });

        test('logs both the inbox uid and the destination uid for allowlist bypass, when they differ', async () => {
            const email       = makeEmail({ uid: 42 });
            const moveMessage = mock(async () => 77); // WildDuck assigns uid 77 in CleanInbox, not 42

            const processor = new EmailProcessor({
                allowlist:      makeAllowlist(true),
                classifier:     makeClassifier(makeVerdict('safe')),
                wildDuckClient: { moveMessage } as unknown as WildDuckClient,
            });

            await processor.processEmail(email);

            expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({
                inboxUid:          42,
                uid:               77,
                allowlistBypassed: true,
                msg:               'Email routed (allowlist bypass)',
            }));
        });

        test('logs routing decision for classifier verdict', async () => {
            const email    = makeEmail();
            const verdict  = makeVerdict('spam');
            const { conn } = makeImap();

            const processor = new EmailProcessor({
                allowlist:      makeAllowlist(false),
                classifier:     makeClassifier(verdict),
                wildDuckClient: conn,
            });

            await processor.processEmail(email);

            expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({
                uid:     42,
                from:    'alice@example.com',
                verdict: 'spam',
                msg:     'Email routed',
            }));
        });

        test('logs both the inbox uid and the destination uid for a classifier verdict, when they differ', async () => {
            const email       = makeEmail({ uid: 42 });
            const verdict     = makeVerdict('spam');
            const moveMessage = mock(async () => 88); // WildDuck assigns uid 88 in Junk, not 42

            const processor = new EmailProcessor({
                allowlist:      makeAllowlist(false),
                classifier:     makeClassifier(verdict),
                wildDuckClient: { moveMessage } as unknown as WildDuckClient,
            });

            await processor.processEmail(email);

            expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({
                inboxUid: 42,
                uid:      88,
                verdict:  'spam',
                msg:      'Email routed',
            }));
        });
    });
});
