// The comparison key is a domain identity, not the builder's choice of surrogate key.
export const tables = {
    memories:                    { store: 'memory', keys: ['path'] },
    memory_tags:                 { store: 'memory', keys: ['tag', 'memory_id'] },
    contacts:                    { store: 'contact', keys: ['person_id'] },
    contact_identifiers:         { store: 'contact', keys: ['person_id', 'position'] },
    allowlist:                   { store: 'allowlistPerson', keys: ['person_id'] },
    calendar_registrations:      { store: 'calendar', keys: ['scope'] },
    calendar_servers:            { store: 'calendar', keys: ['scope', 'position'] },
    calendar_entries:            { store: 'calendar', keys: ['scope', 'server_position', 'position'] },
    discord_channels:            { store: 'discordChannel', keys: ['channel_id'] },
    session_journal:             { store: 'sessionJournal', keys: ['id'] },
    session_resume:              { store: 'sessionResume', keys: ['role'] },
    operational_state:           { store: 'operationalState', keys: ['owner', 'name'] },
    outbox:                      { store: 'outbox', keys: ['service', 'priority', 'dedupe_key'] },
    allowlist_sagas:             { store: 'allowlistSaga', keys: ['id'] },
    approved_actions:            { store: 'approvedAction', keys: ['id'] },
    approved_action_admin_pings: { store: 'adminPing', keys: ['action_id'] },
    bsky_rejections:             { store: 'bskyRejection', keys: ['uuid'] },
} as const;

export type Table = keyof typeof tables;
export type Store = (typeof tables)[Table]['store'] | 'tagIndex' | 'tagCounter' | 'contactLookup' | 'allowlistIndex' | 'segment' | 'unknown' | 'database';
export const jsonColumns = new Set(['metadata', 'internal', 'entry', 'saga', 'params', 'rejection']);
