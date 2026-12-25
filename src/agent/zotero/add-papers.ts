/**
 * addPapers (#157, design §6.2): add papers by DOI, arXiv id or URL, batch-first.
 *
 * Per call: at most two Crossref and two arXiv resolver rounds (the second round only for identifiers
 * found on fetched pages; each arXiv round is one export API request, or on fallback one abs-page
 * request per id), one paged scan of the library for duplicates, one create for all new parents,
 * then the PDFs through `storePdfs` (one create, per-file upload, one cleanup).
 *
 * Duplicates are found by identity keys (DOI, arXiv id, URL) compared against a complete transient
 * scan of the library, because Zotero's search does not look at DOI, archiveID, url or extra. An item
 * added by a link that led to another address keeps the link in `extra`, as a key too. If the scan
 * fails nothing is created. The whole call holds the shared lock, so the two sessions cannot
 * race between the scan and the create. An item that a person adds in between is not seen.
 */

import pLimit, { type LimitFunction } from 'p-limit';
import { forceExtension, lastPathSegment, storePdfs, withPdfStaging, type StagePdf, type StagedPdf, type StoredPdf } from './files';
import type { UrlFetchResult } from './url-fetch';
import {
    classifyUrl,
    doiIdentityKey,
    fitToTemplate,
    identityKeys,
    normalizeArxivId,
    normalizeDoi,
    parseCitationMeta,
    requestedUrlLine,
    urlIdentityKey,
    withoutCredentials,
    zoteroTimestamp,
    type ArxivId,
    type CitationMeta,
    type IdentitySource,
    type MappedItem,
    type NewItemData,
    type ZoteroClient,
    type ZoteroItem,
    type ZoteroItemData,
    type ZoteroMetadataLookup,
    type ZoteroWriteResult
} from '@/integrations/zotero';

export type PaperInput = { doi: string } | { arxivId: string } | { url: string };

export interface PaperResult {
    input:             PaperInput
    /** `unconfirmed`: nobody can tell whether Zotero stored the paper. */
    status:            'added' | 'exists' | 'duplicate' | 'not_found' | 'failed' | 'unconfirmed'
    key?:              string
    duplicateOfInput?: number
    title?:            string
    itemType?:         string
    inTrash?:          boolean
    /** `attached`, `already_stored`, `no_candidate`, `skipped`, or `failed: <reason>`. */
    pdf?:              string
    error?:            string
}

export interface AddPapersDeps {
    client:    ZoteroClient
    metadata:  ZoteroMetadataLookup
    /** Shared by both sessions: one addPapers at a time. */
    lock:      LimitFunction
    /** Fetches a page or PDF under the browser host policy and Zotero's page and file-size caps. */
    fetchPage: (url: string) => Promise<UrlFetchResult>
    /** Fetches a PDF under the browser host policy and the Zotero file-size cap. */
    fetchPdf:  (url: string) => Promise<UrlFetchResult>
    now:       () => number
}

export interface AddPapersOptions {
    collectionKeys?: string[]
    tags?:           string[]
    attachPdf:       boolean
}

type Parsed = { kind: 'doi', doi: string } | { kind: 'arxiv', arxiv: ArxivId } | { kind: 'url', url: string } | { kind: 'invalid', error: string };

type PreparedPdf = StagedPdf | StoredPdf;
type Page = { kind: 'pdf', finalUrl: string, directPdf: PreparedPdf | undefined } | { kind: 'html', finalUrl: string, meta: CitationMeta } | { kind: 'error', error: string };

type Lookup = { found: Map<string, MappedItem> } | { error: string };

/** A resolved input: its metadata and identity keys, or a terminal result. */
interface ResolvedPaper {
    mapped:     MappedItem
    keys:       Set<string>
    directPdf?: PreparedPdf
}
type Resolution = ResolvedPaper | { status: 'not_found' | 'failed', error?: string };

export const UNAVAILABLE = 'duplicate check unavailable';

export function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * A DOI to look up. arXiv-minted DOIs (`10.48550/arXiv.<id>`) are DataCite DOIs that Crossref does
 * not know, so they go to arXiv instead. `doi` has been through `normalizeDoi` (no whitespace), so
 * the capture runs to its end without a `$`.
 */
function routeDoi(doi: string): { kind: 'doi', doi: string } | { kind: 'arxiv', arxiv: ArxivId } {
    const minted = /^10\.48550\/arxiv\.(.+)/i.exec(doi);
    const arxiv = minted === null ? undefined : normalizeArxivId(minted[1]!);
    return arxiv === undefined ? { kind: 'doi', doi } : { kind: 'arxiv', arxiv };
}

