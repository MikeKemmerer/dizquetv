# Security and upgrade audit

Audit snapshot: 2026-12-08. This is a review of the personal `MikeKemmerer/dizquetv` fork only. No production service, Plex server, real token, media inventory, backup, or private configuration was accessed. The draft is not a deployment or merge approval.

## Baseline and upstream integration

The fork's `main` baseline is `ce3778317079a380942a02f91ff1b18cf159bf16` (2026-09-22). Upstream `main` currently points to the same commit. The baseline application source matches the upstream `1.5.5` tag; differences at that point are repository policy, workflow, and documentation files. No local tags or lockfile existed at the start of this work.

| Upstream change | Benefit | Security impact | Migration / compatibility | Decision |
| --- | --- | --- | --- | --- |
| `1.5.5`, `196033844ac9abfa32819653d221b3fff2696677` | Stable baseline; small migration and FFmpeg settings fixes | No additional security change identified in the tag diff | Existing behavior and data format | Already the application baseline |
| `1.6.0`, `483ace42d29f615858874b41bff15d5bcda48269` (release labels itself **edge**) | Program seek/end support, filler selection changes, guide improvements, future-start UI changes | No security fix established by the release notes | Cross-cutting UI, channel persistence, guide, scheduling, and playback changes; must retain ordering and start-time semantics | Deferred as a unit until channel round-trip, 1.5.5 fixture, schedule, and guide tests exist. No behavior silently removed |
| `1.7.0`, `d99eda2ccf1515cbb20cebf0c1c0bdec69a885f1` (**edge**) — Plex proxy | Moves Plex access through dizqueTV | Server-side token handling and a new credentialed proxy route expand the trust boundary | Changes browser-to-Plex routing and requires fake-token proxy tests plus saved-server migration coverage | Evaluated; deferred, not blindly copied |
| `1.7.0` — FFmpeg discovery/path configuration | Environment/database path selection and common-path discovery | Upstream uses shell-based `exec` for `-version`; its Windows fallback calls non-standard `String.contains`. The upstream development branch also removes existing path validation/lock checks | Environment precedence, old saved settings, Windows paths, and executable packaging all need tests | Kept current setting/migration model. This change replaces the current `exec` call with `execFile` and a timeout; discovery changes deferred |
| `1.7.0` — Plex-imported/synchronized fillers | Imports Plex collections/playlists and refreshes on a timer | Introduces scheduled outbound Plex requests and new persisted import metadata | Affects filler persistence, refresh timing, channel references, and migration. Upstream `FillerService.deleteFiller()` also calls an unqualified `channelService` rather than `this.channelService` | Deferred pending data migration and mocked-collection/synchronization tests |
| Upstream `development`, `5888558a9d6c28e753f728b86a8a78020f7c9f33` (`1.7.1-development`) | Fixes an immediate custom-show library refresh | Its FFmpeg settings changes remove path validation and locking | Not a stable release; no full migration/build evidence | Deferred; removing the path guard is not acceptable for this audit |

