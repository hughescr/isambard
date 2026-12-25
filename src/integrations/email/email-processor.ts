import { logger } from '@hughescr/logger';
import { EmailFolder } from '@/config';
import { EmailProcessingError, withCause } from '@/errors';
import { checkVerificationResults } from '@/integrations/email/auth-checker';
import type { EmailClassifier } from '@/integrations/email/classifier';
import type { EmailMetadata, ClassifierVerdict } from '@/integrations/email/types';
import type { WildDuckClient } from '@/integrations/email/wildduck-client';
import type { PersonAllowlist } from '@/storage';

interface EmailProcessorDeps {
    allowlist:      PersonAllowlist
    classifier:     EmailClassifier
    wildDuckClient: WildDuckClient
}

/** What an incoming email goes through: its download, the safety check, the move out of the Inbox. `other` is anything else. */
export type EmailStep = 'read' | 'check' | 'move' | 'other';

export interface ProcessEmailCallbacks {
    /** Called when an email is classified as 'safe' but sender is not on allowlist — used for Discord admin notification */
    onSafe?:       (email: EmailMetadata, verdict: ClassifierVerdict) => Promise<void>
    /** Called when an email is classified as 'uncertain' — used for Discord review embed */
    onReview?:     (email: EmailMetadata, verdict: ClassifierVerdict) => Promise<void>
    /** Called when an email is classified as 'unsafe' — used for Discord alert to Craig */
    onUnsafe?:     (email: EmailMetadata, verdict: ClassifierVerdict) => Promise<void>
    /**
     * Called once per processing attempt when an allowlisted sender's email fails auth — used for
     * the Discord admin warning. `email.uid` is its uid in `folder`: where it was moved to, or the
     * Inbox when classifying or moving it failed (the listener tries such an email again).
     */
    onAuthFailed?: (email: EmailMetadata, folder: EmailFolder) => Promise<void>
}

type ProcessingResult
    = | {
        verdict:           null
        destinationFolder: typeof EmailFolder.CleanInbox
        allowlistBypassed: true
    }
    | {
        verdict:           ClassifierVerdict
        destinationFolder: EmailFolder
        allowlistBypassed: false
    };

export class EmailProcessor {
    private readonly allowlist:      PersonAllowlist;
    private readonly classifier:     EmailClassifier;
    private readonly wildDuckClient: WildDuckClient;
    private readonly callbacks:      ProcessEmailCallbacks;

    constructor(deps: EmailProcessorDeps, callbacks: ProcessEmailCallbacks = {}) {
        this.allowlist      = deps.allowlist;
        this.classifier     = deps.classifier;
        this.wildDuckClient = deps.wildDuckClient;
        this.callbacks      = callbacks;
    }

    /**
     * Process a single email from INBOX:
     * 1. Allowlist + auth bypass check
     * 2. If not bypassed: classifier
     * 3. Route based on verdict
     * Returns the processing result (verdict, destination folder, whether allowlist bypassed)
     * @param onStep - told each step as the email reaches it, so that the step before it has worked;
     *   an email that bypasses the classifier skips `check`, and `other` follows the move
     */
    async processEmail(email: EmailMetadata, onStep?: (step: EmailStep) => void): Promise<ProcessingResult> {
        const senderAllowed = this.allowlist.isAllowed('email', email.from.address);

        if(senderAllowed) {
            const auth = checkVerificationResults(email.verificationResults, email.from.address);
            if(auth.spfPass || auth.dkimPass) {
                return this.routeAllowlistBypass(email, onStep);
            }
        }

        return this.routeViaClassifier(email, senderAllowed, onStep);
    }

    private async routeAllowlistBypass(email: EmailMetadata, onStep?: (step: EmailStep) => void): Promise<ProcessingResult> {
        const inboxUid = email.uid;
        let destUid: number;
        onStep?.('move');
        try {
            destUid = await this.wildDuckClient.moveMessage(EmailFolder.Inbox, email.uid, EmailFolder.CleanInbox);
        } catch (err) {
            throw withCause(new EmailProcessingError(`Failed to move allowlist-bypassed email (uid=${email.uid})`, { uid: email.uid }), err);
        }
        onStep?.('other');
        logger.info({
            inboxUid,
            uid:               destUid,
            from:              email.from.address,
            subject:           email.subject,
            destination:       EmailFolder.CleanInbox,
            allowlistBypassed: true,
            msg:               'Email routed (allowlist bypass)',
        });
        return {
            verdict:           null,
            destinationFolder: EmailFolder.CleanInbox,
            allowlistBypassed: true,
        };
    }