function parseInput(input: PaperInput): Parsed {
    if('doi' in input) {
        const doi = normalizeDoi(input.doi);
        // Stryker disable next-line LlmNegate: normalizeDoi returns undefined or a string matching DOI_PATTERN (`^10\.\d{4,9}\/\S+$`), never the empty string, so `!doi` and `=== undefined` agree.
        return doi === undefined ? { kind: 'invalid', error: `not a DOI: ${input.doi}` } : routeDoi(doi);
    }
    if('arxivId' in input) {
        const arxiv = normalizeArxivId(input.arxivId);
        return arxiv === undefined ? { kind: 'invalid', error: `not an arXiv id: ${input.arxivId}` } : { kind: 'arxiv', arxiv };
    }
    const classified = classifyUrl(input.url);
    if(classified.kind === 'doi') {
        return routeDoi(classified.doi);
    }
    return classified.kind === 'arxiv' ? { kind: 'arxiv', arxiv: classified.arxiv } : { kind: 'url', url: input.url };
}

/** The identifier a fetched page names, if any: its DOI (routed as above), else its arXiv id. */
function pageIdentifier(meta: CitationMeta): { kind: 'doi', doi: string } | { kind: 'arxiv', arxiv: ArxivId } | undefined {
    if(meta.doi !== undefined) {
        // Stryker disable next-line llm: meta.doi comes from parseCitationMeta, which passes every candidate through normalizeDoi (it trims, and DOI_PATTERN's `\S+$` admits no whitespace), so trimming again changes nothing.
        return routeDoi(meta.doi);
    }
    // Stryker disable next-line llm: meta.arxiv is an ArxivId object or undefined, so `!meta.arxiv` and `=== undefined` agree.
    return meta.arxiv === undefined ? undefined : { kind: 'arxiv', arxiv: meta.arxiv };
}

async function lookup(fn: (ids: string[]) => Promise<Map<string, MappedItem>>, ids: string[]): Promise<Lookup> {
    const unique = [...new Set(ids)];
    if(unique.length === 0) {
        return { found: new Map() };
    }
    try {
        return { found: await fn(unique) };
    } catch (error) {
        return { error: errorMessage(error) };
    }
}

async function stageRemotePdf(stage: StagePdf, index: number, url: string, bytes: Uint8Array): Promise<PreparedPdf> {
    try {
        return await stage(index, { bytes, filename: forceExtension(lastPathSegment(url), '.pdf') });
    } catch (error) {
        return { pdf: `failed: ${errorMessage(error)}` };
    }
}

async function fetchPageFor(deps: AddPapersDeps, url: string, index: number, stage: StagePdf | undefined): Promise<Page> {
    try {
        const fetched = await deps.fetchPage(url);
        if(fetched.kind === 'pdf') {
            const directPdf = stage === undefined ? undefined : await stageRemotePdf(stage, index, fetched.finalUrl, fetched.bytes);
            return { kind: 'pdf', finalUrl: fetched.finalUrl, directPdf };
        }
        const accessDate = zoteroTimestamp(deps.now());
        return { kind: 'html', finalUrl: fetched.finalUrl, meta: parseCitationMeta(new TextDecoder().decode(fetched.bytes), fetched.finalUrl, accessDate) };
    } catch (error) {
        return { kind: 'error', error: errorMessage(error) };
    }
}

function withKeys(mapped: MappedItem, inputKeys: (string | undefined)[], directPdf?: PreparedPdf): ResolvedPaper {
    const keys = identityKeys(mapped.fields);
    for(const key of inputKeys) {
        // Stryker disable next-line llm: every input key is undefined or an identity key (`doi:...`, `arxiv:...`, `url:...`), never the empty string, so the extra `!== ''` test never fires.
        if(key !== undefined) {
            // Stryker disable next-line llm: identity keys are built from a lowercased DOI, an arXiv id or a parsed URL (whose pathname and query percent-encode whitespace), so none carries leading or trailing whitespace for trim() to remove.
            keys.add(key);
        }
    }
    return { mapped, keys, directPdf };
}

function fromLookup(result: Lookup, id: string, source: string): Resolution | MappedItem {
    if('error' in result) {
        return { status: 'failed', error: `${source} lookup failed: ${result.error}` };
    }
    return result.found.get(id) ?? { status: 'not_found' };
}

