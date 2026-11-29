# City hero overrides

Implemented locally 29.11.2026; not deployed. Routes are mounted before the SPA fallback.

- `GET /location/city-hero`: public map keyed by MongoDB Location ID. `Cache-Control: no-store`.
- `POST /location/city-hero/:id`: authenticated administrator only, multipart with exactly one `data` JSON field and optional `image` file. Checks administrator role against the current user record using the existing middleware.
- `GET /location/city-hero/:id/history?before=<revision>`: authenticated administrator only; immutable snapshots, newest first, 25 per page. Response `{ versions: [{ revision, createdAt, action, state, restoredFrom? }], nextBefore: string|null, currentRevision: string|null }`. `before` is exclusive and must identify a known successful revision; pass `nextBefore` from the prior page. Unknown/malformed cursors return 400. The immutable chain keeps pagination stable during new writes (currentRevision always reflects the head read for that request). Actions: `save`, `reset`, `restore`, `legacy`, `original`. State uses the public override shape, including the snapshot revision. The baseline has revision `original`, createdAt null and state `{deleted:true}`; it represents bundled defaults and is always the oldest entry. Pristine cities expose only this entry and currentRevision null. Legacy current state is exposed as action `legacy` and archived before its first mutation; unavailable pre-feature changes cannot be reconstructed.
- `POST /location/city-hero/:id/restore`: authenticated administrator only; JSON `{ "revision": "<current UUID or null>", "targetRevision": "<entry UUID or original>" }`. Returns a new public override/revision. Restores exactly the stored partial override, attribution, desktop/mobile crop and image URL, without merging current state. Restoring original or a reset snapshot returns deleted:true. Each restore adds a new entry with restoredFrom and never erases newer versions. Stale current revision returns 409, unknown/nonreachable target returns 404. Bundled-original bytes/attribution remain owned by the frontend bundle, as before.
- `DELETE /location/city-hero/:id`: authenticated administrator, JSON `{ "revision": "<current UUID>" }`.

The POST response is the saved partial override, including its new UUID `revision`. A first write supplies `revision: null`; later mutations supply the exact last-read revision. Conflicts return 409. Deletion returns and retains `{ "revision": "<new UUID>", "deleted": true }`. Public GET includes these tombstones: clients must use bundled defaults while retaining the tombstone revision for a later write. This prevents stale requests from resurrecting deleted overrides. After a lost response, refresh GET before retrying.

Metadata fields: `title`, `author`, `author_url`, `source_page`, `license`, `license_url`, `rights_note` (public text, maximum 1500 characters; other text at most 2000). `crop` and `mobile_crop` each contain numeric `x`, `y` in 0..100 and optional numeric `zoom` in 1..3 (default 1). Unknown fields, wrong types and invalid values return 400. URLs must be HTTP(S), without embedded credentials; the server does not fetch submitted URLs.

Crop-only overrides need no file or metadata. Clients merge their bundled record with the partial override. Omitted metadata preserves existing values. Explicit empty strings for `author_url` and `rights_note` clear those fields, including inherited bundled values; clients must retain these empty override values during merging. Empty strings for required attribution fields do not overwrite existing values. A replacement file requires a fresh nonempty title, author, source_page, license and license_url; optional old attribution and rights_note are removed on replacement. New images do not inherit old metadata.

Image input: maximum 12 MiB, JPEG/PNG/WebP only, maximum 40 million decoded pixels, single frame. Sharp decodes and re-encodes as WebP, strips metadata, normalizes orientation and bounds output to 3200x2400 without enlargement. Each file receives a unique UUID name, returned as `/images/city-hero/<uuid>.webp`. URLs are same-origin absolute paths. Files are served immutable; cache-busting is by new filename.

Storage: `cityheros` keeps the current partial override plus private history metadata (sequence, timestamp, action, predecessor, optional restoredFrom); the public list shape is unchanged. `cityheroarchives` stores only previously observed successful heads as immutable documents keyed by `<location ID>:<revision>`, with a unique `{cityId:1,sequence:-1}` index. Legacy heads without metadata are sequence 1 / action legacy / predecessor original. There is no per-city count limit or growing array. History synthesizes the current entry from the captured head and queries older entries by indexed sequence, excluding that head if another writer archives it concurrently. Restore and cursor validation use direct city/revision lookups, not chain traversal.

Before a head CAS, archive the previous successful head idempotently. An archive failure prevents the CAS and precedes image creation. No candidate snapshot is inserted into the archive. The head CAS is the single commit point, including first-write duplicate-ID races; standalone MongoDB is supported without transactions. A lost acknowledgement is resolved by reading current head, then directly looking up the candidate revision in the archive: another writer must archive that successful revision before advancing head. If neither proves success, return an error and refresh GET before retrying. Historical files are never removed by replacement, reset or restore. Only definitively losing uploads are removed; an uncertain operation's file is retained. The archive may already contain the current successful head after a losing operation, and queries intentionally exclude this duplicate.

Files live in `CITY_HERO_UPLOAD_DIR`, default `uploads/city-hero` relative to the backend repository. Configure a persistent, writable absolute directory and back up both collections plus media; multiple backend instances must share media. Production env/secrets are not part of git. No S3 credentials or external operations are used. Crashes and unknown CAS outcomes may leave orphan candidate files, but cannot create candidate archive entries. There is intentionally no timeout-based cleanup: establish that pending writes cannot commit (e.g. drained/stopped writers), then reconcile ALL archive and current-head media references before deleting orphan files. Never reconcile against current overrides alone.

## Local regression

Requires installed dependencies, Node supporting the built-in test runner/fetch, and a local `mongod` binary. From this worktree run:

```sh
npm run test:city-hero
```

The test creates its own temporary database directory, launches a separate MongoDB on a random localhost port, starts real Express routes, signs fixture JWTs and inserts synthetic users/cities. It never loads any env file, uses no production database, sends no mail/payment requests, and removes fixtures on completion.

Verified through actual HTTP and temporary standalone MongoDB: public GET, database-backed admin role and revocation; crop-only writes, default zoom; JSON/ID/URL/crop/file validation; upload/decode/static media; attribution preservation/explicit clearing, replacement metadata, exact 12 MiB boundary; concurrent replacement and first creation, losing-file cleanup and archive retention; reset/tombstone/replay/recreation; history authorization and exact snapshot restore, original baseline, legacy migration; exclusive pagination; unknown CAS without candidate archives; archive failure preventing head updates; lost acknowledgement recovery even after a subsequent writer advances head; concurrent history/head archive consistency; unknown-upload file retention. A 1000-version fixture verifies all 41 pages with at most 165 Mongo queries and oldest-version restore with at most 6 queries. The final local run passed all 20 tests. Production behavior and persistence configuration remain unverified.

## Existing isolated browser preview

The session-specific harness is outside git at `/tmp/giv-city-hero-admin-preview/server.cjs`. It mounts the real routes above, explicitly connects to `mongodb://127.0.0.1:27396/giv_city_hero_preview`, sets a generated local JWT secret and uses `/tmp/giv-city-hero-admin-preview/uploads`. It blocks mail and all unrelated application routes. If the session's temporary MongoDB is still running, restart the harness with:

```sh
NODE_PATH='/home/jetgreen/Desktop/===ЗАКАЗЫ===/gorodaivesi_project/IWantATripServer/node_modules' node '/tmp/giv-city-hero-admin-preview/server.cjs'
```

Backend: `http://127.0.0.1:44396`. Frontend proxy: `http://localhost:4396`. This harness and its seeded city fixtures are temporary session artifacts, not a supported production entrypoint. The regression command above is the self-contained reproducible check from git.
