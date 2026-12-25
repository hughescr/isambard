# Zotero (#157)

Izzy works in one Zotero library: the shared group **"Izzy-Craig Collab"** (group 6692257, private, owned by Craig; Izzy's account `isambard`, user 21862647, is a plain member). Izzy manages that library on its own, including items Craig added. There are no approval cards. The architecture summary is in [architecture.md](architecture.md#platform-integrations); this page is for the operator.

## Turning it on

The integration is off until the `ZOTERO_API_KEY` environment variable is set. Izzy gets it from the `zotero-api-key` field of the 1Password item `Isambard` in the vault `Agent Services`, through the reference in `isambard.op.env` that `bun run start` (`scripts/start.sh`) passes to `op run`. Put the API key in that field in the 1Password app, so it never appears in a command line where `ps` could see it.

Then restart Izzy. Both the conversation and perch sessions get the `zotero` MCP server and `mcp__zotero__*` in their allowed tools. Startup makes no Zotero call, so a Zotero outage never blocks startup.

To turn Zotero off, leave the `zotero-api-key` field of the 1Password item `Isambard` empty, then restart. The field must still exist, because `op run` fails on a reference to a missing field. The loader treats an empty value as not configured. Whether `op run` accepts a reference to a field that exists but is empty is unverified. If `op run` refuses to start, remove the `ZOTERO_API_KEY` line from `isambard.op.env` in this checkout, then restart. That is a local edit of a tracked file. It blocks the fast-forward deploy when that file changes upstream, so it must never be committed.

The key never appears in logs, error messages or tool output, and it is only ever sent to `api.zotero.org`. Uploads to and downloads from Zotero's storage host carry no Zotero header.

## Optional overrides

| Env var | Default | Meaning |
|---|---|---|
| `ZOTERO_GROUP_ID` | `6692257` | The only library the client can address (`/groups/<id>`). |
| `ZOTERO_USER_ID` | `21862647` | Izzy's user id; used only to label items as `addedBy: izzy`. |
| `ZOTERO_MAX_STORED_FILE_BYTES` | `52428800` (50 MiB) | Largest file downloaded from Zotero storage, uploaded from a local file, or fetched by URL as a PDF. |
| `ZOTERO_CROSSREF_MAILTO` | unset | An email address sent to Crossref in the User-Agent, for its "polite" pool. |

An empty override counts as unset. URL fetches use the browser host allowlist, but Zotero's own byte caps: a URL PDF is capped by `ZOTERO_MAX_STORED_FILE_BYTES` (50 MiB by default, with exactly-at-cap files accepted), and HTML is read up to 1 MiB. The Zotero server does not require browser byte caps. Each URL hop has 30 seconds for DNS, connection and response headers. The body can take longer as long as bytes keep arriving: it times out after 30 seconds without progress. The entire fetch, including DNS and redirects, has a five-minute ceiling.

A URL fetch connects only to the host's checked DNS answers, but it is given all of them, so a host whose IPv6 address is unreachable from here is still fetched over IPv4. It refuses HTTP 206 (Partial Content), even if the response begins like a PDF.

arXiv ids go through the arXiv export API, falling back to the `arxiv.org/abs/<id>` page (one request per id, read through its `citation_*` tags) when the API is throttled (429), failing (5xx) or breaks mid-transfer (a network error, timeout, or a body that fails to read). Any other API error, such as a 400, is reported without a fallback. Both paths give the same item (a `preprint` with the `10.48550/arXiv.<id>` DOI, `arXiv:<id>` archive id and abs URL), so duplicate detection treats them alike; the abs page has no journal reference, and a journal DOI it lists appears only as `Published version DOI:` in `extra`. All arXiv requests share arXiv's 3 s spacing, and an integer `Retry-After` is honoured per host and held in memory (a restart clears it, a later shorter one never shortens it, and nothing waits it out): during an API cooldown lookups go straight to the abs pages, and during an abs cooldown a lookup that needs the fallback fails at once. When both fail the error names both.

## What Izzy can and cannot do

The eleven tools: `searchLibrary`, `getItems` (fields, abstract, child notes, attachments, and Craig's reader highlights and comments), `listCollections`, `addPapers` (DOI via Crossref, arXiv id via the arXiv API, or URL), `addItems` (up to 50 items from metadata Izzy supplies, for documents with none of those, such as a local report; `attachPdfs` then adds the file), `attachPdfs`, `downloadAttachments` (to `zotero-files/<key>/` under Izzy's working directory), `updateItems`, `writeNotes`, `manageCollections`, and `trashOrRestore`.

Rules the code enforces:
- **Only the shared group.** The client builds only `/groups/<ZOTERO_GROUP_ID>/...` paths plus the global item-template endpoint. The key can also reach Izzy's personal library, but nothing in the code addresses `/users/...`.
- **Trash only.** The client has no DELETE or PUT verb. "Delete" means moving an item or collection to the group Trash, which Craig can restore from. Izzy never empties the Trash. After a PDF upload fails, the tool tries to move the attachment to the Trash, but only if a fresh read shows it unchanged and still empty.
- **No blind overwrites.** Edits to fields, creators, note text, or a collection's name or parent need the version Izzy read. If Craig changed the object since, nothing is written and Izzy gets a conflict naming who changed it. Tag and collection-membership changes are merged into the current item. `updateItems` replaces the whole creator list, so read the full, structured list from `getItems` first. `searchLibrary` shows only a short display string.
- **Batched writes.** Every create or update is one request per 50 objects. Zotero's `Backoff` and `Retry-After` are honoured across both sessions; a wait longer than a minute fails the call instead of stalling. A request-level 412 saying the write token was already used means the write may already have been applied: re-read before retrying. Other 412s are conflicts.
- **No duplicates.** `addPapers` and `addItems` check the whole library, Trash included, for the same DOI, arXiv id or URL before creating anything. When a link redirects, the item keeps the final address (or the address that Crossref or arXiv gives), and a `Requested URL:` line in `extra` keeps the link without any credentials or fragment, so adding the link again finds the item even if the link leads to a new address each time. A final address is stored without its username and password too. `addItems` also treats two items as the same when their item type, title, date and creators agree (ignoring case and surrounding spaces) and at least one of the two has no such identifier. It takes the inputs in order, comparing each with the library and then with the inputs before it, so two inputs with different identifiers can both be reported as duplicates of one that has none and is itself added. One with none that is not added does not link them. If the check cannot run, nothing is added. The check cannot see an item that another person adds between the scan and the write.
- **No silent repeats.** `addItems` chooses each item's key beforehand and sends it as a new object. The client may repeat the same request after a rate limit or a 503, with the same keys and write token, and that cannot create a second item. After any error (a timeout, say), and for an item refused as a conflict, the tool reads the keys back once. An item that is there is `added`. One that is not is `failed` if the error proves that Zotero refused the request (a 4xx other than 408, 409, 412 and 429), and otherwise `unconfirmed`: the tool cannot tell whether Zotero saved it, and gives the key to look for before trying again. If the keys cannot be read back, every item in question is `unconfirmed`. `addPapers` sends no keys of its own, so after any failed create each new paper is `unconfirmed`, with the reason and the advice to search the library first.
- **Bad input.** An `addItems` item that is wrong for its item type fails alone. A call that does not match the tool's input schema is refused whole, before any request. This includes unknown properties on `addItems` and `updateItems` items or creators; put item metadata in `fields` unless the schema gives it a dedicated property. Both tools require each creator to have either a nonblank `name` or a nonblank `lastName` with an optional `firstName`, never both forms.
- **Untrusted content.** Abstracts, notes, annotations, web pages and PDFs are third-party data. Tool results say so, note text Izzy writes is escaped, and downloaded file names are sanitised with a forced extension.
- **Contained files.** Local PDFs for upload are read, and downloads written, only under Izzy's working directory, without following symlinks at any level (`utils/contained-fs.ts`). On a platform other than macOS or Linux the two file tools fail closed and the other tools keep working.

If the attachment batch could not be created, `addPapers` and `attachPdfs` return a PDF failure for each affected input; `addPapers` still returns the parent items it added. If Zotero saved the attachment items but its answer was lost, empty attachments may remain. Check the parents with `getItems` before retrying.

Storage used by uploads counts against Craig's Zotero storage plan. Both tools stage PDFs in a private OS temporary directory so they can keep the attachment metadata write batched without holding the whole batch in memory. Per call, at most three PDF loads or two uploads hold payloads at a time, plus transient copies. Temporary disk use can reach 1000 MiB for `addPapers` or 500 MiB for `attachPdfs` at the default file-size cap. The tool removes its staging files when the call finishes. It logs removal failures without hiding the Zotero results. An abrupt process termination can leave files for the OS's temporary-file cleanup.

## Hand-off for the runtime directory

Add `zotero-files/` to `scratch/.gitignore` (next to `attachments/`), so downloaded papers stay out of Izzy's own repository. That directory is Craig's and Izzy's to manage.

## One-off live smoke check

Unit tests use fakes only. Before relying on the integration, run a one-off check against the real group. It writes to the shared library, so run it only with Craig's go-ahead, from a throwaway script outside the repo, with the key read through `op read` into a variable (never printed):

1. Create a collection `izzy-smoke`.
2. `addPapers` with `{arxivId: "1706.03762"}` into that collection. Its 2.2 MB PDF is under the default Zotero file-size cap and should attach, no longer exercising the "too large" path.
3. `attachPdfs` with that PDF's URL on the new item (or a local PDF under the Zotero file-size cap). Record the attachment's `version` and `md5` before and after, to confirm that registering an upload bumps the version and sets `md5` (the failed-upload cleanup relies on this).
4. `addPapers` again with the same arXiv id: expect `exists`.
5. `getItems` on the paper (children and attachment), then `downloadAttachments` (the md5 must match).
6. `updateItems`: add and remove a tag, then edit a field with a stale version to see the conflict.
7. `writeNotes`, then a `manageCollections` rename.
8. `trashOrRestore`: trash, restore, and trash again, for the item and for the collection. If Zotero rejects `deleted` on collections, the tool reports an error; it never falls back to a DELETE.
9. Leave both in the Trash. Craig empties it if he wants to.

Record the results on #157.
