/**
 * addItems (#173): create items from metadata Izzy supplies, for documents with no DOI, arXiv id or
 * URL to resolve (a local report, a scanned chapter). `attachPdfs` then adds the file.
 *
 * Per call: each item is checked against its type's Zotero template, one paged scan of the library
 * finds duplicates, and one create writes everything left. A bad item is reported and does not stop
 * the others. As in addPapers, the call holds the shared lock and a failed scan creates nothing.
 *
 * - **Duplicates.** Two items are the same if they share an identifier (DOI, arXiv id, URL, as in
 *   addPapers), or if their item type, title, date and creators agree and at least one of the two has
 *   no identifier. Inputs are taken in order, each compared with the library and then with the inputs
 *   before it. Two with different identifiers can both be duplicates of one that has none and is
 *   itself added; one with none that is not added does not link them.
 * - **Uncertain writes.** Each item is sent under a key chosen here with `version: 0` ("must not
 *   exist yet"), so when the client repeats the request after a rate limit or a 503 (same keys, same
 *   write token) no second item can appear. The repeat can hide that the first attempt was applied, so
 *   after any error, and for items refused as conflicts, the keys are read back once: what is there
 *   was added; what is not is `failed` if the error proves a refusal, else `unconfirmed`
 *   (the tool cannot tell whether Zotero saved it).
 */

import type { LimitFunction } from 'p-limit';
import { UNAVAILABLE, errorMessage, libraryIndex, loadTemplates, markExisting } from './add-papers';
import { ZoteroError, ZoteroNotFoundError } from '@/errors';
import {
    STRUCTURAL_FIELDS,
    fitToTemplate,
    identityKeys,
    newZoteroKey,
    type IdentitySource,
    type MappedCreator,
    type NewItemData,
    type ZoteroClient,
    type ZoteroItem
} from '@/integrations/zotero';

export interface ItemInput {
    itemType:  string
    title:     string
    date?:     string
    creators?: MappedCreator[]
    /** Other Zotero field names of the item type → value. */
    fields?:   Record<string, string>
}

export interface ItemResult {
    status:            'added' | 'exists' | 'duplicate' | 'failed' | 'unconfirmed'
    key?:              string
    title:             string
    itemType:          string
    duplicateOfInput?: number
    inTrash?:          boolean
    error?:            string
}

export interface AddItemsDeps {
    client: ZoteroClient
    /** The lock addPapers uses: one duplicate check and create at a time, across both sessions. */
    lock:   LimitFunction
}

export interface AddItemsOptions {
    collectionKeys?: string[]
    tags?:           string[]
}

/** The keys of an item's identifiers (none for many local documents) and its metadata key. */
interface Identity {
    keys:     Set<string>
    metadata: string
}

/** An item ready to write, or why it is not. */
type Prepared = (Identity & { item: NewItemData }) | { error: string };

/** Where item types keep their title and date: most use the first name, cases, statutes, emails and patents another. */
const TITLE_FIELDS = ['title', 'caseName', 'nameOfAct', 'subject'];
const DATE_FIELDS = ['date', 'dateDecided', 'dateEnacted', 'issueDate'];

/** Item types with their own tool or none. */
const NOT_HERE = new Map([
    ['note', 'use writeNotes'],
    ['attachment', 'add the parent item, then use attachPdfs'],
    ['annotation', 'annotations are made in the Zotero reader'],
]);

function isBlank(value: string | undefined): boolean {
    return value === undefined || value.trim() === '';
}

/** Exactly one of `name` and `lastName`, and no `firstName` beside `name`. */
function isNamed(creator: MappedCreator): boolean {
    return creator.name === undefined
        ? !isBlank(creator.lastName)
        : !isBlank(creator.name) && creator.firstName === undefined && creator.lastName === undefined;
}

/** What is wrong with an input before its template is known, or undefined. */
function inputProblem(input: ItemInput): string | undefined {
    const elsewhere = NOT_HERE.get(input.itemType);
    if(elsewhere !== undefined) {
        return `itemType ${input.itemType} is not created here: ${elsewhere}`;
    }
    if(isBlank(input.title)) {
        return 'title is blank';
    }
    return input.creators?.every(creator => isNamed(creator)) === false
        ? 'every creator needs either a name, or a lastName with an optional firstName, not both'
        : undefined;
}

function fieldIn(template: Record<string, unknown>, names: string[]): string | undefined {
    return names.find(name => Object.hasOwn(template, name));
}

