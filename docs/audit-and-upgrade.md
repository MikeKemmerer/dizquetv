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
- Updated Axios to 1.22.0, `i18next-http-backend` to 4.1.2, and `unzipper` to 0.12.5. `i18next-fs-backend` remains at 1.2.0 because 2.7.3 fails at runtime in the Node 12 executable (`Cannot find module 'node:fs'`). Server-side language selection is restricted to the bundled English locale; this reduces untrusted locale-path exposure but does not remediate the backend advisory.
- Added an npm lockfile and a root `merge` override to 2.1.1 for `diskdb` 0.1.17. `diskdb`'s old nested `merge` 1.2.1 had a prototype-pollution advisory; the installed API was checked against a synthetic database update regression. `i18next` itself remains at 20.6.1 because the newer resolved release uses syntax that the existing bundled Node 12 executable cannot parse.
- A Node 24 read-only CI workflow was prepared but could not be pushed: the GitHub App rejected the branch update because it lacks `workflows` permission. No workflow files or existing publication triggers were changed. Add CI after repository authorization permits workflow updates.

## Dependency, runtime, and build inventory

| Layer | Before | After / status |
| --- | --- | --- |
| Actual instance/runtime | Node 12.16.2 (provided context) | Unchanged; no production action. Node 12 is end-of-life and must not be treated as a supported target |
| Docker builder/runtime | `node:12.18-alpine3.12` / `node:14-alpine3.14`; Nexe bundles Node 12.16.2 | Unchanged. The Docker build resolves dependencies using npm 6 from `package.json` only, ignores the committed lockfile, and warns that some dependencies require Node 18+. A clean image build alone does not establish runtime support |
| FFmpeg | Actual instance 4.3.5; Docker uses `jrottenberg/ffmpeg:4.3-ubuntu1804` and `4.3-nvidia1804` | Unchanged and not certified against a current release. Upstream 1.6 calls FFmpeg 4.4.5 its baseline. FFmpeg 9.0.2 is the current stable release in this audit snapshot, but this application has not been tested against it |
| `request` / Axios | `request` 2.88.2; Axios 0.21.4 | `request` removed; Axios 1.22.0 |
| Upload rate limiter | None | `express-rate-limit` 5.5.1, selected because newer v6.11.2 requires Node >=14 while the packaged executable is Node 12 |
| i18next | Core 20.6.1; filesystem backend 1.2.0; HTTP backend 1.4.5 | Core remains 20.6.1 for Node 12 syntax compatibility; filesystem backend remains 1.2.0 because 2.7.3 fails in the bundled Node 12 executable; HTTP backend 4.1.2. Server locale selection is restricted to `en`, but the filesystem-backend advisory remains unresolved |
| `unzipper` | 0.10.14 | 0.12.5 |
| `diskdb` merge | `diskdb` 0.1.17 + nested `merge` 1.2.1 | `diskdb` unchanged; nested `merge` overridden to 2.1.1 |
| Remaining legacy direct packages | AngularJS 1.8.3, `ng-i18next`, `node-ssdp` 4.0.1, UUID 9.0.1, Nexe 3.3.7, Browserify 16, Watchify 3, old commitlint and packaging dependencies | Deferred. The current executable target is Node 12; for example, `node-ssdp` 6 requires Node >=22.12 and cannot be adopted safely without replacing/testing the Nexe runtime and all packaging modes |
| Build lockfile | None; `package-lock.json` was ignored | npm lockfile v3 tracked and used by `npm ci` in CI. The legacy Dockerfile does not copy it and uses npm 6, so Docker dependency resolution remains non-reproducible |
| GitHub Actions | Existing build/publish workflows use older action versions and publish on their existing triggers | Unchanged: this GitHub App lacks `workflows` permission, so the proposed read-only PR/push verification workflow could not be included. Existing publish workflows were not modified; image publication was not run |

The npm manifest and lockfile are therefore **not fully modernized**. A supported Node LTS transition, replacement for Nexe, action upgrades, AngularJS migration, supported FFmpeg baseline, and reproducible container/binary builds remain required. These are deliberately not represented as complete.

## Security findings

Severity reflects the issue/advisory, not proof that a particular deployment is exploitable. Confidence distinguishes source-confirmed paths from dependency scanner output whose app-specific reachability was not established.

