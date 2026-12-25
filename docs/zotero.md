# Zotero (#157)

Izzy works in one Zotero library: the shared, private group "Izzy-Craig Collab". Izzy manages it on their own, also the items that Craig added. There are no approval cards.

## Turning it on

1. In the 1Password app, put the API key into the field `zotero-api-key` of the item `Isambard` in the vault `Agent Services`. Never put it into a command line.
2. Once for each runtime directory: add `zotero-files/` to `scratch/.gitignore`, so that downloaded papers stay out of Izzy's own repository. Only Craig and Izzy change files there.
3. Restart Izzy. The start makes no call to Zotero, so it does not show whether the key works.
4. Check: ask Izzy to list the collections of the library.

## Turning it off

1. Empty the field `zotero-api-key`. **Do not delete the field**: without it `op run` stops, and nothing starts.
2. Restart Izzy. Success: they have no Zotero tools.
3. Nobody has tested whether `op run` accepts an empty field. If Izzy does not start, remove the line `ZOTERO_API_KEY=…` from `isambard.op.env` in the checkout that Izzy starts from, and start them again.

The change in step 3 is a local edit of a tracked file. Never commit it. While it is there, `bun run deploy:running` refuses to deploy: put the line back first.

## Optional settings

An empty value counts as unset.

| Variable | Default | Meaning |
|---|---|---|
| `ZOTERO_GROUP_ID` | `6692257` | The only library that the client can address. |
| `ZOTERO_USER_ID` | `21862647` | Izzy's user ID. It only marks items as `addedBy: izzy`. |
| `ZOTERO_MAX_STORED_FILE_BYTES` | `52428800` (50 MiB) | The largest file to download, to upload or to fetch as a PDF. |
| `ZOTERO_CROSSREF_MAILTO` | unset | An email address that is sent to Crossref with each request, for better service. |

## What Izzy can and cannot do

- **Only this group.** The key could also reach Izzy's personal library, but the code does not address it.
- **Trash only.** Izzy can move items and collections to the group's Trash and restore them. They cannot delete anything for good or empty the Trash. **To undo a deletion**, restore it in Zotero, or ask Izzy.
- **No blind overwrites.** If Craig changed an item after Izzy read it, Izzy's edit of its fields, creators or text is refused as a conflict. Changes of tags and collections are merged.
- **Duplicates.** Before Izzy adds something, the whole library, with the Trash, is searched for the same DOI, arXiv ID or URL. An item that somebody else adds at the same moment can still become a duplicate.
- **`unconfirmed` means that nobody knows** whether Zotero saved the item. Look in the library before Izzy tries again. After a failed upload an empty attachment can remain.
- **Files.** Izzy reads and writes local PDFs only below their working directory. A web address must be on a host that the browser allowlist permits.
- **Quota.** Uploads count against Craig's Zotero storage plan. A call can use up to 1,000 MiB of temporary disk space.

## One-off live smoke check

The unit tests use fakes only. This check **writes to the shared library**, so do it only with Craig's agreement. Use a throwaway script outside the repository, and read the key with `op read` into a variable. Never print it.

1. Create a collection `izzy-smoke`.
2. `addPapers` with `{arxivId: "1706.03762"}` into that collection. Its PDF (2.2 MB) must be attached.
3. `attachPdfs` with the URL of that PDF on the new item. Compare the attachment's `version` and `md5` before and after: the version must rise, and `md5` must be set.
4. `addPapers` again with the same arXiv ID: it must say `exists`.
5. `getItems` on the paper, then `downloadAttachments`: the `md5` must match.
6. `updateItems`: add and remove a tag. Then edit a field with an old version: it must report a conflict.
7. `writeNotes`, then rename the collection with `manageCollections`.
8. `trashOrRestore`: trash, restore, and trash again, for the item and for the collection.
9. Leave both in the Trash, and record the results on #157.
