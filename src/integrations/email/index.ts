export { EmailFolder } from '@/config';
export {
    draftsMailboxMessageRefSchema,
    emailSenderProfileSchema,
    formatAddressForDisplay,
    formatMailboxMessageRef,
    mailboxMessageRefSchema
} from './types';
export type {
    ClassifierVerdict,
    EmailMetadata,
    SearchEmailAddress,
    EmailSenderProfile,
    MailboxMessageRef
} from './types';
export { EmailClassifier } from './classifier';
export { EmailProcessor } from './email-processor';
export type { EmailStep, ProcessEmailCallbacks } from './email-processor';
export { createWildDuckListener } from './wildduck-listener';
export type { WildDuckListener, WildDuckListenerDeps } from './wildduck-listener';
export { WildDuckClient, isWildDuckAttachmentId } from './wildduck-client';
export type { WildDuckAttachment, WildDuckAttachmentMeta, WildDuckMessage, WildDuckMessageAttachment, WildDuckSearchParams, WildDuckSearchRow, WildDuckThreadingHeader, WildDuckUploadPayload } from './wildduck-client';
export { createBoundedRunner, startDraftPreview, TAILSCALE_COMMAND_TIMEOUT_MS } from './preview';
export { draftLockKey, htmlMarker, newPreviewToken, readDraftApprovalMeta, readDraftHtmlPart } from './draft-approval-meta';
export type { DraftApprovalMeta, DraftHtmlPart, DraftHtmlState, DraftLocks } from './draft-approval-meta';
export { formatEmailContentLines } from './email-content-lines';
export { newInboundPreviewMeta, withInboundPreviewMeta } from './inbound-preview-meta';
export { composeEmailBody } from './markdown-body';
export type { ComposedEmailBody, EmailBodyFormat, MarkdownBodyProblem } from './markdown-body';
export { buildDraftSummary, formatAttachmentSize } from './draft-summary';
export type { DraftSummary } from './draft-summary';
export { EmailOutboundApprovals } from './outbound-approvals';
export { checkEmailSendDelivery } from './delivery-check';
export { submitApprovedDraft } from './approved-send';
export type { EmailApprovalRoute, EmailDecisionRefusal } from './outbound-approvals';
export { EmailHistoryProvider } from './history-provider';
export { searchDraftsByReviewState } from './draft-review-state';
export { cardExcerpt, findingsSummary } from './inbound-findings';
export { analyzeInboundEmail } from './inbound-review';
