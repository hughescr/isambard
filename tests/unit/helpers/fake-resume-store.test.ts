import { describe, expect, it } from 'bun:test';
import { FakeResumeStore } from '../../helpers/fake-resume-store';

describe('FakeResumeStore', () => {
    it('load() returns undefined for a role nothing was ever saved for', () => {
        const store = new FakeResumeStore();

        expect(store.load('conversation')).toBeUndefined();
    });

    it('save() then load() returns the saved id for that role', () => {
        const store = new FakeResumeStore();

        store.save('conversation', 'sess-1');

        expect(store.load('conversation')).toBe('sess-1');
    });

    it('a later save() for the same role overwrites the earlier id', () => {
        const store = new FakeResumeStore();
        store.save('conversation', 'sess-1');

        store.save('conversation', 'sess-2');

        expect(store.load('conversation')).toBe('sess-2');
    });

    it('conversation and perch roles are stored independently', () => {
        const store = new FakeResumeStore();

        store.save('conversation', 'sess-conv');
        store.save('perch', 'sess-perch');

        expect(store.load('conversation')).toBe('sess-conv');
        expect(store.load('perch')).toBe('sess-perch');
    });

    it('scriptSaveFailure() makes the next save() throw and leaves the store unchanged', () => {
        const store = new FakeResumeStore();
        const failure = new Error('the database is busy');
        store.scriptSaveFailure(failure);

        expect(() => store.save('conversation', 'sess-1')).toThrow(failure);

        expect(store.load('conversation')).toBeUndefined();
    });

    it('scriptSaveFailure(undefined) clears a scripted failure so save() succeeds again', () => {
        const store = new FakeResumeStore();
        store.scriptSaveFailure(new Error('down'));
        store.scriptSaveFailure(undefined);

        store.save('conversation', 'sess-1');

        expect(store.load('conversation')).toBe('sess-1');
    });
});