function arxivKey(arxiv: ArxivId): string {
    return `arxiv:${arxiv.id.toLowerCase()}`;
}

/** A PDF fetched by URL becomes a minimal `document`; updateItems can fill it in later. */
function pdfDocument(finalUrl: string, accessDate: string): MappedItem {
    const title = lastPathSegment(finalUrl).replace(/\.pdf$/i, '');
    return {
        itemType:      'document',
        fields:        { title, url: withoutCredentials(finalUrl), accessDate },
        creators:      [],
        // Stryker disable next-line ArrayDeclaration: this resolution already carries the direct PDF outcome when attaching, so attachFound never reads its candidates
        pdfCandidates: [],
    };
}

/**
 * `item` with the requested `url` noted at the end of `extra` when it led to another address
 * (`finalUrl`). The link may lead elsewhere next time, also to a PDF that names no identifier.
 */
function withRequestedUrl(item: MappedItem, url: string, finalUrl: string): MappedItem {
    if(urlIdentityKey(url) === urlIdentityKey(finalUrl)) {
        return item;
    }
    const line = requestedUrlLine(url);
    const { extra } = item.fields;
    return { ...item, fields: { ...item.fields, extra: extra === undefined ? line : `${extra}\n${line}` } };
}

/** Round 1 (batched DOIs, arXiv ids, pages) and round 2 (identifiers the pages named), then one resolution per input. */
async function resolveAll(deps: AddPapersDeps, parsed: Parsed[], stage: StagePdf | undefined): Promise<Resolution[]> {
    // Stryker disable next-line LlmLogical: p.doi is a normalizeDoi result (non-empty), so `&& p.doi` is always true after the kind test. (A `.trim()` before `.toLowerCase()` is equally a no-op, but it is a method mutant on the expression that also has observable ones, so it is left to survive.)
    const dois = parsed.flatMap(p => (p.kind === 'doi' ? [p.doi.toLowerCase()] : []));
    // Stryker disable next-line llm: p.arxiv is an ArxivId object, always truthy once p.kind is 'arxiv'.
    const arxivIds = parsed.flatMap(p => (p.kind === 'arxiv' ? [p.arxiv.id] : []));
    const limit = pLimit(3);
    const [doiRound1, arxivRound1, pages] = await Promise.all([
        lookup(deps.metadata.lookupDois, dois),
        lookup(deps.metadata.lookupArxiv, arxivIds),
        Promise.all(parsed.map(async (p, index) => (p.kind === 'url' ? limit(async () => fetchPageFor(deps, p.url, index, stage)) : undefined))),
    ]);

    const pageIds = pages.map(page => (page?.kind === 'html' ? pageIdentifier(page.meta) : undefined));
    // Stryker disable next-line LlmArgument: pageDois is used only as the ids argument of lookup(), which de-duplicates with a Set before calling the service, so a DOI listed twice in the array changes no call and no result. Other LlmArgument mutants of this line are observable and are pinned by add-papers.test.ts "reports a page naming a DOI already in the library as existing".
    const pageDois = pageIds.flatMap(id => (id?.kind === 'doi' ? [id.doi.toLowerCase()] : [])).filter(doi => !dois.includes(doi));
    const pageArxiv = pageIds.flatMap(id => (id?.kind === 'arxiv' ? [id.arxiv.id] : [])).filter(id => !arxivIds.includes(id));
    const [doiRound2, arxivRound2] = await Promise.all([lookup(deps.metadata.lookupDois, pageDois), lookup(deps.metadata.lookupArxiv, pageArxiv)]);
    // Stryker disable next-line LlmLogical: doiResult is only called with a lowercased normalizeDoi result, which is never the empty string, so the `|| doi === ''` arm never fires.
    const doiResult = (doi: string) => fromLookup(dois.includes(doi) ? doiRound1 : doiRound2, doi, 'Crossref');
    const arxivResult = (id: string) => fromLookup(arxivIds.includes(id) ? arxivRound1 : arxivRound2, id, 'arXiv');
    const accessDate = zoteroTimestamp(deps.now());

    const lookups: Lookups = { doi: doiResult, arxiv: arxivResult };

    return parsed.map((p, index): Resolution => {
        if(p.kind === 'invalid') {
            return { status: 'failed', error: p.error };
        }
        if(p.kind === 'doi') {
            const result = doiResult(p.doi.toLowerCase());
            return 'itemType' in result ? withKeys(result, [doiIdentityKey(p.doi)]) : result;
        }
        if(p.kind === 'arxiv') {
            const result = arxivResult(p.arxiv.id);
            return 'itemType' in result ? withKeys(result, [arxivKey(p.arxiv)]) : result;
        }
        return resolveUrlInput(p.url, pages[index]!, pageIds[index], lookups, accessDate);
    });
}

