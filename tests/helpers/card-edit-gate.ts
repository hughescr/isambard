import type { ApprovalCardEditGate } from '@/integrations/discord/approvals/card-edit-gate';

interface GateTestControls {
    hold(messageId: string): () => void
    pendingEdit(messageId: string): Promise<unknown> | undefined
}

/** Observe and arrange in-flight edits in tests without exposing test controls to production callers. */
export function inspectCardEditGate(gate: ApprovalCardEditGate): GateTestControls {
    return gate as unknown as GateTestControls;
}
