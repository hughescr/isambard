// Types and schemas
export {
    platformTypeSchema,
    contactIdentifierSchema,
    contactSchema,
    personIdSchema,
    createPersonId,
    normalizeIdentifierValue,
    contactIdentifierKey,
    type ContactIdentifier,
    type ContactIdentifierKey,
    type PersonId,
    type ContactChangeRequest,
    type Contact,
    type PlatformType
} from './types';

// Backend
export { ContactBackend } from './backend';

// Utilities
export { contactFingerprint, generatePersonId } from './utils';
