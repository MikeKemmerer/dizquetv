# dizqueTV 1.5.5
![Discord](https://img.shields.io/discord/711313431457693727?logo=discord&logoColor=fff&style=flat-square) ![GitHub top language](https://img.shields.io/github/languages/top/vexorian/dizquetv?logo=github&style=flat-square) ![Docker Pulls](https://img.shields.io/docker/pulls/vexorian/dizquetv?logo=docker&logoColor=fff&style=flat-square)

Create live TV channel streams from media on your Plex servers.

**dizqueTV** ( *dis·keˈtiːˈvi* )  is a fork of the project previously-known as [pseudotv-plex](https://gitlab.com/DEFENDORe/pseudotv-plex) or [pseudotv](https://github.com/DEFENDORe/pseudotv). New repository because of lack of activity from the main repository and the name change is because projects with the old name already existed and were created long before this approach and it was causing confusion. You can migrate from pseudoTV 0.0.51 to dizqueTV by renaming the .pseudotv folder to .dizquetv and pointing dizqueTV at it (or doing a similar trick with the volumes used by the docker containers).

<img src="https://raw.githubusercontent.com/vexorian/dizquetv/main/resources/dizquetv.png" width="200">

Configure your channels, programs, commercials and settings using the dizqueTV web UI.

Access your channels by adding the spoofed dizqueTV HDHomerun tuner to Plex, Jellyfin or emby or utilize the M3U Url with any 3rd party IPTV player app.

**Experimental native LAN discovery:** `tools/hdhr-bridge.cjs` is an optional,
standalone virtual tuner, not part of normal startup. In the official
HDHomeRun Windows app, the virtual tuner and channels appear in Settings,
but the device reports **no guide access**. Both the grid guide and Live TV
search skipped the virtual channels in Windows app 1.1.511.0. The
[Windows app](https://apps.microsoft.com/detail/9nblggh58vwk) lists HDHomeRun
hardware as a requirement. SiliconDust's [XMLTV API](https://info.hdhomerun.com/info/dvr:xmltv)
exports guide data to other apps; it does not import a dizqueTV schedule.

Run `node tools/hdhr-bridge.cjs <private-IPv4> <local-dizqueTV-port> [HTTP-port]`
with the project's runtime dependencies on the host where dizqueTV is
reachable over loopback. Restart after changing the dizqueTV tuner count
(1-32). Use only on a trusted IPv4 subnet without port forwarding: the
visible channel list, tuner status and streams do not require authentication.
Run one bridge per LAN (fixed virtual ID `1FFD0007`). Stop with Ctrl+C.

- TCP 80 (overridable): device pages, JSON/XML/M3U lineups and UPnP media
  browsing. SSDP uses UDP 1900 on the selected interface. The read-only
  media server supports browsing, not event subscriptions or ATSC 3.0.
- TCP 5004: `/auto/v<number>` claims a free slot, `/tuner0/v<number>` selects
  a specific slot. Closing playback or reaching `?duration=<seconds>` frees
  it. The server's existing encoder and source limits still apply.
- UDP 65001: tuner discovery. TCP 65001: system and tuner status plus
  virtual US cable channel selection. In **HDHomeRun Config GUI**, reopen
  the utility if it cached a blank channel map. Select `1FFD0007`, choose
  a tuner, enter a visible dizqueTV channel number under `us-cable`, press
  Enter, then click **View** to open VLC. The arrows scan for the next
  mapped program. The cable number field starts at 2, so use 101 for
  channel 1 if there is no real channel 101. The lineup, virtual channel
  numbers and `/auto/v1` are unchanged. Cable lock means a program is
  mapped, not that RF was detected. Signal meters stay at zero.
- Config GUI can request UDP or RTP delivery to its own IPv4 address on
  ports 1024-65535. No third-party or multicast destinations are accepted.
  Closing VLC normally clears the target; an unmonitored target expires
  after 60 seconds without control queries. Selection alone does not start
  a stream. Changing the selected channel over TCP keeps the same RTP
  destination and sequence while the next stream starts. Config GUI
  can also explicitly close VLC when editing a channel; in that case
  press **View** again. Scan Channels refreshes the lineup without editing
  dizqueTV.

EPG (Guide Information) data is stored to `.dizquetv/xmltv.xml`

## Features
- A wide variety of options for the clients where you can play the TV channels, since it both spoofs a HDHR tuner and a IPTV channel list.
- Ease of setup for xteve and Plex playback by mocking a HDHR server.
- Configure your channels once, and play them just the same in any of the other devices.
- Customize your channels and what they play. Make them display their logo while they play. Play filler content (&quot;commercials&quot;, music videos, prerolls, channel branding videos) at specific times to pad time.
- Docker images and portable standalone archives.
- Supports nvidia for hardware encoding, including in docker.
- Select media (desired programs and commercials) across multiple Plex servers
- Includes a WEB TV Guide where you can even play channels in your desktop by using your local media player.
- Subtitle support.
- Auto deinterlace any Plex media not marked `"scanType": "progressive"`
- Can be configured to completely force Direct play, if you are ready for the caveats.
- It's up to you if the channels have a life of their own and act as if they continued playing when you weren't watching them or if you want "on-demand" channels that stop their schedules while not being watched.

## Limitations

- If you want to play the TV channels in Plex using the spoofed HDHR, Plex pass is required.
- dizqueTV does not currently watch your Plex server for media updates/changes. You must manually remove and re-add your programs for any changes to take effect. Same goes for Plex server changes (changing IP, port, etc).. You&apos;ll have to update the server settings manually in that case.
- Most players (including Plex) will break after switching episodes if video / audio format is too different. dizqueTV can  be configured to use ffmpeg transcoding to prevent this, but that costs resources.
- If you configure Plex DVR, it will always be recording and transcoding the channel&apos;s contents.
- In its current state, dizquetv is intended for private use only and you should be discouraged from running dizqueTV in any capacity where other users can have access to dizqueTV's ports. You can use Plex's iptv player feature to share dizqueTV streams or you'll have to come up with some work arounds to make sure that streams can be played without ever actually exposing the dizquetv port to the outside world. Please use it with care, consider exposing dizqueTV's ports as something only advanced users who know what they are doing should try.

## Editing and recovery

Channel changes stay in the editor until **Save**. Undo/Redo retains up to 50
logical actions within an estimated 64 MiB history budget. Programming search
jumps through the full schedule without filtering or rearranging it. Bulk tools
show a comparison before applying their exact computed result, including random
operations; applying or opening recovery still does not save the live channel.

Unsaved drafts use IndexedDB on the current browser/device and web origin.
Separate tabs have separate drafts. Use **Recover drafts** to compare and open
one explicitly. Dirty Cancel offers **Keep draft**, **Discard changes**, or
**Return to editing**. Drafts are limited to 50 MiB each and 200 MiB together;
the application does not silently expire or evict them. Storage failures keep
the editor open and offer export/discard, but browser data clearing or eviction
can still remove drafts. Exported channel files contain media references: keep
them private. Plex artwork authorization is not stored in browser drafts and
must be resolvable through the currently authorized source when recovering.

Server recovery lives in the channel directory's `.recovery` folder. Each
channel retains at most 20 saved configuration versions and 64 MiB of snapshot
payload; all channels together are capped at 512 MiB. Older versions of that
channel are pruned to fit, but the latest version is retained. An oversized
channel or full aggregate budget refuses the save rather than silently deleting
other channels' history. Allow additional disk space for live files and staged
writes. Use **Saved versions** to compare/open a draft; deleted channels are
available from **Recover deleted channel** at an unused number. Recovery entries
can be explicitly removed to free space, except the latest live-channel version.
Routine on-demand progress does not create configuration versions.

Back up the whole database, including `.recovery`; this history is not a
replacement for backups. The mutation queue supports one application process
per database directory, not concurrent writers from multiple instances.
Startup rolls forward committed recovery journals and removes abandoned
application temporary snapshots. Unreadable/corrupt recovery files stop recovery
initialization instead of silently resetting history. Atomic file syncing is
used where supported; Windows cannot provide the same directory-sync guarantees.

Set `DIZQUETV_INSTANCE_NAME` to distinguish production and beta in the header.
A persistent UUID identifies the installation. Copied databases retain their
UUID: set a different `DIZQUETV_INSTANCE_ID` UUID for each separately running
copy before using drafts. Do not share writable database directories. Renumbering
preserves channel identity; deleting and reusing a number does not. New-editor
saves check the saved revision; stale edits are retained for explicit comparison.
Legacy API writes invalidate revisions but have no optimistic conflict protection
unless they provide the new preconditions.

## Version update checks

The Version page checks public metadata when opened, caches results for six
hours, and offers **Check now** with a shared one-minute refresh cooldown.
Failures retain timestamped previous results marked stale; nothing is installed
automatically. Project releases are checked against this fork,
`MikeKemmerer/dizquetv`; stable builds do not recommend prereleases.

Only direct runtime npm dependencies with non-fixed effective requirements are
eligible. Exact manifest pins and effective exact overrides are project-managed;
a lockfile resolution alone does not exclude a ranged dependency. Compatible
updates are distinguished from newer versions outside the supported range.
Official bundled Node runtimes and container FFmpeg are project-managed: update
the application/image instead. External FFmpeg has no declared compatibility
range and gets manual-provider guidance, not a speculative upgrade recommendation.

Checks use bounded HTTPS requests to GitHub, the public npm registry and
nodejs.org. They send eligible public package names, not private server settings,
Plex credentials or channel inventory. No development/transitive inventory,
vulnerability assessment or automatic dependency update is performed.

## Releases

- https://github.com/vexorian/dizquetv/releases

## Wiki

- For setup instructions, check [the wiki](https://github.com/vexorian/dizquetv/wiki)


## App Preview
<img src="https://raw.githubusercontent.com/vexorian/dizquetv/main/docs/channels.png" width="500">
<br/>
<img src="https://raw.githubusercontent.com/vexorian/dizquetv/main/docs/channel-config.png" width="500">
<br/>
<img src="https://raw.githubusercontent.com/vexorian/dizquetv/main/docs/plex-guide.png" width="500">
<br/>
<img src="https://raw.githubusercontent.com/vexorian/dizquetv/main/docs/plex-stream.png" width="500">

## Development
This fork requires Node.js 22.18.0 or newer in the 22.x line, or 24.11.0 or
newer; the container images use Node 24.
Build and run from source:
```
npm ci
npm run build
npm start
```

### Optional followed Plex sources

Application startup shares one followed-source service and generation coordinator
between the source API, editor Save, playback and bounded background worker.
Saving an explicit Follow opts that channel into hands-free updates; there is no
additional enable requirement or routine refresh approval. Ordinary Add once and
channels without saved Follows remain manual. Startup does not implicitly Follow
libraries, discover Plex servers or select a different authorized profile.

Discovery verifies complete bounded Plex pagination and appends canonical media
references to each source's queue, never directly to programming. Queues and
import ledgers live together in server-owned `_followedSources` channel
metadata, using the existing durable recovery transaction. Legacy/editor/runtime
saves cannot roll them back. Renumbering retains identity; number reuse does not
inherit subscriptions. Deleted-channel recovery retains the latest ledger
instead of reimporting items from an old programming snapshot. Discovery does
not flush active playback caches, emit playback updates or advance an on-demand
playhead.

Connections use the saved connection record ID, a non-secret authorization grant
ID and the verified Plex machine identity, not server display names. Changing
the URI/token invalidates the grant; authorization loss pauses that source until
explicitly resumed on the same connection. Network/partial-scan failures retain
the queue and last-success time. Raw provider errors and token-bearing artwork
are not persisted. Legacy programming uses its existing server name only when
matching already-scheduled items during the first successful import.

Current engineering guards: two concurrent scans, 200 items per page, 1,000
requests and 60 seconds per scan, 16 MiB of provider responses, and 50,000 scanned
entries. Each channel permits up to 32 sources, 50,000 total imported identities
and 16 MiB of source state, within the existing channel/recovery byte budgets.
Limits fail without partially advancing a queue or ledger; entries are not
silently evicted. Playlist occurrence IDs preserve intentional repeats, while
sources retain independent ledgers. Rekeys are new identities; there is no
title-based reconciliation. A response without pagination proof is rejected,
not treated as an empty library.

`node tests/followed-sources.js` covers mocked provider failures/pagination, a
real loopback HTTP request, durable restart, authorization/revision races,
playback preservation, bounded storage and a synthetic 50,000-entry import.
It does not establish private Plex-server compatibility or a working recipe
scheduler. Recipe planning and guarded activation are separate service modules.

### Pure recipe planning (not activated)

`source-recipe-planner` is a deterministic candidate generator, not a background
scheduler. Inputs include a captured recipe/source snapshot, an explicit
start/end, channel/instance revisions and actually-aired consumption cursors.
Output contains timed canonical media references, Flex windows, input
fingerprints and **reserved** cursors. Do not persist reserved cursors as aired
merely because a candidate was generated, reviewed or abandoned. No method in
this module writes a channel, resolves credentials or advances playback.

The version-one kernel supports source/episode/shuffle ordering, seasons and
specials, round-robin/weighted mixing, daily local-time or weighted random
windows, duration padding and Flex. Complete programs must fit a window; spare
time becomes ordinary Flex, leaving existing filler/fallback playback policy
intact. This internal contract is not a migration or replacement of the
existing time/random scheduling tools and their configuration options.

New unaired queue entries take priority over repeating the eligible source
catalog. Repeat is the default recipe direction; a rule may explicitly use Flex
instead. Discovery stores existing-import metadata once alongside queue entries
and a catalog of identity references, so repeating already-imported content
does not require another full metadata copy. Actual aired state and planned
reservations remain distinct.

`broadcast-calendar` uses the configured IANA timezone and real calendar dates.
Nonexistent DST slots are skipped; ambiguous repeated slots select the first
occurrence only. Broadcast boundaries also handle skipped midnights/dates.
Paused on-demand programming waits without advancing its offset; after resume
and the approved day boundary, the saved program must finish before replacement.
Boundary calculations are lower bounds: activation must still revalidate real
playback readers, their slack/alignment and runtime progress.

Generation is capped at 32 sources, 50,000 input entries, 40,000 output entries,
15 elapsed days and 16 MiB input/output. A separate bounded work counter prevents
tiny empty random windows from looping indefinitely; generation yields and
supports cancellation. `node tests/source-recipe-planner.js` covers deterministic
previews, stale fingerprints, reservation isolation, exhaustion, mixing,
time/random windows, 23/25-hour and half-hour transitions, skipped dates, real
on-demand resume behavior, limits and a 10,000-program synthetic recipe.
The generation coordinator below uses this kernel for background preparation and
playback handoff; the Sources/Recipe editor saves its explicit configuration.

### Durable generation and playback handoff

`source-generations` stores a server-owned recipe, one pending generation, one
active generation and separate aired cursors in `_sourceAutomation`. Ordinary
editor, legacy and runtime payloads cannot replace this state. Staging persists
the approved calendar boundary before asynchronous work; retries, recipe edits
and restarts cannot postpone it to the following day. Pending reservations do
not change active programs, on-demand offsets, configuration revisions or aired
cursors. Stale source, recipe, configuration, playhead or airing snapshots are
rejected and regenerated automatically, without recurring operator approval.

Playable media is hydrated using the same explicitly authorized connection and
verified machine identity. Changed duration, unsupported multipart media,
authorization failures and incomplete metadata retain the old programming.
Persisted programs contain no token-bearing artwork or connection credentials.
Playback selects followed media by connection record and authorization grant,
never a similarly named server. Legacy media retains its existing lookup.

Optional reader integration protects cached stream tails and uses exact
boundaries only for enabled automation. On-demand resume is durably serialized,
including saved offsets, leading Flex and modulo alignment. A late handoff
starts its newly generated first item at the actual activation time, rather
than skipping unaired items by reusing an old anchor. Activation journals the
programs and generation together, preserves other channel settings, and sends
the guide an update that existing video readers explicitly ignore; it does not
kill their players.

On-demand consumption requires a successful full requested media tail.
Loading screens, decoder/error fallback, clipped fragments and client close
cannot consume queue items. Generation/entry acknowledgments are durable and
idempotent across viewers; successful playback is not inferred from a generic
end event. Deleted-channel recovery captures the latest runtime-only aired
state, even when opening an older programming snapshot.

The coordinator allows two preparations, two metadata workers per preparation,
1,000 unique media resolutions, a 60-second hydration deadline, a shared 16 MiB
response budget and a 1 MiB per-response cap. Automation state is capped at
16 MiB, additionally subject to existing channel/recovery guards. The internal
planning horizon is three calendar days by default, configurable from one to
seven. Budget failures retain programs and aired state; a small durable
needs-regeneration marker may remain. No ledger is silently pruned.

`node tests/source-generations.js` exercises real channel storage, programming
selection, lineup/cache behavior and the actual video route with synthetic
players. It covers near-end slack, delayed handoff, concurrent readers, paused
resume, stale manual/runtime/airing races, authorization, renumber/deletion,
storage limits and restart roll-forward. Player lifecycle tests distinguish a
successful stream from decoder fallback; provider tests also hydrate through
real loopback Axios HTTP. These do not establish private-media decoding.

### Scheduled airing clock and finite catch-up

Scheduled channels use elapsed committed broadcast time, not viewer completion.
Fully elapsed saved entries advance even with no viewers; a viewer's decoder
failure cannot rewind the shared linear-TV timeline. On-demand channels retain
successful-completion accounting and never advance while paused.

The confirmed restart policy is **advance through saved programming only, then
continue with the next unaired item**. Catch-up visits at most the saved
generation's 40,000 entries, including Flex/mixing checkpoints. It never invents
programming for missing days, skips extra queued episodes or reconsumes a cyclic
array after the finite horizon. Duplicate/restarted/backward clock samples are
idempotent. Runtime progress is committed without configuration revision/history
churn or notifications that interrupt playback.

Clock accounting verifies the committed timeline before consuming entries.
Normal edits settle the old saved timeline before changing it; reordering or
changing actual media detaches clock ownership without disabling following.
Renaming/renumbering and legitimate on-demand rotations retain ownership.
Deletion captures the latest clock state for recovery.

Playback leases retain overlapping readers' longest tails per generation entry.
A new short fragment or the next program cannot erase an older protected tail.
Expired uncached readers receive bounded temporary Flex while an existing tail
finishes or regeneration retries. Temporary holds do not overwrite saved
programming, and the video reader cannot skip Flex by advancing the clock into
the future on automated channels. Manual channels keep their legacy behavior.

`SourceGenerations.tick(number, now)` is an explicit-clock worker entry point:
it accounts for scheduled progress and prepares/activates due programming but
does not resume a paused on-demand channel. A concurrent viewer's resume request
is processed separately rather than swallowed by worker deduplication. Future
candidates invalidated only by ordinary clock progress can wait until their
protected boundary before regeneration, avoiding repeated metadata fetches.

`node tests/source-airing-clock.js` covers no-viewer progress, partial entries,
restart and long outages, repeats, source/storage failures, overlapping tails,
manual edits, renumber/deletion, paused resume, concurrent worker/viewer calls,
the actual video Flex reader, 23/25-hour slot days and saved mixing checkpoints.
A synthetic 10,000-entry catch-up checks bounded work without private media.

### Bounded background ownership

`SourceBackgroundWorker` supplies the application-owned service lifecycle.
Construction does nothing; `start()` owns a self-paced timer,
`poll()` performs a bounded inventory pass, `runOnce()` also drains its jobs,
and `stop()` clears the timer and drains outstanding work before releasing
ownership. There is one in-process owner per channel-directory path. This is
not distributed locking; the existing single-process database rule still applies.

Independent discovery and generation lanes each permit one job, leaving
existing service capacity for interactive requests. A five-second wake examines
at most 128 directory entries / 16 channel files and starts at most four jobs.
It retains no unbounded task queue or complete channel inventory. Directory
iteration rotates fairly, and a 128-entry stat-validated metadata cache avoids
reloading unchanged large manual channels. More channels or slow storage may
delay a wake; playback still revalidates the authoritative state.

Discovery defaults to daily checks and honors each source's configured cadence.
Missed intervals coalesce to one scan. Attempt/result metadata and bounded retry
timing are saved with the source ledger; failures back off from one minute to
one hour. Rejected imports can save sanitized attempt/retry metadata but never
partially save queue/catalog/ledger changes. Check now bypasses background timing.
Explicit pause and lost authorization stop scans; explicit resume checks again.
Failed scans never delete queued content.

Generation uses `tick`, never the viewer-resume path. Its separate runtime retry
metadata survives restarts, including failures reported in a resolved tick.
Clock checkpoints remain eligible during generation backoff. Changed saved
configuration invalidates an old retry fingerprint; paused on-demand stays
frozen, and disabled recipes do not generate. If persistence itself fails, only
a bounded in-memory fallback can defer retries; durable restart protection
cannot be promised while disk writes fail.

Late preparation reanchors before activation rather than counting Plex request
latency as new airtime. Authorization-checked hydration can be reused only
within that bounded handoff, with shared media/request-time/response budgets,
never as a cross-refresh metadata cache.

`node tests/source-background-worker.js` uses real channel services/storage,
synthetic Plex responses and injected timers for cadence, restart/backoff,
manual checks, pause/authentication, bounded fairness, idle-cache behavior,
independent clock progress, paused on-demand and stop/drain ownership.

### Shared startup and shutdown

`SourceRuntime` waits for channel recovery initialization before starting one
worker. The API and video reader use its same service instances and resolve
connections by saved Plex record ID, reading the current authorization grant
each time. A similarly named server is never substituted. Startup itself makes
no media request for manual channels.

The HTTP listener can become available before recovery finishes. Administrative
and playback routes then return non-cacheable `503 SOURCE_RUNTIME_NOT_READY`
with `Retry-After: 5`; static UI files remain available. Failed initialization
drains source work and exits unsuccessfully rather than serving an apparently
working but inactive scheduler.

Shutdown refuses new administrative/playback requests, clears the worker timer
and drains both worker jobs and admitted interactive source/generation work.
Nested work may finish its existing operation, but cannot begin a new operation
after draining. Admitted source writes finish before active-channel shutdown; the XMLTV
writer closes afterward, with its refresh interval cleared. Provider requests
retain their normal work/time bounds; a stalled filesystem cannot be given a
guaranteed drain deadline. This is still single-process database ownership, not
distributed coordination.

`node tests/source-runtime.js` uses owned loopback Plex/API servers, durable
channel storage and injected timers for shared discovery/planning/playback,
manual isolation, paused on-demand, authorization loss, draining an interactive
check, startup failure/ownership and restart preservation. The entrypoint cases
in `tests/hdhr-discovery.js` verify shared service wiring, readiness refusal,
shutdown ordering and failed startup. These are synthetic local checks, not
protected archive/container/release CI or private-media playback verification.

### Revision-checked source APIs

The existing API router accepts explicitly injected `followedSources` and
`generations` services for integration. It does not construct them or start a
worker. Normal startup injects the shared runtime. Embedders omitting those
services receive `503 SOURCE_API_DISABLED` without changes.
They use the existing administrative API's access boundary, not a new
authentication system.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/channel-sources/:number` | Compact saved source/recipe/status snapshot |
| POST | `/api/channel-sources/:number` | Explicit Follow, with `source` configuration |
| PUT | `/api/channel-sources/:number/:sourceId/pause` | Explicit `paused: true` or `false` |
| POST | `/api/channel-sources/:number/:sourceId/check` | Check now, ignoring background timing |
| PUT | `/api/channel-sources/:number/recipe` | Save `recipe`, optionally `horizonDays` / `enabled` |

Every mutation requires `expected: { id, revision, instance }` from the saved
snapshot. A stale identity/revision returns 409 before provider work; checks
revalidate again at service entry. Once a check starts, unrelated manual
programming edits remain valid: discovery merges only its source state at the
latest durable boundary. Source configuration/authorization changes, deletion
or number reuse still reject obsolete results. Mutations return small
acknowledgements; fetch the compact snapshot again before another conditional
write. Do not silently rebase an unrelated editor draft onto that new revision.
Separate Follow/recipe calls are separate durable operations, not one atomic
multi-call save; clients must report/reconcile a partially saved workflow.

Saving a recipe defaults to enabled and can precede initial source discovery.
Actual generation still requires a complete initialized catalog. This permits
one explicit Follow workflow to keep its chosen recipe during initial Plex
unavailability, without a second mandatory opt-in or recurring approval.
Explicit disabling retains the recipe/consumption history, and omitting the
horizon retains its previous value. No Unfollow/removal endpoint is supplied.

Status reads never scan Plex, resume on-demand, consume queues or activate a
generation. They return per-source imported/queued/unaired/seeded/catalog counts,
saved freshness/errors, recipe membership, in-flight check/preparation flags and
thin active/pending/retry information. Unaired counts use that source's durable
cursor before recipe filtering, not a prediction of which entries fit a slot.
Runtime counts are saved checkpoints; `airedRevision` changes independently of
the configuration revision. API instants are epoch milliseconds or null;
unrepresentable far-future retry/cadence sentinels are null, not invalid dates.
Root programs, queues, ledgers, candidates, media paths, provider URIs, tokens,
machine identities and grant identifiers are not returned. Responses are
non-cacheable.

Mutation bodies are limited to 1 MiB, including when a parent JSON parser
already ran. Unknown recipe/configuration fields are refused rather than
persisted. Mutations are limited to 30 per minute per client IP; status reads
are not counted. The underlying two-scan/two-preparation limits still apply.
Busy work returns 429 with Retry-After; failures return sanitized codes rather
than raw provider/storage messages. Use the existing deployment precautions:
these endpoints do not make an untrusted-network administrative UI safe.

`node tests/source-api.js` exercises real HTTP, durable services and synthetic
providers: disabled startup, conditional writes and races, initial discovery
and recipe consent, pause/resume, provider/authentication failures, simultaneous
scan limits, request/rate bounds, compact 50,000-item status, saved programming
preservation and scheduled/on-demand consumption summaries. It does not
establish live Plex compatibility.

### Sources and Recipe editor

The existing channel editor includes Sources and Recipe tabs, alongside all
original tabs and tools. Add (+) still copies media once. Follow source selects
a show, collection, playlist or library from the explicitly chosen saved Plex
connection. Selection and Done only stage local choices; Update Channel saves
the channel, new Follows, explicit Pause/Resume choices and recipe together.
Saving Follow is the automation opt-in, not a preliminary step before another
enable or approval action. Initial channels still need valid programming,
including an explicit Flex item if desired, as before.

The recipe exposes the channel's IANA timezone, ordered/shuffled queues,
season/special filters, source mixing/weights, daily or random slots,
repeat-versus-Flex exhaustion, padding and a bounded preparation horizon.
Existing filler/fallback settings supply Flex. Pausing sources or rebuilds is a
draft change until Save. Existing saved sources cannot be destructively removed
from this UI; removing an unsaved selection does not Unfollow a saved source.
Display labels are bounded plain text, never connection identity.

Undo/Redo and browser-local draft recovery include token-free Follow IDs,
recipe choices and their original comparison base, not queues, grants or
provider objects. Source status refresh retains the open draft and last known
counts on failure. Check now immediately checks **only the saved source**;
it never saves the open recipe or silently adopts a newer saved revision.
A changed revision requires the existing explicit Compare latest flow before
saving. Failed saves retain local edits.

Opening an older saved version keeps the current editor's Source and Recipe
choices; it does not display obsolete recipe settings that Save would ignore.
Restoring a deleted channel can include explicit recipe/Pause edits in the same
Save, using its latest retained source ledger and consumption rather than
browser-supplied state. Invalid recovery edits leave the channel deleted.

The editor uses the existing conditional `PUT /api/channel-editor` with an
optional `sourceEdits` field:

```json
{
  "add": [{ "id": "<stable client UUID>", "source": { "connectionId": "<saved record>", "kind": "show", "key": "42", "label": "Nightwatch" } }],
  "pause": [{ "id": "<saved source UUID>", "paused": true }],
  "recipe": {
    "version": 1, "timeZone": "UTC", "seed": "nightwatch",
    "mode": "continuous", "mix": "round-robin", "paddingMs": 0,
    "sources": [{ "id": "<stable client UUID>", "order": "source", "exhausted": "repeat", "weight": 1 }]
  },
  "enabled": true,
  "horizonDays": 3
}
```

`add` and `pause` are required arrays when `sourceEdits` is present. Recipe and
its associated enable/horizon settings are omitted for pause-only edits;
additions require a valid recipe. The server validates current authorization
and rechecks the expected channel/instance/revision **inside the same existing
recovery lock**, then commits channel/programming/source/automation state in one
recoverable journal, including renumbering. No Plex scan occurs during Save.
The source edit payload is limited to 1 MiB and source-bearing saves to 30 per
minute/client IP. Ordinary editor saves do not use that limiter. The independent
source endpoints above remain separate operations.

After an interrupted durable save, recovery may roll the whole operation
forward even if the request returned an error. Repeating the stale request
returns 409 rather than creating duplicate Follows; fetch/compare the saved
state explicitly instead of blindly resubmitting. Without injected services,
source-bearing saves return 503 without saving the channel separately; the UI
states that automation is disabled and leaves ordinary editing/Add once usable.

`tests/source-api.js` covers atomic saves, invalid-input rollback, paused
on-demand preservation, renumbering, deleted-channel recipe edits and rollback,
new-channel consent and injected-journal restart recovery.
`npm run test:browser` includes the synthetic source workflow:
selection/cancellation, Undo/Redo, token-free draft reload, failed-save retry,
stale comparison after Check now, saved-version recipe preservation, retained
counts, associated field errors,
native library focus and responsive/coarse-pointer/enlarged-text controls.
These browser checks do not establish non-Chromium support.

### Latest filler decision

Open a saved channel's **Flex** tab to see what the picker last selected, how
much Flex time was left, and why evaluated clips were skipped. An eligible
clip can lose the weighted draw. The picker may not evaluate every clip.
**Refresh decision** reads the latest record; it does not run the picker or
save editor changes. A selection does not confirm successful playback.

The server keeps only the latest record per channel identity in memory, up to
128 records and 24 reason rows per record. Records are not saved to disk and
disappear after a restart or eviction. A channel can show no decision until
a stream needs a fresh filler selection; reusing a cached lineup does not
create a new decision.

### Generated filler clips

Open **Filler Lists → Generated clips** to render a reusable 2–30 second MP4.
Use a preset or upload a PNG, JPEG or WebP background. The soundtrack can use
up to eight trimmed selections from uploaded files or a saved, authorized
Plex connection. When audio runs short, add another track, loop the sequence
or leave the rest silent. Watch the completed clip before attaching it to a
filler list. Unlinking does not remove the generated file. To permanently
remove it, choose **Delete clip** in the generated library. The confirmation
shows any affected filler lists and channels. Deletion removes the clip from
those lists without deleting the lists themselves. If the clip was a channel's
only fallback clip, that channel uses its fallback picture instead. Direct
programming entries become Flex of the same duration.

Uploaded and Plex soundtrack sources can be up to 15 minutes and 64 MiB each
before trimming; background uploads are limited to 8 MiB. Select a saved Plex
connection with access to a music library. Staged inputs expire after an hour
unless a job still needs them. Keep a draft's source files if you want to resume editing
after a server restart. One render can run at a time, with four more waiting.
The configured FFmpeg needs `libx264`, AAC and `drawtext` support. Output is
limited to 32 MiB per clip and 512 MiB for the library; ready clips are not
automatically deleted. Interrupted jobs are marked failed on startup rather
than replayed.

### Scheduled filler breaks

On the channel editor's **Flex** tab, enable breaks at local wall-clock times
or after a duration of playable content. Each break uses complete eligible
clips that fit; the channel's fallback screen fills any remaining time.
Triggers that occur during an active break or were missed while offline are not
replayed. An idle on-demand channel pauses both the break and the interrupted
program. Break playback requires FFmpeg transcoding and a seekable Plex source;
it does not override force direct play.

### Generated channels

In **Channels → Create channel**, set a name and number, then open **Generated TV**.
Choose a source and select **Add generated channel**; you don't need to add a
program. If the channel has no programming, its saved lineup starts with a Flex
block. For an existing channel, use **Generated TV → Source** to choose
scrolling listings, rotating US weather from Weather.gov, or music from an
authorized linked Plex profile's playlist. The guide and weather modes can
also use Plex background music without restarting it on visual updates.
The Guide channel shows the same cached listings as the web guide in a
90-minute grid with half-hour headers and airtime-sized program blocks. Set
`DIZQUETV_GUIDE_TIME_ZONE` to the IANA timezone used for viewing and editing
programming (for example `America/Los_Angeles`); it defaults to the server's
local timezone. This changes only the display, not airing times. The station
list advances one row at a time when there are more than eight stations.
Music channels can show album artwork, a waveform or a black screen. For any
generated channel with a Plex playlist, set **Playback order** to
**Playlist order** (the default) or **Shuffle each loop**.
Choose any connection already linked in **Settings → Plex**; only audio
playlists accessible to that connection are shown. Switching back to saved
programming restores the existing lineup. Use **Save channel source**
to apply the choice without changing the saved lineup.

For Plex Live TV, enable **Normalize Audio Codec** and use `ac3` as the
audio encoder. Generated channels then use 48 kHz stereo AC-3 for their
shared MPEG-TS output, including WeatherStar. This avoids a Plex recorder
failure reading the sample rate of AAC in MPEG-TS. Browser TV still serves
AAC. Other audio encoder selections keep the previous generated audio path.

As generated channels play Plex music, the server caches complete song downloads
in its data directory under `cache/generated-music`. The cache survives server
restarts, holds up to 512 MiB or 512 tracks, and refreshes tracks older than
seven days. It does not pre-download playlists or make them available offline:
playlist membership and Plex profile access are still checked.

For **US weather**, search by city (optionally with its state) or five-digit
ZIP code, then add a match to the forecast rotation. You can also enter
coordinates manually. The lookup sends the search text to
[Open-Meteo](https://open-meteo.com/en/docs/geocoding-api) using
[GeoNames](https://www.geonames.org/) data and is intended for non-commercial
use. Forecasts still come from Weather.gov.

For the retro **WeatherStar (WS4KP)** display, run
[WS4KP](https://github.com/netbymatt/ws4kp) and its upstream-recommended
[ws4channels streaming bridge](https://github.com/rice9797/ws4channels).
On the dizqueTV server set `DIZQUETV_WS4KP_ORIGIN` to the managed capture
service (for example `http://weatherstar-capture:9798`), restart dizqueTV,
then select **Generated TV → WeatherStar (WS4KP)**, enter a five-digit US ZIP
and optionally choose a Plex server connection and audio playlist under
**Background music** before saving. The playlist loops in order and replaces
the capture audio; if Plex is unavailable, the forecast continues with silence.
Use `DIZQUETV_WS4KP_ORIGIN_<channel number>` only if a particular
channel needs a different capture host. The address never goes into saved
channel settings; the ZIP does. Existing **US weather** channels keep their
city/ZIP lookup and multi-location rotation.

**Plex Home music profiles** are off by default. On a private, trusted
dizqueTV instance, set `DIZQUETV_PLEX_HOME_SERVERS` to a JSON array of exact
saved Plex server connection names (for example `["My Plex"]`) and restart.
Each connection must use a trusted HTTPS Plex Media Server address and the
Plex Home administrator credential. Select **Plex server connection → Plex
Home profile → Audio playlist** in Generated TV. Existing connected-account
playlists need no migration. Like PlexHelper, dizqueTV uses the selected Home
member's Plex-issued share for that server. A Plex Home switch PIN is not used
or stored. A member without their own server share is listed but cannot be
selected. Saved channels reacquire the share after restart. Removing the share
or disabling the opt-in stops access without falling back to the owner. Share
results are cached for up to 30 seconds per connection. This does not grant
users access to the channel editor or provide per-viewer playback access control.

Use **Browser TV** in the top navigation for the dedicated TV page. Select a
channel and choose **Watch selected channel** to play in the browser window.
Use the video's own controls for video-only fullscreen, or **Enter fullscreen**
to keep the TV controls and guide available in fullscreen. **Back to Player**
returns to the existing external-player and embedded playback controls.

**Settings > Appearance** offers Light (classic), Dark, and System. The choice
applies across the site and is saved in this browser, not on the server.

The capture launcher, `tools/weatherstar-capture.cjs`, is mounted read-only
and run with `node /capture.cjs` inside the ws4channels image in place of its
default command. Set `WS4KP_HOST` and optionally `WS4KP_PORT` (default 8080)
to the WS4KP container. Use a private Docker network shared with dizqueTV,
pin both upstream images, use an init process and resource limits, and do
not publish the capture port, mount Plex data, or mount the Docker socket.
The launcher exposes `/health` and `/zip/02108/stream/stream.m3u8` (replace
`02108` with a ZIP). It starts at most two ZIP workers, reuses a worker
while viewers watch, and stops idle workers. First tune can take up to about
a minute. The generated track is silence; no upstream music is rebroadcast.
Use only a trusted capture service: FFmpeg reads its HLS listings directly.

Tune generated channels directly through the normal video feed or Browser TV.
Locally rendered channels require FFmpeg with `libx264` and `drawtext`.
Audio-only, segmented M3U8
and programming redirects into a generated channel are not supported. Two
generated channels can run at once, with up to 12 viewers sharing each
renderer. Weather shows freshness and provider failures; unavailable audio
falls back to silence. Sports is disabled until a supported, authorized data
source is available.

### Browser TV and media checks

On **Player**, select a channel and choose **Watch in browser** above the external
player controls. TV mode requires a browser
that supports Media Source Extensions and H.264/AAC. The server allows two
simultaneous browser conversions. Volume, picture fit and shortcut settings
are local to the browser; burned-in subtitles cannot be turned off here.
External player endpoints continue to work independently.

**Check media** on Channels checks a page of saved entries and reports
metadata availability, duration differences, broken redirects and existing
full English subtitles. Metadata availability does not prove that the media
file can play. This check neither downloads subtitles nor changes Plex's
subtitle selection. Genre suggestions in the Plex Library are staged in
Selected Items and do not change the channel until you choose Done and save.

### Standalone archives

The archive contains application source, built web assets, production
dependencies, licenses, and the official Node.js 22.23.5 runtime. It is not a
single executable, and does not include FFmpeg. Extract the entire archive and
run `./dizquetv` on Linux/macOS, or `dizquetv.cmd` on Windows. The runtime
requires the system libraries supported by the corresponding official Node
distribution (Linux x64 requires glibc, not Alpine/musl).

FFmpeg must be installed separately on the host. A fresh database defaults to
`/usr/bin/ffmpeg`; on Windows, macOS, or a Linux installation with a different
path, set the executable path in FFmpeg Settings (use `--unlock` when needed).
Hardware encoding additionally requires appropriate drivers and FFmpeg support.

The launcher uses an existing `.dizquetv` directory in the current working
directory, as older versions did. Otherwise, it defaults to `$HOME/.dizquetv`
on Unix or `%USERPROFILE%\.dizquetv` on Windows, rather than the extracted
application directory. To use an existing database elsewhere, set `DATABASE` or
pass `-d`/`--database`; command line arguments take precedence. Relative paths
are relative to the directory from which you run the launcher. For example:

```
./dizquetv --port 8000 --database "/path/to/existing/.dizquetv" --unlock
```

Back up existing data before migrating or upgrading. Running `node index.js`
directly from source retains its existing default of `./.dizquetv`.

To build archives from a checkout on Linux, install the development dependencies
with `npm ci`, then run `npm run package` for all targets, or
`sh make_dist.sh linux` for Linux only. Other target selectors are `linux-x64`,
`macos-x64`, `win-x64`, and `win-x86`. The builder requires `curl`, `tar`,
`xz`, `unzip`, `zip`, and `sha256sum`. Node runtime downloads are pinned to
hard-coded SHA-256 checksums from the official Node distribution; each resulting
archive also has a `.sha256` file. Production dependencies are installed
separately from the lockfile without lifecycle scripts. Cross-target packaging
fails if the lockfile introduces platform-specific or installation-script
production dependencies, or the installed tree contains native modules.

The file allowlist `packaging-files.txt` prevents local databases, credentials
and other untracked files from entering the archive. When adding tracked source,
assets or locales, review and update this list; packaging from a Git checkout
and the packaging test reject mismatches. `Dockerfile-builder` provides the
required build tools but does not have Git metadata, so run the test from a
checkout as well.

The Docker build context is deny-by-default and uses the same allowlist for app
sources. Final images copy only production dependencies, runtime source,
resources, locales, and built public assets.

The builder creates Linux x64, macOS x64, Windows x64, and Windows x86 archives.
Automated packaged startup is tested on Linux x64; the macOS and Windows
archives are structurally checked but have not been runtime-tested here.
Run `node tests/packaging.js` for the Linux packaging/startup test, or
`PACKAGING_TEST_ALL=1 node tests/packaging.js` to additionally build and check
the other archives. The legacy release workflow still references old Nexe
executable filenames and must be updated separately before it can publish these
archives and their checksums.

Live Development: (using `nodemon` and the configured client bundler)
```
npm run dev-client
npm run dev-server
```

## Contribute

* Pull requests welcome but please read the [Code of Conduct](CODE_OF_CONDUCT.md) and the [Pull Request Template](pull_request_template.md) first.
* Tip Jar: https://buymeacoffee.com/vexorian

## License

 * Original pseudotv-Plex code was released under [MIT license (c) 2020 Dan Ferguson](https://github.com/DEFENDORe/pseudotv/blob/665e71e24ee5e93d9c9c90545addb53fdc235ff6/LICENSE)
 * dizqueTV's improvements are released under zlib license (c) 2020 Victor Hugo Soliz Kuncar
 * FontAwesome: [https://fontawesome.com/license/free](https://archive.fo/PRqis)
 * Bootstrap: https://github.com/twbs/bootstrap/blob/v4.4.1/LICENSE

## Thanks

 * DEFENDORe , George and everyone that worked on PseudoTV
 * Ahmed Said Al-Busaidi , for reporting exploits in advance before publishing in exploit-db.
 * Nathan for working on automation addons.
 * Timebomb, Rafael for the contributions during dizqueTV's active days.
 
 