function comparable(value: unknown): string {
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** A key two items share when their type, title, date and creators agree. */
function metadataKey(data: Record<string, unknown>): string {
    const creators = Array.isArray(data.creators) ? data.creators as MappedCreator[] : [];
    return `metadata:${JSON.stringify([
        data.itemType,
        comparable(TITLE_FIELDS.map(field => data[field]).find(value => value !== undefined)),
        comparable(DATE_FIELDS.map(field => data[field]).find(value => value !== undefined)),
        creators.map(creator => [creator.creatorType, comparable(creator.firstName), comparable(creator.lastName), comparable(creator.name)]),
    ])}`;
}

/** The key, beside its metadata key, of a library item with no identifier: all that an item with an identifier may match on metadata. */
function bareKey(metadata: string): string {
    return `${metadata}:bare`;
}

function libraryKeys(data: Record<string, unknown>): string[] {
    const identifiers = [...identityKeys(data)];
    const metadata = metadataKey(data);
    return identifiers.length > 0 ? [...identifiers, metadata] : [metadata, bareKey(metadata)];
}

/** The `libraryKeys` that an item matches: `isSame`, for the library index. */
function lookupKeys({ keys, metadata }: Identity): Set<string> {
    return new Set([...keys, keys.size === 0 ? metadata : bareKey(metadata)]);
}

/** Whether two items share an identifier, or agree on metadata when at least one of them has no identifier. */
function isSame(a: Identity, b: Identity): boolean {
    return a.keys.size === 0 || b.keys.size === 0
        ? a.metadata === b.metadata
        : [...a.keys].some(key => b.keys.has(key));
}

/** Fits a checked input to its template, or says which fields the type does not have. */
function prepare(input: ItemInput, template: Record<string, unknown> | Error, options: AddItemsOptions): Prepared {
    const { itemType, title, date, creators, fields: others } = input;
    if(template instanceof Error) {
        return { error: `no Zotero template for ${itemType}: ${template.message}` };
    }
    const named: Record<string, string> = {
        [fieldIn(template, TITLE_FIELDS) ?? 'title']: title,
        ...date === undefined ? {} : { [fieldIn(template, DATE_FIELDS) ?? 'date']: date },
    };
    const repeated = Object.keys(others ?? {}).filter(field => Object.hasOwn(named, field));
    if(repeated.length > 0) {
        return { error: `already set by title or date, so leave out of fields: ${repeated.join(', ')}` };
    }
    const fields = { ...named, ...others };
    const valid = Object.keys(template).filter(field => !STRUCTURAL_FIELDS.has(field));
    const unknown = Object.keys(fields).filter(field => !valid.includes(field));
    if(unknown.length > 0) {
        return { error: `not valid for itemType ${itemType}: ${unknown.join(', ')}. Valid fields: ${valid.join(', ')}` };
    }
    const item = fitToTemplate({ itemType, fields, creators: creators ?? [] }, template, { tags: options.tags, collections: options.collectionKeys });
    return { item, keys: identityKeys(item as IdentitySource), metadata: metadataKey(item) };
}

/**
 * Whether the error proves that Zotero refused the request: a 4xx other than 408, 409, 412 and 429,
 * which a write that was applied can also end in. The client's errors for 404, 412 and 429 carry no
 * status, and nor does one for an unreadable answer.
 */
function isRefusal(error: unknown): boolean {
    if(!(error instanceof ZoteroError)) {
        return false;
    }
    const status = Number(error.context?.status);
    return error instanceof ZoteroNotFoundError || (status < 500 && status !== 408 && status !== 409);
}

interface ToCreate {
    item:   NewItemData
    result: ItemResult
}

/** An item whose write is not settled, and what is known against it. */
interface Pending {
    result:  ItemResult
    problem: string
}

/** Settles pending items by reading their keys back once. One that is not there `failed` if the write was `refused`, else is `unconfirmed`. */
async function confirm(client: ZoteroClient, pending: Map<string, Pending>, refused: boolean): Promise<void> {
    let missing = [...pending.keys()];
    let unread: string | undefined;
    try {
        // With nothing pending this makes no request.
        ({ missing } = await client.getItems(missing));
    } catch (error) {
        unread = errorMessage(error);
    }
    const check = unread === undefined ? 'It was not there when checked, but may still appear' : `Checking for it failed (${unread})`;
    for(const [key, { result, problem }] of pending) {
        if(!missing.includes(key)) {
            Object.assign(result, { status: 'added', key });
        } else if(refused && unread === undefined) {
            result.error = problem;
        } else {
            Object.assign(result, { status: 'unconfirmed', key, error: `${problem}. ${check}: look for this key with getItems before adding it again` });
        }
    }
}

/** Whether a per-item failure says that the key is taken, which an earlier attempt of the same request may have done. */
function isConflict(failure: { code: number, message: string }): boolean {
    return failure.code === 412 || /already exists/i.test(failure.message);
}

async function create(client: ZoteroClient, entries: ToCreate[]): Promise<void> {
    const keyed = entries.map(({ item, result }) => ({ key: newZoteroKey(), item, result }));
    const pending = new Map(keyed.map(({ key, result }): [string, Pending] => [key, { result, problem: 'Zotero returned no result for this item' }]));
    let refused = false;
    try {
        const { successful, failed } = await client.createItems(keyed.map(({ key, item }) => ({ ...item, key, version: 0 })));
        for(const { index, key } of successful) {
            Object.assign(keyed[index]!.result, { status: 'added', key });
            pending.delete(keyed[index]!.key);
        }
        for(const failure of failed) {
            const { key, result } = keyed[failure.index]!;
            if(isConflict(failure)) {
                pending.set(key, { result, problem: failure.message });
            } else {
                result.error = failure.message;
                pending.delete(key);
            }
        }
    } catch (error) {
        refused = isRefusal(error);
        for(const entry of pending.values()) {
            entry.problem = errorMessage(error);
        }
    }
    await confirm(client, pending, refused);
}

/** Marks inputs that exist in the library or repeat an earlier input; returns the ones to create. */
function triage(prepared: Prepared[], library: Map<string, ZoteroItem>, results: ItemResult[]): ToCreate[] {
    const toCreate: ToCreate[] = [];
    // `target` is the input that a duplicate of this one points at: itself, or the one it repeats.
    const earlier: { identity: Identity, target: number }[] = [];
    for(const [i, entry] of prepared.entries()) {
        if('error' in entry) {
            continue;
        }
        const result = results[i]!;
        let target = i;
        // An input with no identifier that is not added stands for another item, whose identifiers a later input may not share.
        let canBeRepeated = entry.keys.size > 0;
        if(!markExisting(result, lookupKeys(entry), library)) {
            const same = earlier.find(other => isSame(other.identity, entry));
            if(same === undefined) {
                toCreate.push({ item: entry.item, result });
                canBeRepeated = true;
            } else {
                target = same.target;
                Object.assign(result, { status: 'duplicate', duplicateOfInput: target });
            }
        }
        if(canBeRepeated) {
            earlier.push({ identity: entry, target });
        }
    }
    return toCreate;
}

/** A duplicate of an input that was not added has nothing to stand for it, so it failed too. */
function failUnmetDuplicates(results: ItemResult[]): void {
    for(const result of results) {
        const first = results.find((_, i) => i === result.duplicateOfInput);
        if(first?.status === 'failed' || first?.status === 'unconfirmed') {
            Object.assign(result, { status: 'failed', error: `not added: the same item as input ${result.duplicateOfInput} (counting from 0), which ended ${first.status}. Settle that input first` });
        }
    }
}

async function run({ client }: AddItemsDeps, inputs: ItemInput[], options: AddItemsOptions): Promise<ItemResult[]> {
    const results = inputs.map(({ title, itemType }): ItemResult => ({ status: 'failed', title, itemType }));
    const problems = inputs.map(input => inputProblem(input));
    const templates = await loadTemplates(client, inputs.filter((_, i) => problems[i] === undefined).map(input => input.itemType));
    const prepared = inputs.map((input, i): Prepared => {
        const error = problems[i];
        return error === undefined ? prepare(input, templates.get(input.itemType)!, options) : { error };
    });
    for(const [i, entry] of prepared.entries()) {
        if('error' in entry) {
            results[i]!.error = entry.error;
        }
    }
    if(prepared.every(entry => 'error' in entry)) {
        return results;
    }

    let library: Map<string, ZoteroItem>;
    try {
        const { items } = await client.scanTopItems();
        library = libraryIndex(items, libraryKeys);
    } catch (error) {
        for(const [i, entry] of prepared.entries()) {
            if('item' in entry) {
                results[i]!.error = `${UNAVAILABLE}: ${errorMessage(error)}; nothing was added`;
            }
        }
        return results;
    }

    // With nothing to create this makes no request.
    await create(client, triage(prepared, library, results));
    failUnmetDuplicates(results);
    return results;
}

/** Adds items under the shared lock; results are per input, in input order. */
export async function addItems(deps: AddItemsDeps, items: ItemInput[], options: AddItemsOptions): Promise<ItemResult[]> {
    return deps.lock(async () => run(deps, items, options));
}