Release notes: [1.6.0](https://github.com/vexorian/dizquetv/releases/tag/1.6.0) and [1.7.0](https://github.com/vexorian/dizquetv/releases/tag/1.7.0) explicitly call these edge releases and recommend 1.5.5 for a more stable experience.

## Changes made

- Image uploads now require one filename without path separators or traversal segments, await the file write, and return a generic server error. Multipart files are capped at 25 MiB, and the unauthenticated upload route is limited to 30 requests per client IP per minute. This keeps the current upload name/URL behavior for valid names.
- FFmpeg version checks now use `execFile(path, ['-version'])` with a five-second timeout; the path is no longer interpolated into a shell command.
- Replaced the deprecated `request` package with the existing Axios client for Plex API calls and image-cache downloads. Plex requests keep their token in the header, do not follow redirects, and use bounded timeouts. Image caching now performs one streamed download with a 25 MiB cap.
- Updated Axios to 1.22.0, `i18next-http-backend` to 4.1.2, and `unzipper` to 0.12.5. Removed `i18next-fs-backend`: the server ships one English catalog, now loaded directly from `locales/server/en.json` by `src/services/configure-server-i18n.js`. Server language selection is limited to that bundled catalog, removing filesystem locale loading rather than merely restricting its paths.
- Added an npm lockfile and a root `merge` override to 2.1.1 for `diskdb` 0.1.17. `diskdb`'s old nested `merge` 1.2.1 had a prototype-pollution advisory; the installed API was checked against a synthetic database update regression. `i18next` is now 26.3.4; its patched syntax is incompatible with Node 12.
- Modernized default and NVIDIA container builds to Node 24.23.0, lockfile-based `npm ci`, Ubuntu 24.04 FFmpeg 9.0.2 images, and direct `node index.js` startup. The binary builder also uses Node 24 and `npm ci`. The incompatible Node 12 Nexe build has been replaced by portable archives bundling Node 22.23.5; see the README for platform and FFmpeg limitations.
- Removed the direct `uuid` dependency and use the existing `random-js` UUID v4 implementation with its `nodeCrypto` engine. A UUID 11.1.1 trial built successfully but its optional-chaining syntax failed in the Node 12 packaged executable; the replacement preserves cryptographically secure random UUIDs without that incompatibility.
- Updated `JSONStream` from 1.0.5 to 1.3.5 and `express-rate-limit` from 5.5.1 to 6.7.0. The latter is the last 6.x release line declaring Node 12.9 compatibility; newer versions require at least Node 14. These changes do not modernize the remaining legacy dependencies or resolve the outstanding npm advisories.
- Uploaded and cached images are served with `nosniff` and a sandboxed Content Security Policy. Raster uploads continue to display inline; non-raster uploads, including SVG, are served as downloads. Cached responses are inline only for recognized raster content types; other types, including SVG, are downloads. This is a deliberate compatibility change for active content and applies to previously stored files too; it does not prevent server-side image-cache requests.
- The owner added a Node 24 read-only PR validation workflow after earlier workflow updates were blocked by permissions. Existing publication triggers were not changed.

### Development dependency follow-up

- The existing `merge` override pins 2.1.1. Diskdb uses its supported two-argument shallow merge, exercised by the database update regression.
- Nodemon's `minimatch` override pins 11.0.12 despite its declared 10.x range. Nodemon uses the named `minimatch` function and supported options; the package's Node requirement is compatible with the project's Node >=22.12.0. This verifies the APIs used, not general cross-major compatibility.
- Browserify and Watchify were replaced with esbuild. Browser-first resolution and explicit browser conditions preserve CommonJS package exports; Vue uses its browser-compatible ESM bundler build and default feature flags. The browser i18next compatibility test exercises Vue and the backend together. The now-unused elliptic alias override was removed.

## Dependency, runtime, and build inventory

| Layer | Before | After / status |
| --- | --- | --- |
| Actual instance/runtime | Node 12.16.2 (provided context) | Unchanged; no production action. Node 12 is end-of-life and must not be treated as a supported target |
| Docker builder/runtime | `node:12.18-alpine3.12` / `node:14-alpine3.14`; Nexe bundles Node 12.16.2 | Default and NVIDIA images use Node 24.23.0 and locked `npm ci`. Portable archives bundle Node 22.23.5; previous Linux Nexe results apply only to earlier dependencies |
| FFmpeg | Actual instance 4.3.5; Docker uses `jrottenberg/ffmpeg:4.3-ubuntu1804` and `4.3-nvidia1804` | Docker images now use `jrottenberg/ffmpeg:9.0.2-ubuntu2404` and `9.0.2-nvidia2404`. Both images served `/api/version` and passed a synthetic MPEG-TS transcode/`ffprobe` check using MPEG-2 video and AC-3 audio. NVIDIA GPU acceleration was not tested. The actual instance remains FFmpeg 4.3.5; no production action was taken |
| `request` / Axios | `request` 2.88.2; Axios 0.21.4 | `request` removed; Axios 1.22.0 |
| Upload rate limiter | None; prior audit added `express-rate-limit` 5.5.1 | `express-rate-limit` 6.7.0, declaring Node >=12.9.0. An actual Node 12 Linux Nexe artifact returned HTTP 429 on the 31st synthetic upload request. Version 6.8 and later require Node >=14 |
| JSON streaming | `JSONStream` 1.0.5 | `JSONStream` 1.3.5. A synthetic channel programs HTTP regression verifies streamed JSON and order; an earlier Linux Nexe artifact built and started before the Node 12-incompatible upgrades |
| i18next | Core 20.6.1; filesystem backend 1.2.0; HTTP backend 1.4.5 | Core 26.3.4; filesystem backend removed and the sole bundled English server catalog loaded in memory; HTTP backend 4.1.2 |
| `unzipper` | 0.10.14 | 0.12.5 |
| `diskdb` merge | `diskdb` 0.1.17 + nested `merge` 1.2.1 | `diskdb` unchanged; nested `merge` overridden to 2.1.1 |
| UUID generation | `uuid` 9.0.1 | Direct `uuid` removed; existing `random-js` generates UUID v4 using its `nodeCrypto` engine. UUID 11.1.1 failed to parse in Node 12.16.2; the Linux Nexe artifact was tested with synthetic filler/show creation after replacement |
| Discovery and legacy packages | AngularJS 1.8.3, `ng-i18next`, `node-ssdp` 4.0.1, i18next 20.6.1, Nexe 3.3.7 | AngularJS was removed; `node-ssdp` 6.0.0 removes vulnerable `ip` and requires Node >=22.12.0. Nexe was removed |
| Development/build dependencies | Babel 7, Browserify 16, Watchify 3, old commitlint and CLI tools | Babel 8, esbuild, current commitlint/CLI tools and a lockfile v3. Nexe and Browserify/Watchify were removed along with their advisory chains |
| Build lockfile | None; `package-lock.json` was ignored | npm lockfile v3 tracked and used with `npm ci` in default/NVIDIA Docker builds and the binary builder. Dependency resolution is reproducible for these builds; this does not establish that every artifact or platform is supported |
| GitHub Actions | Existing build/publish workflows use older action versions and publish on their existing triggers | The owner added a read-only PR validation workflow; existing publish workflows were not modified and image publication was not run |

The npm manifest and lockfile are therefore **not fully modernized**. The application now requires Node >=22.12.0, and legacy standalone binaries cannot run the upgraded dependencies. Action upgrades, further Vue migration verification, and testing on all archive/GPU platforms remain required. These are deliberately not represented as complete.

Remaining direct-version decisions from `npm outdated`:

| Dependency | Current | Newer version examined | Reason deferred |
| --- | --- | --- | --- |
| `express-rate-limit` | 6.7.0 | 8.7.5 | Major-version request and proxy behavior needs compatibility testing |
| `body-parser` | 1.20.9 | 2.4.0 | Major-version request-body behavior needs compatibility testing |
| `express` | 4.22.3 | 5.3.0 | Major route and error-handling changes require migration and tests |
| `quickselect` | 2.0.0 | 3.0.0 | The newer package is ESM-only; the current server uses CommonJS |

## Security findings

Severity reflects the issue/advisory, not proof that a particular deployment is exploitable. Confidence distinguishes source-confirmed paths from dependency scanner output whose app-specific reachability was not established.

| # | Severity | File | Lines | Vulnerability | Confidence |
| --- | --- | --- | --- | --- | --- |
| 1 | HIGH | `src/api.js` | 366-400 | Upload handler previously used the client filename in a path under the database images directory. The upload route has no application authentication, so a network-reachable caller could submit a path-bearing filename or repeatedly trigger disk writes. Fixed by rejecting path components, awaiting the write, limiting uploads to 30 requests per client IP per minute, capping files at 25 MiB, and returning a generic error. Focused regressions verify rejection, valid-file placement, and HTTP 429 after the limit. | Confirmed source flaw and fixed regression |
| 2 | CRITICAL | Former `nexe` → `download` → `decompress` build chain | Former dependencies | npm audit reported archive traversal, arbitrary-file-write, and hardlink/symlink extraction advisories in `decompress` 4.2.1. No attacker-controlled archive input to the old release build was demonstrated. | Advisory remediated by removing Nexe and its dependency chain |
| 3 | HIGH | Previously `package.json` (`angular`, `angular-sanitize`, `ng-i18next`) | Former runtime dependencies | npm audit reported multiple AngularJS 1.8.3 client-side advisories, including XSS/sanitization and denial-of-service issues. The Vue entrypoint no longer loads AngularJS and its npm integrations have been removed. No specific vulnerable template/data path was proven. | Advisory remediated by runtime dependency removal; Vue feature parity remains under verification |
| 4 | HIGH | `package.json` (`node-ssdp`); `package-lock.json` (`ip`) | Runtime dependencies | npm audit reported the `ip` address-classification advisory through node-ssdp 4.0.1. Node-ssdp 6.0.0 removes `ip`; local tuner discovery compatibility was checked with synthetic tests. No app-specific exploit was reproduced. | Advisory remediated by dependency upgrade; real-device interoperability unverified |
| 5 | MEDIUM | `src/services/uuid.js`; `package.json` | 1-3; dependencies | UUID 9.0.1's buffer-bounds advisory was removed with the direct dependency. All existing v4 call sites now use the existing `random-js` implementation with `nodeCrypto`. Regression tests exercise UUID formatting and synthetic filler/show persistence, and the Linux Node 12 binary created both via HTTP. | Advisory remediated by removal; production audit no longer lists UUID |
| 6 | MEDIUM | `package.json` (`i18next`) | Runtime dependencies | npm audit reported inherited-object recursion in i18next versions before 26.3.4. Core is now 26.3.4; its syntax is incompatible with Node 12. Static locale configuration did not establish a reachable attacker-controlled merge. | Advisory remediated by dependency upgrade |
| 7 | HIGH | `src/api.js`; `src/xmltv.js`; `src/services/cache-image-service.js` | 337-340, 753-763; 120-125; 31-39, 87-92 | An unauthenticated caller able to access the API can set a program icon and enable image caching; guide generation registers the URL and an image-cache request fetches it, following redirects and serving its content. This can reach unintended internal endpoints. A destination allowlist and redirect/DNS enforcement would change local Plex artwork access and needs an explicit compatibility policy. No external target was tested. | Source-confirmed request path; exploit not exercised; unresolved |
| 8 | MEDIUM | `src/api.js`; `src/plex.js` | 90-96; request methods | The unauthenticated foreign-status endpoint constructs a Plex client from caller-supplied server data and makes an outbound request. This exposes a limited success/failure response for arbitrary destinations. Restricting destinations or requiring authentication affects Plex server discovery and needs an explicit compatibility policy. | Source-confirmed request path; exploit not exercised; unresolved |
| 9 | HIGH | `index.js`; `src/services/uploaded-image-static.js` | image static routes; 1-31 | An unauthenticated caller could upload HTML/SVG and cause active content to be served from the application origin. Cached remote content could also have an active MIME type. Responses now have `nosniff` and sandboxed CSP; non-raster types are served as attachments. Tests exercise HTML, SVG, raster files, encoded paths and cache MIME handling. SVG artwork is no longer displayed inline on these routes. | Source-confirmed serving path; response hardening tested with local synthetic files |
| 10 | HIGH | `web/services/plex.js`; `src/xmltv.js` | Plex metadata mapping; guide icon generation | Imported Plex artwork URLs contain the Plex access token in the query string. With image caching disabled, the guide emits these URLs, exposing the token to anyone able to read it. Existing stored program data can also contain these URLs. Replacing them requires a compatible authenticated artwork proxy and a migration for existing data; it is not fixed by the Vue transition. | Source-confirmed data flow; no real token or Plex service was used; unresolved |
| 11 | CRITICAL | `src/api.js`; `src/services/channel-service.js`; `src/dao/channel-db.js` | Channel save/delete routes and file operations | An unauthenticated caller able to reach the API could supply a path-bearing channel number to the delete route and delete a JSON file outside the channel directory. Save and delete now reject noncanonical channel numbers and numbers outside 0–9999 before database access; invalid HTTP requests receive 400. Synthetic HTTP and database-spy regressions cover traversal rejection. This also rejects previously accepted malformed or out-of-range channel identifiers. | Source-confirmed path and fixed regression; no real files targeted |

Other verified dependency remediations: `request` and older Axios findings were removed by the Axios migration; the `unzipper` Zip Slip advisory was addressed by its patched version; the `diskdb` nested merge advisory was addressed by the 2.1.1 override; and the filesystem backend's critical advisory was eliminated by removing the backend from server locale loading. A full `npm audit` after the build-tool migration reported **0 vulnerabilities**, down from 24 affected packages. A clean dependency audit does not establish that the application is secure.

The application still exposes its API, configuration, streaming, and Plex-management routes without authentication and listens on all interfaces. The README says it is intended for private use and warns against exposing its ports. This audit does not claim that deployment boundary is safe; keep the service on a trusted network behind an appropriate firewall/reverse proxy.

## Verification

### Follow-up to the eight PR review findings

This follow-up was run on 2026-12-09. It supersedes earlier preliminary
statements in this audit where the results below differ.

1. **Docker context and image contents:** `Dockerfile:7-22`,
   `Dockerfile-nvidia:7-22`, and `.dockerignore:1-131` use explicit source
   staging and a deny-by-default context. `tests/docker-playback.js:15-19,37-53`
   seeds only synthetic `.env`, backup/config, and stray-file sentinels;
   `tests/docker-playback.js:138-194` checks the build stage, final filesystem,
   and every exported image layer. `npm run test:container` passed locally on
   Docker 28.0.4, including startup, generated-media playback, restart, and
   cleanup. The same check first failed on GitHub Docker 29.4.2 because its
   image-save manifest did not match the test's assumed layout; the corrected
   parser and fixtures now cover Docker-save and OCI manifests. Docker 29 itself
   has not yet been rerun with the correction.
2. **Multipart memory bounds:** `src/api.js:369-403` places the route limiter
   before `src/services/parse-image-upload.js:8-114`; the parser allows one
   25 MiB image, one file, bounded fields/parts, streams to a unique temporary
   file, and removes rejected partials. `tests/regression.js:86-226` exercises
   a valid upload, duplicate files, extra fields, an oversized file, and
   temporary-file cleanup against a loopback HTTP server.
   `npm test` passed.
3. **Plex timeline rejection:** `src/plexTranscoder.js:433-451` catches the
   rejected Axios promise and logs no credential-bearing URL. The synthetic
   rejection regression in `tests/regression.js:551-571` awaits the rejected
   request, asserts that `updatePlex()` resolves `false`, advances its local
   progress once, and never logs the synthetic Plex token. `npm test` passed.
4. **Plex transport credential sanitization:** `src/plex.js:56-76` replaces
   rejected Axios errors with a new sanitized error. The local fake-request
   regression in `tests/regression.js:531-549` verifies status failure and
   confirms captured logs exclude the synthetic token. `npm test` passed.
5. **Node engine range:** `package.json:68-70` and `README.md:56-58` require
   Node `^22.18.0 || >=24.11.0`. `npm exec --yes --package=node@22.18.0 -- bash
   -c 'node --version && npm ci --engine-strict --no-audit --no-fund'` passed
   at Node 22.18.0; CI's `npm ci` also passed on Node 24.22.3. No claim is made
   for Node 22.12.0, which is outside the supported engine range.
6. **Atomic image cache:** `src/services/cache-image-service.js:87-126` writes
   to a unique temporary path and renames only after successful streaming.
   `tests/regression.js:518-529` interrupts a synthetic download, checks that
   neither final nor temporary files remain, and confirms a subsequent retry
   writes the full image and metadata. `npm test` passed.
7. **Legacy channel IDs:** `src/services/channel-service.js:4-13` accepts
   nonnegative safe integers without the former 9999 ceiling. The
   `tests/vue-channel-ondemand.js:28-39,65-80` regression accepts deletion of
   ID 10000 and rejects unsafe integers and path-like identifiers. `npm test`
   passed.
8. **Active on-demand renumbering:** `src/services/on-demand-service.js:116-157`
   snapshots the current program position and saves the renumbered destination
   paused, rather than relying on viewer callbacks keyed by the deleted source
   number. `tests/vue-channel-ondemand.js:123-168` fixes time, verifies the
   five-minute played offset, deletes the old ID and sends a stop callback,
   then reuses the old ID and sends a delayed callback. It verifies the reused
   number resolves to the current channel and neither callback changes the
   paused destination. `npm test` passed. This checks the service behavior with
   synthetic callbacks, not simultaneous live playback during channel edits.

Docker archive parsing is covered by `node tests/docker-image-archive.js`:
fixtures exercise Docker-save `manifest.json`, nested OCI `index.json` with
multiple image manifests, and malformed, empty-index, and empty-layer-list
rejection. It also asserts every fixture layer is visited; `npm test` and
`npm run test:container` run these fixtures. On the locally available Docker
28.0.4, the corrected container integration passed. GitHub run
48233632822 attempt 2 passed `ci-build-test`, `ci-browser`, `ci-migration`,
`ci-package`, and `ci-dependencies`; `ci-container` failed on Docker 29.4.2
before layer scanning. The owner will rerun the workflow after this follow-up.
The Docker 29 archive is not available in this environment, so that runner
version remains an explicit verification gap.

### PR validation follow-up

The following opt-in commands complement `npm test`; they use synthetic data.
They do not require production credentials or services.

- `npm run test:browser` — passed in headless Chromium: channel creation, Plex
  library selection, save/edit/reload, guide navigation and player link
  generation against a loopback mock. It does not play media in the browser or
  test a real Plex server. Install Chromium with `npx playwright install
  --with-deps chromium` where necessary.
- `npm run test:migration` — three tests passed: synthetic version 805
  idempotence, version 802 upgrade and API round trips using the actual router
  and services. XMLTV settings were checked for migration preservation, not
  API updates. These fixtures are not a substitute for testing a private backup.
- `npm run test:scale` — passed with 40,000 synthetic programs through the Vue
  schedule editor and channel save serialization, without a timing threshold.
  The editor handoff is mocked. A separate real time-slot service check uses
  all 40,000 inputs and verifies a deterministic one-day result of 719 episodes;
  it does not generate all 40,000 or establish full-size DOM performance.
  `npm run test:migration` also invokes this scale test for CI.
- `npm run test:container` — passed a local Docker build and network-isolated
  application startup. Generated picture and audio were streamed through
  `/stream` and `/video`, decoded and checked, including FFmpeg process cleanup
  after disconnect and persistence across a container restart. CPU only; GPU
  acceleration remains untested. No ports were published and no image pushed.
- `npm run test:package` and `npm run test:package:all` — passed Linux archive
  and synthetic startup verification and macOS/Windows archive structure and
  checksum checks. These longer checks must be run before releases; actual
  Windows/macOS startup and hardware-specific paths remain unverified.
- `npm ci --no-audit --no-fund`, `npm test`, `npm run build`, `npm run compile`,
  and `npm audit --audit-level=info` — passed; the audit reported zero
  vulnerabilities at this run. Clean audit output does not establish security.
  `npm run test:dependencies` runs the full audit at the `info` threshold: the
  reviewed exception baseline is empty, so every advisory fails the check and
  npm reports all findings. Registry and audit errors also fail; no advisory is
  suppressed. Any future exception requires an explicit reviewed baseline.

The owner committed `.github/workflows/pr-validation.yml` with six non-publishing
PR checks and a separately dispatched all-platform packaging job.
`docs/pr-validation.workflow.txt` is the earlier non-executable proposal, not
the active workflow. Successful checks on `main` are not yet established. The
existing release workflow still refers to obsolete Nexe filenames and must not
be treated as a verified release path.

Initial state:

- `node --version`: v22.23.5 in the disposable development environment; Docker builder/runtime image Node is v24.23.0; the provided actual-instance baseline is Node 12.16.2.
- No dependencies or lockfile were present initially.
- Initial `npm test` failed because the script was a placeholder (`Error: no test specified`).

After changes:

- `npm ci --no-audit --no-fund` — passed from the tracked lockfile with lifecycle scripts enabled.
- `npm test` — passed. Tests use synthetic filenames, a local fake Plex HTTP server/token, a local synthetic image endpoint, a temporary fake FFmpeg executable, and a temporary diskdb directory.
- `npm run build` — passed.
- `npm run compile` — passed (1 entry file and 41 source files).
- `node index.js` using a fresh temporary database and `PORT=0` — reached the HTTP listen stage and ran the empty-database migration sequence from version 0 to 805. It was stopped after smoke verification.
- `docker build --pull -f Dockerfile -t dizquetv-audit-check:local .` and `docker build --pull -f Dockerfile-nvidia -t dizquetv-audit-nvidia:local .` — both image builds passed using the v3 lockfile and `npm ci`.
- Default and NVIDIA container smoke — both isolated containers served `/api/version` reporting dizqueTV 1.5.5, Node 24.23.0, and FFmpeg 9.0.2. Both generated a one-second synthetic MPEG-TS stream (MPEG-2 video/AC-3 audio), and `ffprobe` identified both codecs. This checks CPU transcoding only; NVIDIA GPU acceleration was not exercised.
- Binary builder — Node 24 `npm ci` build with Nexe 3.3.7 produced the Linux target and ran through the fresh synthetic database migration from version 0 to 805, reaching the HTTP listen stage before a 15-second smoke timeout initiated graceful shutdown. Nexe 5.0.0-beta.4 instead failed at startup with `SyntaxError: Error parsing /home/node/app/node_modules/diskdb/lib/package.json: Unexpected end of JSON input`; it was reverted. No Windows/macOS executable test was performed.
- Not tested: representative real 1.5.5 data-directory migration, channel save/read/order/startTime round trips against a full representative backup, schedule/filler/guide behavior beyond focused fixtures, Plex proxy/import synchronization, real Plex endpoints or credentials, stream cleanup through the application player, NVIDIA GPU acceleration, or packaged Windows/macOS binaries.

Additional verification: a clean `npm ci`, `npm test`, `npm run build`, and `npm run compile` passed after the UUID and image-response changes. The Linux Nexe 3.3.7 binary built and started using a synthetic database, and synthetic filler and custom-show creation both returned HTTP 201 and UUID v4 IDs. UUID 11.1.1 was separately tried and failed to parse in Node 12.16.2; it was not retained.

Dependency follow-up: `npm ci --no-audit --no-fund`, `npm test`, `npm run build`, and `npm run compile` passed with `JSONStream` 1.3.5 and `express-rate-limit` 6.7.0. The default container built with the updated lockfile and reported Node 24.23.0. A Docker-built Linux Nexe artifact reported Node 12.16.2 and returned HTTP 429 on the 31st synthetic upload request. `/api/version` reported FFmpeg `Error` in the binary-builder image because it does not include FFmpeg; this was not a transcoding test. Windows/macOS binaries were not tested. `npm audit` remained at 30 findings overall and six production findings.

Standalone replacement investigation: a temporary `@yao-pkg/pkg` 6.26.3 Linux x64 build including the public, resources and locale assets started with a fresh synthetic database and reported Node 24.23.0. The home page, frontend bundle, English catalog, show and filler listing endpoints returned HTTP 200; synthetic show and filler creation returned IDs. FFmpeg was unavailable, so streaming and transcoding were not verified. A Windows x86 build could not be produced on the Linux host because the tested packager's Node 24 x86 binary was absent from its cache and it could not cross-build that target. macOS and Windows x64 were not verified. Adding this packager also introduced a high-severity development dependency finding in `tar` 7.5.24; archive exploitation through this build was not tested. The trial dependency was removed, and the existing release artifacts remain unchanged.

The frontend entrypoint now mounts the Vue 3 shell for all eight routes. AngularJS and its npm integrations are no longer runtime dependencies; unused Angular controllers, directives, extensions, templates, views, Vue bridge, and API service dependency-injection wrappers have been removed. Schedule parity characterization is retained as explicit fixtures, and the Vue shell and API tests use the framework-independent client factories. Third-party attribution for removed extensions is recorded below. Standalone archives replace Nexe; their cross-platform runtime compatibility remains to be verified. Synthetic browser tests exercised navigation, channel and collection editing, settings, mocked Plex import, and schedule generation; they do not establish exhaustive feature parity or production compatibility. On-demand behavior, Plex authentication, playback, packaged binaries, and real data migrations still require verification. The remaining security findings above are not fixed by the Vue transition.

The full dependency audit reports zero vulnerabilities after removing the affected build-tool chains. The owner-added CI workflow includes a dependency gate. The existing binary-release workflow still expects obsolete Nexe filenames and must be updated before publishing the new archives.

### Retired frontend attribution

The retired AngularJS frontend included angular-drag-and-drop-lists v2.1.0,
https://github.com/marceljuenemann/angular-drag-and-drop-lists
(Copyright (c) 2014 Marcel Juenemann; Copyright (c) 2014–2017 Google Inc.),
angular-lazy-load (Copyright (c) 2014 Paweł Wszoła), and angularjs Scroll Glue
v2.1.0, https://github.com/Luegg/angularjs-scroll-glue.

The MIT license notice for the first two projects is:

> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

## Staging, backup, and rollback

No upgrade has been deployed. Before any later owner-run transition:

1. Stop the existing instance and make a protected backup of its data directory or volume. Keep the backup and any real Plex configuration private and outside git, CI logs, and issue attachments.
2. Make a separate staging copy; never run two versions against the same directory. Keep staging on an isolated port/interface and do not upload its real configuration to the cloud agent or CI.
3. Test the candidate against synthetic fixtures first, then have the owner validate the private staging copy: saved channel order/start times, guide, fillers, Plex browsing/auth, stream and FFmpeg startup/cleanup.
4. Preserve the untouched original backup until validation is complete. For rollback, stop the candidate and restore the original data copy with the original build; do not point both versions at the same live data.

### References

- [Node.js release schedule](https://nodejs.org/about/releases/) — Node 24 is the LTS target selected for CI; this does not change the bundled production runtime.
- [FFmpeg release information](https://ffmpeg.org/download.html) — current stable candidate cited above; not a compatibility claim.
- [Upstream 1.5.5](https://github.com/vexorian/dizquetv/tree/1.5.5), [1.6.0](https://github.com/vexorian/dizquetv/tree/1.6.0), [1.7.0](https://github.com/vexorian/dizquetv/tree/1.7.0), and [development](https://github.com/vexorian/dizquetv/tree/development).
