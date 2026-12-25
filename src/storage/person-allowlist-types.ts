import { type PersonId } from './contacts/types';

export interface PersonAllowlistEntry {
    personId: PersonId
    notes?:   string
    addedAt:  string   // ISO timestamp
    addedBy:  string   // 'outbound-approval' | 'discord-command' | 'migration'
}