| # | Severity | File | Lines | Vulnerability | Confidence |
| --- | --- | --- | --- | --- | --- |
| 1 | HIGH | `src/api.js` | 364-398 | Upload handler previously used the client filename in a path under the database images directory. The upload route has no application authentication, so a network-reachable caller could submit a path-bearing filename or repeatedly trigger disk writes. Fixed by rejecting path components, awaiting the write, limiting uploads to 30 requests per client IP per minute, capping files at 25 MiB, and returning a generic error. Focused regressions verify rejection, valid-file placement, and HTTP 429 after the limit. | Confirmed source flaw and fixed regression |
| 2 | CRITICAL | `package.json`; `package-lock.json` (`nexe` → `decompress`) | 54; lock entry `node_modules/decompress` | npm audit reports archive traversal/arbitrary-file-write advisories in the Nexe build dependency chain. This is a build-time dependency used by binary packaging; no app-runtime attacker-controlled archive path was demonstrated. Nexe replacement/build compatibility is unresolved. | Advisory confirmed; attack reachability through this fork's build inputs unverified |
| 3 | HIGH | `package.json` (`angular`) | 19 | npm audit reports multiple AngularJS 1.8.3 client-side advisories. AngularJS is end-of-life and has no fixed release. No specific vulnerable template/data path was proven in this audit. | Advisory confirmed; app-specific exploitability unverified |
| 4 | HIGH | `package.json` (`node-ssdp`) | 36 | npm audit reports the `ip` address-classification advisory through node-ssdp 4.0.1. The application uses SSDP for local tuner discovery; no exploitable path was reproduced. The patched major requires a newer runtime than the current Nexe binary. | Advisory confirmed; reachability unverified |
| 5 | MODERATE | `package.json` (`uuid`) | 39 | UUID 9.0.1 advisory concerns buffer bounds for UUID versions accepting caller-supplied output buffers. Repository call sites use UUID v4 without a caller buffer; no affected call was found. | Advisory confirmed; affected call path not found |
| 6 | MODERATE | `package.json` (`i18next`) | 28 | npm audit reports inherited-object recursion in i18next versions before 26.3.4. The newer release fails on the existing Node 12 bundled executable due to unsupported syntax, so the compatible version is retained; static locale configuration did not establish a reachable attacker-controlled merge. | Advisory confirmed; app-specific reachability unverified |
| 7 | CRITICAL | `package.json` (`i18next-fs-backend`) | 30 | npm audit reports path traversal/arbitrary file read or overwrite and prototype-pollution advisories in backend 1.2.0. The backend 2.7.3 update was smoke-tested and failed on bundled Node 12 (`Cannot find module 'node:fs'`); it was reverted. Server i18next now accepts only the bundled `en` locale and has no `saveMissing` option, limiting the locale and missing-key paths, but this is not a patched dependency and does not establish that all advisory paths are unreachable. Upgrade remains blocked on a tested runtime/packaging transition. | Advisory confirmed; reachability reduced by configuration but not fully verified; unresolved |
| 8 | HIGH | `src/services/cache-image-service.js` | 30-39, 87-92 | The unauthenticated image-cache route fetches a previously registered URL and follows up to three redirects. If an attacker can influence a registered XMLTV/program image URL, this may permit server-side requests to unintended hosts. Existing Plex/local-network artwork behavior makes a blanket private-address block compatibility-sensitive; no third-party or production target was tested. | Fetch path confirmed; attacker-controlled registration prerequisites and exploitability not fully verified; unresolved |

Other verified dependency remediations: `request` and older Axios findings were removed by the Axios migration; the `unzipper` Zip Slip advisory was addressed by its patched version; the `diskdb` nested merge advisory was addressed by the 2.1.1 override. The complete audit is not clean: after restoring the Node-12-compatible filesystem backend, `npm audit` reports **43 total findings** (2 critical, 20 high, 17 moderate, 4 low); `npm audit --omit=dev` reports **8 production findings** (1 critical, 3 high, 4 moderate). The critical filesystem-backend advisory is unresolved. The CI audit gate consequently fails; this is intentional and blocks declaring the upgrade ready.

The application still exposes its API, configuration, streaming, and Plex-management routes without authentication and listens on all interfaces. The README says it is intended for private use and warns against exposing its ports. This audit does not claim that deployment boundary is safe; keep the service on a trusted network behind an appropriate firewall/reverse proxy.

## Verification

Initial state:

- `node --version`: v22.23.5 in the disposable development environment; the provided actual-instance baseline is Node 12.16.2.
- No dependencies or lockfile were present initially.
- Initial `npm test` failed because the script was a placeholder (`Error: no test specified`).

After changes:

- `npm ci --no-audit --no-fund` — passed from the tracked lockfile with lifecycle scripts enabled.
- `npm test` — passed. Tests use synthetic filenames, a local fake Plex HTTP server/token, a local synthetic image endpoint, a temporary fake FFmpeg executable, and a temporary diskdb directory.
- `npm run build` — passed.
- `npm run compile` — passed (1 entry file and 38 source files).
- `node index.js` using a fresh temporary database and `PORT=0` — reached the HTTP listen stage and ran the empty-database migration sequence from version 0 to 805. It was stopped after smoke verification.
- `docker build --pull -f Dockerfile -t dizquetv-audit-check:local .` — image build passed and produced the Nexe Node 12 executable. The build used legacy Node 12/npm 6, ignored the lockfile, logged unsupported-engine warnings, and reported dependency advisories.
- Docker runtime smoke — after the initial i18next 26 failure, the image was rebuilt with i18next 20.6.1 and `i18next-fs-backend` 1.2.0. It served `/api/version` in an isolated container using a fresh temporary database and an `Accept-Language: fr` request; response reported dizqueTV 1.5.5, Node 12.16.2, and FFmpeg 4.3.5. `/usr/bin/ffmpeg -version` inside that same image also reported 4.3.5. The container smoke passes, but does not establish a supported or modernized runtime. The first readiness probe raced startup and was reset; retry succeeded.
- Not tested: representative 1.5.5 data-directory migration, channel save/read/order/startTime round trips, schedule/filler/guide semantics, Plex proxy/import synchronization, real transcoding/cleanup, NVIDIA image, or packaged Windows/macOS binaries. No real Plex endpoint or credential was used.

The production dependency audit reports one critical filesystem-backend advisory and is not clean. No CI audit gate could be added because the GitHub App lacks workflow-update permission. Full audit evidence is recorded above.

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
