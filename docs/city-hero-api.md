# City hero overrides

Implemented locally 29.11.2026; not deployed. Routes are mounted before the SPA fallback.

- `GET /location/city-hero`: public map keyed by MongoDB Location ID. `Cache-Control: no-store`.
- `POST /location/city-hero/:id`: authenticated administrator only, multipart with exactly one `data` JSON field and optional `image` file. Checks administrator role against the current user record using the existing middleware.
- `DELETE /location/city-hero/:id`: authenticated administrator, JSON `{ "revision": "<current UUID>" }`.

The POST response is the saved partial override, including its new UUID `revision`. A first write supplies `revision: null`; later mutations supply the exact last-read revision. Conflicts return 409. Deletion returns and retains `{ "revision": "<new UUID>", "deleted": true }`. Public GET includes these tombstones: clients must use bundled defaults while retaining the tombstone revision for a later write. This prevents stale requests from resurrecting deleted overrides. After a lost response, refresh GET before retrying.

Metadata fields: `title`, `author`, `author_url`, `source_page`, `license`, `license_url`, `rights_note` (public text, maximum 1500 characters; other text at most 2000). `crop` and `mobile_crop` each contain numeric `x`, `y` in 0..100 and optional numeric `zoom` in 1..3 (default 1). Unknown fields, wrong types and invalid values return 400. URLs must be HTTP(S), without embedded credentials; the server does not fetch submitted URLs.

Crop-only overrides need no file or metadata. Clients merge their bundled record with the partial override. Omitted metadata preserves existing values. Explicit empty strings for `author_url` and `rights_note` clear those fields, including inherited bundled values; clients must retain these empty override values during merging. Empty strings for required attribution fields do not overwrite existing values. A replacement file requires a fresh nonempty title, author, source_page, license and license_url; optional old attribution and rights_note are removed on replacement. New images do not inherit old metadata.

Image input: maximum 12 MiB, JPEG/PNG/WebP only, maximum 40 million decoded pixels, single frame. Sharp decodes and re-encodes as WebP, strips metadata, normalizes orientation and bounds output to 3200x2400 without enlargement. Each file receives a unique UUID name, returned as `/images/city-hero/<uuid>.webp`. URLs are same-origin absolute paths. Files are served immutable; cache-busting is by new filename.

Storage: the `cityheroes` MongoDB collection contains only overrides/revisions, keyed uniquely by existing Location ID. Files live in `CITY_HERO_UPLOAD_DIR`, default `uploads/city-hero` relative to the backend repository. Configure a persistent, writable absolute directory and include it in backups; multiple backend instances must share this directory. Production env/secrets are not part of git. No S3 credentials or external operations are used.

CAS atomically verifies revision in MongoDB, including first-write duplicate-ID races. Replaced/deleted files and losing concurrent uploads are cleaned up when their outcome is known. If MongoDB loses acknowledgement, the service reads its unique revision to determine whether the write committed. It returns the confirmed saved record if available; otherwise it preserves the candidate file and returns an error. A crash or unknown database outcome can leave an orphan; cleanup must reconcile filenames against current database references, with a grace interval for in-flight writes. Never delete candidate files merely because an ambiguous operation errored.

## Local regression

Requires installed dependencies, Node supporting the built-in test runner/fetch, and a local `mongod` binary. From this worktree run:

```sh
npm run test:city-hero
```

The test creates its own temporary database directory, launches a separate MongoDB on a random localhost port, starts real Express routes, signs fixture JWTs and inserts synthetic users/cities. It never loads any env file, uses no production database, sends no mail/payment requests, and removes fixtures on completion.

Verified through actual HTTP and temporary MongoDB: public GET, database-backed admin role and role revocation; partial crop-only writes/default zoom; malformed JSON/ID/URL/crop/file size/type validation; upload/decode/static media; required empty metadata preservation, explicit optional field clearing (also bundled), exact 12 MiB multipart acceptance and oversized rejection; concurrent image replacement and cleanup; lost MongoDB acknowledgement recovery; delete/tombstone/replay rejection/recreation. Tests inject one lost acknowledgement after a real committed MongoDB write. Production behavior and production persistence configuration remain unverified.

## Existing isolated browser preview

The session-specific harness is outside git at `/tmp/giv-city-hero-admin-preview/server.cjs`. It mounts the real routes above, explicitly connects to `mongodb://127.0.0.1:27396/giv_city_hero_preview`, sets a generated local JWT secret and uses `/tmp/giv-city-hero-admin-preview/uploads`. It blocks mail and all unrelated application routes. If the session's temporary MongoDB is still running, restart the harness with:

```sh
NODE_PATH='/home/jetgreen/Desktop/===ЗАКАЗЫ===/gorodaivesi_project/IWantATripServer/node_modules' node '/tmp/giv-city-hero-admin-preview/server.cjs'
```

Backend: `http://127.0.0.1:44396`. Frontend proxy: `http://localhost:4396`. This harness and its seeded city fixtures are temporary session artifacts, not a supported production entrypoint. The regression command above is the self-contained reproducible check from git.
