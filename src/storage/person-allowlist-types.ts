import { type PersonId } from '@/storage/contacts';

export interface PersonAllowlistEntry {
    personId: PersonId
    notes?:   string
    addedAt:  string   // ISO timestamp
    addedBy:  string   // 'outbound-approval' | 'discord-command' | 'migration'
}