interface Lookups {
    doi:   (doi: string) => Resolution | MappedItem
    arxiv: (id: string) => Resolution | MappedItem
}

/** A URL input: a PDF becomes a minimal document; a page resolves through the identifier it names, else its own metadata. */
function resolveUrlInput(url: string, page: Page, id: ReturnType<typeof pageIdentifier>, lookups: Lookups, accessDate: string): Resolution {
    if(page.kind === 'error') {
        return { status: 'failed', error: page.error };
    }
    if(page.kind === 'pdf') {
        return withKeys(withRequestedUrl(pdfDocument(page.finalUrl, accessDate), url, page.finalUrl), [], page.directPdf);
    }
    const { meta } = page;
    let resolved: MappedItem | Resolution | undefined;
    let identifierKey: string | undefined;
    if(id?.kind === 'doi') {
        resolved = lookups.doi(id.doi.toLowerCase());
        identifierKey = doiIdentityKey(id.doi);
    } else if(id?.kind === 'arxiv') {
        resolved = lookups.arxiv(id.arxiv.id);
        identifierKey = arxivKey(id.arxiv);
    }
    // An identifier the page names but Crossref/arXiv cannot resolve falls back to the page's own metadata.
    const mapped = withRequestedUrl(resolved !== undefined && 'itemType' in resolved ? resolved : meta.item, url, page.finalUrl);
    const pdfCandidates = [...new Set([...mapped.pdfCandidates, ...meta.item.pdfCandidates])];
    // The requested link needs no key here: it is the final address, or `extra` notes it.
    return withKeys({ ...mapped, pdfCandidates }, [urlIdentityKey(page.finalUrl), identifierKey]);
}

/** Union-find over shared identity keys: each input's representative is the first input it shares a key with, transitively. */
function groupDuplicates(resolutions: Resolution[]): { root: number[], keysOf: Map<number, Set<string>> } {
    const root = resolutions.map((_, i) => i);
    const find = (i: number): number => {
        let r = i;
        // Stryker disable next-line llm: root[x] <= x always holds (root starts as the identity, and the only writes are root[max(a, b)] = min(a, b) on two roots and root[i] = find(i), which never exceeds i), so `root[r] !== r` and `root[r] < r` are the same test.
        while(root[r] !== r) {
            r = root[r]!;
        }
        return r;
    };
    const owner = new Map<string, number>();
    for(const [i, resolution] of resolutions.entries()) {
        if(!('keys' in resolution)) {
            continue;
        }
        for(const key of resolution.keys) {
            const other = owner.get(key);
            if(other === undefined) {
                owner.set(key, i);
                continue;
            }
            const [a, b] = [find(other), find(i)];
            root[Math.max(a, b)] = Math.min(a, b);
        }
    }
    const keysOf = new Map<number, Set<string>>();
    for(const [i, resolution] of resolutions.entries()) {
        root[i] = find(i);
        if('keys' in resolution) {
            const keys = keysOf.get(root[i]) ?? new Set<string>();
            for(const key of resolution.keys) {
                keys.add(key);
            }
            // Stryker disable next-line llm: the loop is ascending and root[i] <= i, so the group's root has already stored its Set; `keys` is that same Set (mutated in place above), and triage reads keysOf only for root indexes, so also storing it under a member's own index changes nothing it reads.
            keysOf.set(root[i], keys);
        }
    }
    return { root, keysOf };
}

/** The first library item with each key that `keysOf` gives it. */
export function libraryIndex(items: ZoteroItem[], keysOf: (data: ZoteroItemData) => Iterable<string>): Map<string, ZoteroItem> {
    // Stryker disable next-line llm: libraryIndex's result is only ever read with .get(key) for identity keys (`doi:`, `arxiv:`, `url:` or `metadata:` prefixed, never the empty string), so an extra '' entry is never looked up.
    const index = new Map<string, ZoteroItem>();
    for(const item of items) {
        for(const key of keysOf(item.data)) {
            if(!index.has(key)) {
                index.set(key, item);
            }
        }
    }
    return index;
}

function isDeleted(data: Record<string, unknown>): boolean {
    return data.deleted === true || data.deleted === 1;
}

