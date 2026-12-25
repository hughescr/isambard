import { expect, test } from 'bun:test';
import { AmbiguousCalendarMatchError } from '@/errors/caldav';
import { readerText } from '@/errors/reader-text';

test.each([
    ['server', 'apple', [{ id: 'uuid-1', label: 'Apple iCloud' }, { id: 'uuid-2', label: 'Apple Work' }], 'Multiple servers match "apple": "Apple iCloud" (uuid-1), "Apple Work" (uuid-2). Please use the exact ID.'],
    ['calendar', 'home', [{ id: '/cal/home', label: 'Home Calendar' }, { id: '/cal/home2', label: 'Home Work' }], 'Multiple calendars match "home": "Home Calendar" (/cal/home), "Home Work" (/cal/home2). Please use the exact ID.'],
] as const)('an ambiguous %s gives the names and ids of its matches to the reader only', (entityType, input, matches, reader) => {
    const error = new AmbiguousCalendarMatchError(entityType, input, [...matches]);
    expect(error.message).toBe(`The given name matches 2 ${entityType}s. Please use the exact ID.`);
    expect(error.context).toEqual({ entityType, matchCount: 2 });
    expect(readerText(error)).toBe(reader);
});