    /** Classify the email and move it out of the Inbox; `uid` is its uid in `destination`. */
    private async classifyAndMove(email: EmailMetadata, onStep?: (step: EmailStep) => void): Promise<{ verdict: ClassifierVerdict, destination: EmailFolder, uid: number }> {
        let verdict: ClassifierVerdict;
        onStep?.('check');
        try {
            verdict = await this.classifier.classify(email);
        } catch (err) {
            throw withCause(new EmailProcessingError(`Classification failed (uid=${email.uid})`, { uid: email.uid }), err);
        }

        const destination = this.verdictToFolder(verdict.verdict);

        onStep?.('move');
        try {
            return { verdict, destination, uid: await this.wildDuckClient.moveMessage(EmailFolder.Inbox, email.uid, destination) };
        } catch (err) {
            throw withCause(new EmailProcessingError(`Failed to move email (uid=${email.uid}, destination=${destination})`, { uid: email.uid, destination }), err);
        }
    }

    /**
     * Report a failed auth check. A failing callback is only logged: a moved email is never
     * processed again, so its review or unsafe card must still follow, and an email that could not
     * be moved must fail with its own error.
     */
    private async reportAuthFailed(email: EmailMetadata, folder: EmailFolder): Promise<void> {
        try {
            await this.callbacks.onAuthFailed?.(email, folder);
        } catch (err) {
            logger.error({ err, uid: email.uid, folder, msg: 'Failed to report an allowlisted sender that failed the auth check' });
        }
    }

    /** `senderAllowed`: the sender is on the allowlist, and the email is here because it failed auth. */
    private async routeViaClassifier(email: EmailMetadata, senderAllowed: boolean, onStep?: (step: EmailStep) => void): Promise<ProcessingResult> {
        let routed: Awaited<ReturnType<EmailProcessor['classifyAndMove']>>;
        try {
            routed = await this.classifyAndMove(email, onStep);
        } catch (err) {
            if(senderAllowed) {
                await this.reportAuthFailed(email, EmailFolder.Inbox);
            }
            throw err;
        }
        onStep?.('other');
        const { verdict, destination, uid: destUid } = routed;

        // The message now lives at destUid in `destination`, not at the caller's inbox uid — every
        // callback, card, and notify key keyed on this email from here on must use the new uid.
        const movedEmail: EmailMetadata = { ...email, uid: destUid };

        if(senderAllowed) {
            await this.reportAuthFailed(movedEmail, destination);
        }

        // onSafe is suppressed for allowlisted senders — onAuthFailed already handles that case.
        // onReview/onUnsafe still fire regardless: admin must know about suspicious emails even from known senders.
        if(!(verdict.verdict === 'safe' && senderAllowed)) {
            await this.invokeCallback(movedEmail, verdict);
        }

        logger.info({
            inboxUid:   email.uid,
            uid:        destUid,
            from:       email.from.address,
            subject:    email.subject,
            verdict:    verdict.verdict,
            confidence: verdict.confidence,
            destination,
            msg:        'Email routed',
        });

        return {
            verdict,
            destinationFolder: destination,
            allowlistBypassed: false,
        };
    }

    private verdictToFolder(verdict: ClassifierVerdict['verdict']): EmailFolder {
        switch(verdict) {
            case 'safe': {      return EmailFolder.CleanInbox;
            }
            case 'spam': {      return EmailFolder.Junk;
            }
            case 'uncertain': { return EmailFolder.Review;
            }
            case 'unsafe': {    return EmailFolder.Quarantine;
            }
        }
    }

    private async invokeCallback(email: EmailMetadata, verdict: ClassifierVerdict): Promise<void> {
        if(verdict.verdict === 'safe' && this.callbacks.onSafe) {
            await this.callbacks.onSafe(email, verdict);
        } else if(verdict.verdict === 'uncertain' && this.callbacks.onReview) {
            await this.callbacks.onReview(email, verdict);
        } else if(verdict.verdict === 'unsafe' && this.callbacks.onUnsafe) {
            await this.callbacks.onUnsafe(email, verdict);
        }
    }
}