/** The template of each distinct item type, or why Zotero did not give one. */
export async function loadTemplates(client: ZoteroClient, itemTypes: string[]): Promise<Map<string, Record<string, unknown> | Error>> {
    const types = [...new Set(itemTypes)];
    return new Map(await Promise.all(types.map(async (type): Promise<[string, Record<string, unknown> | Error]> => {
        try {
            return [type, await client.getItemTemplate(type)];
        } catch (error) {
            return [type, error instanceof Error ? error : new Error(String(error))];
        }
    })));
}

async function buildItems(client: ZoteroClient, entries: { index: number, mapped: MappedItem }[], options: AddPapersOptions): Promise<({ item: NewItemData } | { error: string })[]> {
    const templates = await loadTemplates(client, entries.map(entry => entry.mapped.itemType));
    return entries.map((entry) => {
        const template = templates.get(entry.mapped.itemType)!;
        if(template instanceof Error) {
            return { error: `no Zotero template for ${entry.mapped.itemType}: ${template.message}` };
        }
        return {
            item: fitToTemplate(entry.mapped, template, {
                // Stryker disable next-line LlmNullish: both operands are arrays, which are always truthy, so `??` and `||` choose the same value.
                tags:        options.tags ?? [],
                // Stryker disable next-line LlmNullish: both operands are arrays, which are always truthy, so `??` and `||` choose the same value.
                collections: options.collectionKeys ?? [],
            }),
        };
    });
}

/** Tries each candidate URL in order; the first PDF wins. */
async function findPdf(deps: AddPapersDeps, candidates: string[]): Promise<{ bytes: Uint8Array, url: string } | { pdf: string }> {
    if(candidates.length === 0) {
        return { pdf: 'no_candidate' };
    }
    let lastError: unknown;
    for(const url of candidates) {
        try {
            // eslint-disable-next-line no-await-in-loop -- sequential by design: stop at the first candidate that is a PDF
            const fetched = await deps.fetchPdf(url);
            return { bytes: fetched.bytes, url: fetched.finalUrl };
        } catch (error) {
            lastError = error;
        }
    }
    return { pdf: `failed: ${errorMessage(lastError)}` };
}

async function attachFound(deps: AddPapersDeps, added: { index: number, key: string, resolution: ResolvedPaper }[], results: PaperResult[], stage: StagePdf): Promise<void> {
    const limit = pLimit(3);
    const found = await Promise.all(added.map(async ({ index, resolution }) => limit(async () => {
        if(resolution.directPdf !== undefined) {
            return resolution.directPdf;
        }
        const outcome = await findPdf(deps, resolution.mapped.pdfCandidates);
        return 'pdf' in outcome ? outcome : stageRemotePdf(stage, index, outcome.url, outcome.bytes);
    })));
    const toStore: { index: number, key: string, pdf: StagedPdf }[] = [];
    for(const [i, entry] of added.entries()) {
        const outcome = found[i]!;
        if('pdf' in outcome) {
            results[entry.index]!.pdf = outcome.pdf;
        } else {
            toStore.push({ index: entry.index, key: entry.key, pdf: outcome });
        }
    }
    const stored = await storePdfs(deps.client, toStore.map(entry => ({
        parentKey: entry.key,
        title:     'Full Text PDF',
        ...entry.pdf,
    })), deps.now);
    for(const [i, entry] of toStore.entries()) {
        results[entry.index]!.pdf = stored[i]!.pdf;
    }
}

async function run(deps: AddPapersDeps, papers: PaperInput[], options: AddPapersOptions, stage: StagePdf | undefined): Promise<PaperResult[]> {
    const results: PaperResult[] = papers.map(input => ({ input, status: 'failed' }));
    const parsed = papers.map(input => parseInput(input));
    if(parsed.every(p => p.kind === 'invalid')) {
        // Stryker disable next-line llm: this branch runs only when every parsed input is 'invalid', and an 'invalid' entry always carries a string `error`, so String() is the identity and `?? input` never falls through.
        return papers.map((input, i) => ({ input, status: 'failed', error: (parsed[i] as { error: string }).error }));
    }

    const scanning = deps.client.scanTopItems()
        .then((scan): Scan => ({ items: scan.items }))
        .catch((error: unknown): Scan => ({ error: errorMessage(error) }));
    const resolutions = await resolveAll(deps, parsed, stage);
    const toCreate = triage(resolutions, await scanning, results);
    await createAndAttach(deps, toCreate, options, results, stage);
    return results;
}

type Scan = { items: ZoteroItem[] } | { error: string };

type ToCreate = { index: number, resolution: ResolvedPaper }[];

/** Fills each input's result from its resolution, duplicates and the library scan; returns the inputs to create. */
function triage(resolutions: Resolution[], scan: Scan, results: PaperResult[]): ToCreate {
    const { root, keysOf } = groupDuplicates(resolutions);
    const library = 'items' in scan ? libraryIndex(scan.items, data => identityKeys(data as IdentitySource)) : undefined;
    const toCreate: ToCreate = [];
    for(const [index, resolution] of resolutions.entries()) {
        const result = results[index]!;
        if(!('mapped' in resolution)) {
            Object.assign(result, { status: resolution.status }, resolution.error === undefined ? {} : { error: resolution.error });
            continue;
        }
        result.title = resolution.mapped.fields.title ?? '';
        result.itemType = resolution.mapped.itemType;
        if(library === undefined) {
            result.error = `${UNAVAILABLE}: ${(scan as { error: string }).error}; nothing was added`;
        } else if(root[index] !== index) {
            Object.assign(result, { status: 'duplicate', duplicateOfInput: root[index]! });
        } else if(!markExisting(result, keysOf.get(index)!, library)) {
            toCreate.push({ index, resolution });
        }
    }
    return toCreate;
}

/** Marks `result` as `exists` when any of its keys is in the library; returns whether it did. */
export function markExisting(result: object, keys: Set<string>, library: Map<string, ZoteroItem>): boolean {
    const existing = [...keys].map(key => library.get(key)).find(item => item !== undefined);
    if(existing === undefined) {
        return false;
    }
    const title = existing.data.title;
    Object.assign(result, { status: 'exists', key: existing.key, itemType: existing.data.itemType, inTrash: isDeleted(existing.data) }, typeof title === 'string' ? { title } : {});
    return true;
}

/** One create for every new parent, then their PDFs (or `skipped`). */
async function createAndAttach(deps: AddPapersDeps, toCreate: ToCreate, options: AddPapersOptions, results: PaperResult[], stage: StagePdf | undefined): Promise<void> {
    const built = await buildItems(deps.client, toCreate.map(entry => ({ index: entry.index, mapped: entry.resolution.mapped })), options);
    const creatable = toCreate.flatMap((entry, i) => {
        const item = built[i]!;
        if('error' in item) {
            results[entry.index]!.error = item.error;
            return [];
        }
        return [{ ...entry, item: item.item }];
    });

    // No early `creatable.length === 0` guard: an empty batch already no-ops all the way down
    // (`ZoteroClient#create` chunks nothing and sends no request, and `storePdfs` returns early
    // too), so the guard was a pure micro-optimisation with no observable effect to test.
    let created: ZoteroWriteResult<ZoteroItemData> = { successful: [], unchanged: [], failed: [] };
    let problem = 'Zotero returned no result for this item';
    try {
        created = await deps.client.createItems(creatable.map(entry => entry.item));
    } catch (error) {
        // Zotero may have stored the papers, also behind a refusal: it can answer the repeat of a write that a 503 hid.
        problem = errorMessage(error);
    }
    for(const failure of created.failed) {
        results[creatable[failure.index]!.index]!.error = failure.message;
    }
    const added = created.successful.map((success) => {
        const entry = creatable[success.index]!;
        Object.assign(results[entry.index]!, { status: 'added', key: success.key });
        return { index: entry.index, key: success.key, resolution: entry.resolution };
    });
    const reported = new Set([...created.successful, ...created.unchanged, ...created.failed].map(entry => entry.index));
    for(const [writeIndex, entry] of creatable.entries()) {
        if(!reported.has(writeIndex)) {
            Object.assign(results[entry.index]!, { status: 'unconfirmed', error: `${problem}. It may already exist; search the library before adding it again.` });
        }
    }

    if(stage === undefined) {
        for(const entry of added) {
            results[entry.index]!.pdf = 'skipped';
        }
    } else {
        await attachFound(deps, added, results, stage);
    }
}

/** Adds papers under the shared lock; results are per input, in input order. */
export async function addPapers(deps: AddPapersDeps, papers: PaperInput[], options: AddPapersOptions): Promise<PaperResult[]> {
    return deps.lock(async () => withPdfStaging(async stage => run(deps, papers, options, options.attachPdf ? stage : undefined)));
}
