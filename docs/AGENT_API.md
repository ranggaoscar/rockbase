# RockBase agent control plane

RockBase is designed to be driven by local AI agents (Hermes and others) as well as by
humans. This document is the contract for the agent boundary:

```
/internal/hermes/*        Bearer HERMES_INTERNAL_API_TOKEN, independent of dashboard JWT
```

It is mounted next to the existing shadow-campaign routes. Both routers share the same
prefix; the shadow router is mounted first, so `/accounts/available` keeps its old
meaning and this router owns `/accounts`, `/accounts/:id`, `/capacity`, `/posts`,
`/posts/:id` and `/sessions/:id/verify`.

The boundary never returns social cookies, account passwords, emails, proxy
credentials or media filesystem paths. Agents work with account ids and session
health, and the worker remains the only component that opens a browser.

## Authentication

```bash
export HERMES_INTERNAL_API_TOKEN="<unique secret>"
curl -H "Authorization: Bearer $HERMES_INTERNAL_API_TOKEN" http://127.0.0.1:3010/internal/hermes/capacity
```

Missing or wrong token: `401`. The token is configured only through the backend
environment; it is never derived from a dashboard login.

Publishing endpoints are additionally gated by `AUTOMATION_ENABLED=true`
(`503 AUTOMATION_DISABLED` otherwise), exactly like the dashboard posting routes.

## GET /internal/hermes/accounts

Paged inventory with safe fields only (`hasSession` is a boolean — the cookies
themselves are never returned).

| Query | Meaning |
|---|---|
| `platform=instagram\|tiktok` | case-insensitive platform filter |
| `health=HEALTHY,UNKNOWN` | one or more of `HEALTHY UNKNOWN NEEDS_RELOGIN CHECKPOINT EXPIRED PAUSED` |
| `status=active\|idle\|warming_up\|error` | account lifecycle status |
| `search=handle` | username contains (leading `@` stripped) |
| `limit` | 1-100, default 25 |
| `offset` | page offset |

```json
{
  "accounts": [
    {
      "id": "…", "username": "brescia.bali", "platform": "Instagram",
      "status": "active", "brandTag": "Brescia Bali", "warmingDay": 0,
      "lastActive": "2026-12-10T09:12:04.000Z",
      "sessionHealth": "HEALTHY", "sessionHealthReason": "Profile loaded",
      "sessionHealthCheckedAt": "2026-12-11T02:00:00.000Z",
      "hasSession": true, "createdAt": "2026-11-02T04:10:11.000Z"
    }
  ],
  "page": { "limit": 25, "offset": 0, "total": 63, "hasMore": true },
  "generatedAt": "2026-12-11T05:39:40.000Z"
}
```

`GET /internal/hermes/accounts/:id` returns `{ "account": { … } }` or `404`.

## GET /internal/hermes/capacity

Honest runtime + inventory numbers, never estimates dressed as facts:

```json
{
  "automationEnabled": false,
  "workerMode": "in-process",
  "redis": { "reachable": true, "queue": { "wait": 0, "active": 0, "delayed": 0, "failed": 0, "completed": 0 } },
  "browser": { "activeContexts": 0, "activePages": 0 },
  "inventory": { "total": 63, "byPlatform": { "Instagram": 40, "TikTok": 23 }, "byHealth": { "HEALTHY": 27, "CHECKPOINT": 12 }, "postable": 28, "withoutSession": 1 },
  "limits": {
    "workerConcurrency": 1,
    "throttleSeconds": { "min": 30, "max": 90 },
    "batchDelaySeconds": 300,
    "batchSize": 5,
    "maxPerAccountPerDay": 3,
    "maxAccountsPerSubmit": 20,
    "dailyPostingCapPerMachine": 60
  },
  "dailyCapacity": { "cap": 60, "usedToday": 18, "remaining": 42 },
  "activeHours": { "timeZone": "Asia/Jakarta", "window": "08:00-22:00", "enforcedByPostingWorker": true, "withinWindowNow": true }
}
```

`redis.reachable: false` means the queue could not be probed within 2.5s — the read
never hangs. `activeHours.enforcedByPostingWorker: true` now reflects real worker
behaviour: a job that reaches the worker outside 08:00-22:00 WIB is **deferred**, not
failed, to the next 08:00 WIB (job state `delayed`, post stays `pending`, audit action
`posting_deferred_outside_active_hours`).

`dailyCapacity` is the machine-wide ceiling (`POSTING_DAILY_CAP_PER_MACHINE`, default
60 per WIB day): a Redis counter is consumed per posting attempt and, when exhausted,
the job is deferred to tomorrow 08:00 WIB (`posting_deferred_machine_daily_cap`).
`usedToday: null` means Redis was unreachable — unknown, never assumed zero.

Capacity reality with no proxies: one IP, worker concurrency 1, 30-90s throttle and a
5 minute batch pause put the safe ceiling at roughly 50-80 posts per day per machine.
`maxPerAccountPerDay` and `dailyPostingCapPerMachine` are hard caps, not targets.

## POST /internal/hermes/posts

Queues one post per account. Body (JSON):

```json
{
  "accountIds": ["<id>", "<id>"],
  "caption": "Marmer untuk fasad tropis",
  "hashtags": ["marmer", "bali"],
  "mediaUrl": "https://cdn.example.com/reels/clip-01.mp4",
  "scheduleAt": "2026-12-11T09:00:00.000Z",
  "delayMinMinutes": 15,
  "delayMaxMinutes": 45,
  "spinCaptions": false,
  "allowUnhealthy": false,
  "workspaceId": "workspace-default",
  "campaignId": null
}
```

- `accountIds` — 1 to `HERMES_AGENT_MAX_ACCOUNTS_PER_SUBMIT` (default 20), de-duplicated.
- `mediaUrl` — `https://…` (the worker downloads it) or a filename/`/uploads/…`
  reference that already exists in `backend/uploads`. Allowed: jpg, jpeg, png, webp,
  gif, mp4, mov, avi, webm, mkv. TikTok accounts require a video file; image jobs for
  TikTok are skipped in preflight instead of queued to fail.
- `hashtags` — array, `#` optional, max 30.
- `scheduleAt` — optional ISO time, must be in the future and at most 30 days ahead.
- `delayMinMinutes` / `delayMaxMinutes` — per-account stagger after the first post
  (default 15-45, max 1440). The first account is queued immediately unless
  `scheduleAt` is set.
- `allowUnhealthy` — default `false`: only `HEALTHY`/`UNKNOWN` sessions are queued,
  every other account is returned in `skippedAccounts` with a reason.

### Idempotency

Send `Idempotency-Key: <unique per logical submission>`. The first request returns
`202`; any retry with the same key and payload returns `200` with
`{"idempotent": true, "operation": …}` and queues nothing. Per-account dedupe is
independently enforced by the same idempotency keys the dashboard path uses
(`accountId + media filename + content + campaign + rounded schedule`).

```json
{
  "idempotent": false,
  "message": "Queued 2 posts.",
  "submissions": [
    { "postId": "…", "accountId": "…", "username": "e2e_ig", "platform": "Instagram",
      "status": "pending", "scheduleAt": null, "scheduledDelayMinutes": 1,
      "contentPreview": "Marmer untuk fasad tropis\n\n#marmer #bali" }
  ],
  "skippedAccounts": [],
  "skippedCount": 0,
  "duplicateSkippedCount": 0,
  "redisAvailable": true,
  "delaySettings": { "minMinutes": 1, "maxMinutes": 1 },
  "media": { "filename": "e2e-01.mp4", "kind": "remote" },
  "limits": { "maxAccountsPerSubmit": 20 }
}
```

If Redis is unavailable the request still returns `202`, the rows are persisted as
`pending` with `results: {"<accountId>": {"status": "QUEUE_UNAVAILABLE"}}` and
`redisAvailable: false` — publishing is never faked.

## GET /internal/hermes/posts and /posts/:id

Paged submission read model: `status`, `scheduleAt`, `postedAt`, `accountIds`,
`mediaFiles`, `contentPreview`, and the per-account `results` map
(`pending_verify`, `published`, `failed`, `QUEUE_UNAVAILABLE`, …).

## POST /internal/hermes/sessions/:id/verify

Runs the real Playwright session check for one account (this opens a browser):

```json
{ "accountId": "…", "username": "…", "platform": "Instagram",
  "previousHealth": "CHECKPOINT", "health": "HEALTHY", "reason": "Profile loaded",
  "checkedAt": "2026-12-11T05:44:00.000Z" }
```

No saved session: `409 NO_SESSION`. Unknown account: `404`. Automation disabled:
`503 AUTOMATION_DISABLED`. There is deliberately no bulk variant here — bulk sweeps
belong to the scheduled `SessionHealthScheduler`, because 200 accounts in one HTTP
call is both slow and a bot-detection risk.

## Onboarding at fleet scale

Three surfaces, all additive to the endpoints above:

| Surface | Purpose |
|---|---|
| `GET /internal/hermes/onboarding` | derived fleet state: `total`, `byPlatform`, `totals`, `needsAction` |
| `GET /internal/hermes/onboarding/accounts?state=&platform=&search=&limit=&offset=` | paged list with `onboardingState` per account |
| `POST /internal/hermes/sessions/verify-batch` + `GET /internal/hermes/sessions/verify-batch/:id` | queue a sequential verification sweep and poll its progress |
| `POST /api/accounts/import-cookies-bundle` | dashboard/operator bulk cookie transplant (admin + local origin) |

### Onboarding states (derived, never stored)

| State | Meaning |
|---|---|
| `NO_SESSION` | account row exists but no cookie jar yet — login has not happened |
| `UNVERIFIED` | cookies imported, session not verified |
| `VERIFIED` | `sessionHealth=HEALTHY` |
| `NEEDS_RELOGIN` / `CHECKPOINT` / `EXPIRED` | platform rejected the session; human action required |
| `PAUSED` | account `status=idle` — excluded from verification and posting |

`needsAction = NO_SESSION + NEEDS_RELOGIN + CHECKPOINT + EXPIRED`.

```bash
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3010/internal/hermes/onboarding
```

```json
{
  "total": 63,
  "byPlatform": {
    "Instagram": { "NO_SESSION": 0, "UNVERIFIED": 0, "VERIFIED": 27, "NEEDS_RELOGIN": 0, "CHECKPOINT": 12, "EXPIRED": 0, "PAUSED": 1 },
    "TikTok":    { "NO_SESSION": 0, "UNVERIFIED": 0, "VERIFIED": 0, "NEEDS_RELOGIN": 23, "CHECKPOINT": 0, "EXPIRED": 0, "PAUSED": 0 }
  },
  "totals": { "…": 0 },
  "needsAction": 35
}
```

### Cookie bundle import (operator route)

Login stays human-controlled — the platform connectors never type or submit a
password. This route only transplants cookie jars that a human already captured
(exported with the existing `GET /api/accounts/:id/cookies` or a browser export),
one row per account, with preflight validation:

```bash
curl -s -X POST http://127.0.0.1:3010/api/accounts/import-cookies-bundle \
  -H "Content-Type: application/json" \
  -d '{
    "autoVerify": true,
    "bundle": [
      { "username": "brescia.bali", "platform": "Instagram", "brandTag": "Brescia Bali",
        "cookies": [ { "name": "sessionid", "value": "…", "domain": ".instagram.com", "path": "/" } ] }
    ]
  }'
```

Per-entry outcomes: `created` / `updated` / `skipped` (+ `errors[]` with the exact
reason). Required cookies are enforced before anything is stored:

- Instagram: `sessionid`, `csrftoken`, `ds_user_id`, `mid`
- TikTok: `sessionid`, `sessionid_ss`, `ttwid`

Limits: `MAX_COOKIE_BUNDLE_ENTRIES` (default 200) per request. On success the route
returns `verification: { batchId, total, queued }` and — when `autoVerify` is not
`false` — a background verification batch is queued for exactly the imported
accounts.

### Verification batches

200 accounts must never be checked inside one HTTP request or in parallel from one
IP, so verification is queue work: BullMQ `verificationQueue`, concurrency 1,
lockDuration 3 minutes, job id `<batchId>__<accountId>` (a replay cannot double-check
an account).

```bash
curl -s -X POST http://127.0.0.1:3010/internal/hermes/sessions/verify-batch \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"platform": "Instagram", "limit": 50, "label": "post-import-sweep"}'
# 202 { "batchId": "vb_…", "total": 50, "queued": true, "skipped": 0 }

curl -s -H "Authorization: Bearer $TOKEN" \
  http://127.0.0.1:3010/internal/hermes/sessions/verify-batch/vb_…
# { "batch": { "total": 50, "done": 12, "healthy": 9, "needsRelogin": 3, …,
#              "status": "running", "label": "post-import-sweep" } }
```

Progress lives in Redis for 7 days (`rockbase:verify-batch:<id>`); the durable
record of each check remains `SocialAccount.sessionHealth*` + `ActivityLog`.
`503 QUEUE_UNAVAILABLE` means Redis is down and **nothing was queued** — never
reported as success.

## Not in this contract (yet)

- session onboarding / login automation — login stays human-controlled; the API
  reports `hasSession`, imports prepared cookie bundles, and queues verification
- proxy *rotation* across accounts (a proxy can be assigned per account via
  `proxy`/`proxyId` in `POST /api/accounts` and the CSV import `proxy` column, but
  nothing rotates or retries through a different proxy yet)

## Agent examples

```bash
# Who can I post to right now?
curl -s -H "Authorization: Bearer $TOKEN" \
  "http://127.0.0.1:3010/internal/hermes/accounts?health=HEALTHY&limit=100"

# Capacity before a campaign
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3010/internal/hermes/capacity

# Queue one post per account, idempotent
curl -s -X POST http://127.0.0.1:3010/internal/hermes/posts \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -H "Idempotency-Key: campaign-2026-12-11-brescia-bali" \
  -d '{"accountIds":["<id1>","<id2>"],"caption":"…","hashtags":["marmer"],
       "mediaUrl":"/uploads/1730000000000-abc123.mp4"}'
```

## Phones (physical Android, Windows Local Mode)

Same bearer token. Phones are plugged into the RockBase PC over USB and registered once (by the agent
or on the Phones & Accounts page).
All phone endpoints answer `501 PHONES_LOCAL_ONLY` outside Windows Local Mode.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/internal/hermes/phones/usb` | Phones plugged in right now, registered or not, with app slots (`users[].instagramInstalled`, `users[].tiktokInstalled`) and a `next` hint (allow USB debugging / register / scan). |
| POST | `/internal/hermes/phones/register` | `{ serial, name? }` → 201. First registration of a plugged-in phone; a phone that already carries a RockBase identity (registered on another PC) is adopted, not overwritten. `409` when already registered here. |
| GET | `/internal/hermes/phones` | Phones, status, `busy`, accounts seen by the last scan (`accountsSeen`, split in `accountsSeenByPlatform: { Instagram, TikTok }`), accounts mapped to each phone (`platform`, `slot`: Utama / Dual app) and `publishApproved`. `reelPublishMode` is the configured Reel policy or `null`. |
| GET | `/internal/hermes/phones/:id/accounts` | Scan inventory per platform and app slot (`slots[].platform`: `Instagram` / `TikTok`): `rockbase` match (engine/health) or new, `missing` when no longer seen, and `today` for accounts that post through this phone (`state`: `posted` · `posting` · `checking` · `manual` · `login` · `scheduled` · `failed` · `idle`, with `at` and `detail`; WIB day, `posted` only after verification). `platforms.{Instagram,TikTok}` = `{ detected, connected, postedToday }`. `loginRequired[]` / `checkSession[]` carry `platform`. Includes live `scan` progress. |
| POST | `/internal/hermes/phones/:id/scan` | Start a read-only account scan (202) of every slot with Instagram and/or TikTok; accounts added on the phone appear on the next scan. Poll `/accounts` until `scan.state` is `done` or `failed`. Never switches the active account (TikTok: inside "Beralih akun" only "Tutup" is tapped — an injected tap on a TikTok account row removes that account from the phone). A `failed` scan with `partial:true` preserves previous unseen entries. Read `scan.slots[].reason`; do not map all until a complete scan. |
| POST | `/internal/hermes/phones/:id/map` | `{ "usernames": [...], "platform"?: "Instagram" | "TikTok" }` or `{ "all": true }`. Without `platform` a username maps on every platform the last scan saw it on; the same username on Instagram and TikTok are two RockBase accounts. Existing accounts move to the phone (browser cookies kept), unknown ones are created. Phone posting (`/phone-posts*`) is Instagram-only for now: TikTok accounts are inventoried and mapped, not posted. Each outcome is `mapped`, `created`, `already` or `skipped` with a reason. |
| POST | `/internal/hermes/phone-posts/batch` | **Preferred.** `{ batchKey, pace?, startAt?, shuffle?, allowPartial?, posts: [{ accountId, caption, media, reelPublish? }] }` → 202 with the plan (`mediaKind`: `PHOTO` or `REEL`, planned start per account, WIB). 1–50 items. Atomic by default. With `allowPartial:true` only valid rows queue; inspect `rejected[]` (zero-based index, accountId, error). If none qualify, HTTP 400. Replay the identical request with the same `batchKey`; changing a Reel publishing request returns 409. `warnings` flags identical captions/images across accounts. |
| GET | `/internal/hermes/phone-batches/:batchKey` | Plan + live status per account (`counts`, `plan[].status`, `reason`, `plannedStartWib`, `publishBoundaryAt`, `publishedAt`) and `rejected[]`. `publishedAt` reports the attempt time only on `COMPLETED`, not an Instagram timestamp. |
| POST | `/internal/hermes/phone-batches/:batchKey/pause` | Durable: queued → `PAUSED`. In-flight preparation stops at a checkpoint, `NEEDS_ATTENTION` (`BATCH_PAUSED`). Inspect any draft. Cannot recall a Share whose boundary was already crossed. |
| POST | `/internal/hermes/phone-batches/:batchKey/resume` | Only approved `PAUSED` rows without a boundary return to `QUEUED`. Existing deliveries or the periodic sweep pick them up. Check the returned counts. |
| POST | `/internal/hermes/phone-media/prepare` | `{ media: "/uploads/<file>.mp4|mov|m4v|jpg|png" }` → 200 `{ media, sha256, mediaKind, changed, adjustments[], output }`. Makes a phone video Reel-ready (see *Phone videos* below) and returns the prepared `/uploads/reel-….mp4`. Idempotent. Optional: `/phone-posts` and the batch do the same automatically; calling it first lets you tell the admin what changed and keeps large batches fast. 400 when the video cannot be posted (e.g. longer than 90 s). |
| POST | `/internal/hermes/phone-posts` | Single post: `{ accountId, caption, media: "/uploads/<file>.png|jpg|mp4", idempotencyKey, pace?, reelPublish? }` → 202. Paced like a batch of one (`pace: "none"` = immediately, operator tests only). |
| GET | `/internal/hermes/phone-posts/:id` | Job status (`QUEUED`, `RUNNING`, `READY_FOR_REAL_POST`, `COMPLETED`, `SKIPPED`, `NEEDS_ATTENTION`, `AMBIGUOUS`, `PREPARATION_EXPIRED`, ...) with `notBefore`, `pace`, `batchId`. |
| POST | `/internal/hermes/phone-posts/:id/reconcile` | Queue one more **read-only** profile check (counter, newest post, caption); never presses Share. Accepted for an `AMBIGUOUS` post whose Share boundary was crossed (confirmed → `COMPLETED` / `RECONCILED`) and for a Reel stopped before Share with `REEL_MANUAL_REVIEW` / `REEL_AUDIO_REVIEW` that a person finished by hand (confirmed → `COMPLETED` / `MANUAL_CONFIRMED`; needs `result.postCountBefore`). 202 with `job.reconcile` (`state`, `manual`, `attempts`, `nextAt`); 409 otherwise. |
| GET | `/internal/hermes/phone-auto` | Automatic queue filling: `{ enabled, catalog, retriesPerAccount, pace }`. `enabled` is `PHONE_AUTO_BATCH=1`; `catalog` is the operator file (`PHONE_AUTO_CATALOG`, default `content/phone-auto-catalog.json`). |
| POST | `/internal/hermes/phone-auto/plan` | Fill today's queues now: `{ dryRun? }` → `{ dayKey, catalog: { entries, rejected[] }, considered, queued: [{ batchKey, accounts, phones }], skipped: [{ username, platform, reason }], message }`. Queues at most 50 posts per batch (`auto-<YYYYMMDD>-<n>`), one item per account, slot order, `pace` from `PHONE_AUTO_PACE` (default `cepat`). Guard rails: one Share per account per WIB day, a kept draft counts like a Share, `PHONE_AUTO_MAX_JOBS_PER_ACCOUNT` retries (default 2), nothing queued outside 08:00–22:00 WIB, and an account with work in flight is never queued twice. Publishing still needs `ANDROID_PUBLISH_APPROVED`. With `PHONE_AUTO_BATCH=1` the scheduler sweep repeats this every 5 minutes, so the phones never wait for a hand-made batch. |

Pacing (`pace`, default `PHONE_POST_PACE` or `cepat`). A phone does one account at a time:

| pace | pause between accounts | about one post every | 10 accounts |
| --- | --- | --- | --- |
| `cepat` | 1–3 min | 5–8 min | ~1 h |
| `normal` | 3–8 min | 8–13 min | ~1.5 h |
| `santai` | 10–20 min | 15–25 min | ~3 h |

All Android posts including `pace: "none"`: one Share attempt per RockBase account per WIB day.
A crossed boundary counts even on `AMBIGUOUS`; never resubmit automatically. Browser settings are separate.
Paced jobs: 08:00–22:00 WIB (later posts roll to the next morning), minimum 4 minutes between
publication attempts on one phone. An unavailable enabled phone waits for READY; inspect ATTENTION manually. Each session: open the account's app slot →
switch to the account → read-only scroll of the home feed (cepat 1–2 min; no likes, follows or taps on
content) → build the post → Share once → confirm (profile identity, counter +1 and caption prefix on the newest
photo, or Reel type, owner and full normalized caption for Reels; incomplete evidence stays ambiguous) → stay on the feed 20–45 s.

Content rules the phone enforces:

- `media`: one PNG/JPEG (up to 20 MiB) or a phone video (MP4/MOV/M4V, 1–90 s, up to 2 GB)
  directly in `/uploads/`. Mixed batches are accepted. Install `ffmpeg` and `ffprobe` on PATH.
  **Phone videos:** copy the file as it comes from the camera or editor; RockBase prepares it for
  the Reel profile before queueing — upright 1080x1920 (rotation flag applied), SDR BT.709 (HDR
  tone-mapped), ≤ 30 fps, H.264 + AAC, MP4, and **all metadata removed (GPS location, device,
  dates)**. Another aspect ratio (landscape, square, 4:5) keeps the whole picture with black bars;
  nothing is cropped beyond 4 %, trimmed or added. A file already in that profile is used unchanged.
  The prepared `/uploads/reel-<sha>.mp4` is what the job stores (`mediaSha256`); the response field
  `mediaPrepared` (`{ from, media, adjustments }`; batch: per `index`) says what changed. Adjustment
  codes: `rotated`, `hdr-to-sdr`, `resized`, `cropped`, `letterboxed`, `frame-rate`,
  `video-reencoded`, `audio-aac`, `location-removed`, `metadata-removed`, `extra-streams-removed`,
  `container-mp4`. Tell the admin about `letterboxed` (a vertical recording looks better). One video
  is prepared at a time at low priority (about 5 s per 12 s clip on an office PC). `mediaKind` is inferred; the existing job type and idempotency keys are unchanged.
- **Reels default to preparation only.** On a registered physical phone, automatic publication requires
  `ANDROID_PUBLISH_APPROVED=true` plus the same `ANDROID_REEL_PUBLISH_MODE` on API and worker.
  Check `GET /internal/hermes/phones` first. Set `reelPublish` to that exact mode **per authorized MP4**
  (single post or each batch item). Never infer permission from a photo job or from the server mode.
  Old jobs and omitted options remain manual. Invalid types/photos: 400. Mode off or different: 409
  on a single request; check `rejected[]` on partial batches. Never retry with a different key.
- `direct_only` stops for audio review. `disable_meta_ai` selects “Nonaktifkan dan bagikan”;
  `allow_meta_ai` selects “Bagikan” on the recognized Instagram 458 Indonesian original-audio sheet.
  Both publish and decide whether others can use the account's original audio in Meta AI videos,
  including future Reels. Obtain explicit approval for the account, content and decision. Without this
  sheet, all three modes allow a recognized direct Share, leaving existing preferences unchanged.
- `REEL_AUDIO_REVIEW` / `REEL_MANUAL_REVIEW`: inspect the phone; not success or a login error.
  `result.draftDiscarded` indicates verified cleanup of an unshared draft. Unknown screens stop the flow.
  After the Share boundary, `AMBIGUOUS` is never retried. When the Share itself completed but the result
  could not be confirmed, RockBase re-checks read-only at about +10 min, +30 min and +2 h (08:00–22:00 WIB,
  under the phone lease). A confirmed post becomes `COMPLETED` with `verificationResult: RECONCILED`;
  `job.reconcile` / `plan[].reconcile` report `pending`, `confirmed` or `exhausted`. After `exhausted`, or
  when Share was interrupted (no re-check, phone held for a person), check Instagram manually.
  A Reel stopped **before** Share either leaves the phone clean (`result.draftDiscarded: true`; the
  queue continues, the job may be requeued) or keeps its draft on the phone (About Reels, unrecognised
  screen). A kept draft holds the account for the WIB day (no second post next to it) and is checked
  read-only at about +20 min, +2 h and +6 h; a match becomes `COMPLETED` / `MANUAL_CONFIRMED`.
  Under `allow_meta_ai`, the first-Reel "Tentang Reels" sheet counts as the approved Share surface.
  See [phone Reel setup and validation](PHONE_REEL_PUBLISH.md).
- `caption`: printable ASCII and line breaks, up to 2200 characters. **No emoji or accented letters**
  (the phone types through ADB key events); such a caption is refused with 400 before anything queues.
- Give every account its own caption and image variant; identical content across accounts on one day
  is the strongest signal that accounts belong together.

**Campaign Monitor** in Phones & Accounts uses the Windows Local Mode Admin API, not an internal
Hermes token. `GET /api/android/devices/campaigns?key=<batchKey>` lists phone batches and returns
the selected plan (newest by default). Totals count jobs, not admissions rejected before scheduling.
The login filter reflects current account health, while a historical skip remains a skip. Schedule
is earliest planned start (WIB), not publication time. The UI refreshes about every six seconds.
`POST /api/android/devices/campaigns/:key/pause` requires JSON `{"confirm":"pause"}`. For `/resume`
send `{"confirm":"resume","revision":"<selected.revision>"}`. A changed paused set or publish mode
returns 409: read the current state and confirm again. Resume can release due approved photos and opted-in Reels;
it does not grant approval, replay terminal work or start a stopped backend.
`POST /api/android/devices/campaigns/:key/retry/:jobId` with `{"confirm":"retry"}` queues one fresh
attempt for a post that stopped without pressing Share (failed, interrupted, needs attention or
skipped), using the same account, caption and media. The server re-checks the day's guard rails and
answers 409 with a plain reason when the post may not be sent again: Share already crossed today,
the account already used its Share, a draft may still be on the phone, work is in flight, or the
per-day retry cap (`PHONE_RETRY_MAX_PER_DAY`, default 3) is reached. Each plan entry carries
`retryBlock` (null = the "Kirim ulang" button may offer this post; a string = why not).

Behaviour an agent can rely on:

- A phone post runs only under the phone's device lease, so it never overlaps a scan, another job or
  operator control. The worker opens the account's app slot, switches to the account through
  Instagram's account switcher, and continues only when the profile title matches exactly.
  A scan lists candidates, not live session proofs. The worker checks the title again after the switch
  and validates the Android slot and username immediately before Create. A recognized signed-out
  dialog naming the target before Share records `SKIPPED` (`verificationResult: SECURITY_LOGIN_REQUIRED`)
  and sets `androidHealth: LOGIN_REQUIRED`. Valid new single/batch requests for this account record
  a terminal skip without queueing or reserving a time. Other valid accounts keep their slots.
  A previously scanned profile absent from a complete scan of its assigned slot is skipped as
  `ACCOUNT_MISSING` (Periksa sesi), not marked logged out. A never-scanned mapping is still invalid.
  Invalid inputs still obey atomic validation. A non-attributable login wall on a shared slot is
  `SLOT_LOGIN_REQUIRED` on the job only; unrelated accounts are not marked signed out.
  In Phones & Accounts, sign in manually on the indicated phone and app slot, open that profile,
  then use Verifikasi (`POST /api/accounts/:id/android/verify-identity`). A scan alone is not proof.
  A matching profile restores eligibility for future requests only. Never replay a skipped job or
  retry an uncertain Share. On an exact named switch logout, persist the skip first. Only a stable
  Instagram notice on the leased phone and correct slot permits one Back. `result.logoutRecovery`
  is `RESTORED` only for a clear return to the previous profile. `REVIEW_REQUIRED` holds that phone
  in `ATTENTION`; other phones are independent. Close the notice manually, open an active profile in
  that slot and choose **Sudah ditutup, cek HP**. This read-only screen check releases the phone,
  not the login flag. Account verification is separate.
- At worker startup and every 30 seconds, RockBase checks all pages of queued jobs for missing
  Redis deliveries. It respects `notBefore`, skips unapproved posts and never restores a post
  across the Share boundary. Waiting reuses the same delivery without consuming a retry.
  A disconnected phone is probed again on its own turn (normally after 60 seconds) under its
  lease, including identity verification. It does not need an open dashboard. `ATTENTION` and
  `ERROR` still require review; jobs are never moved to a different phone.
- If a worker loses its lease mid-operation, check the affected phone. Before Share the job is
  `INTERRUPTED`; during publication or after crossing the boundary it is `AMBIGUOUS`. Neither
  state triggers an automatic repost. A paused job remains paused.
- Local regression only: `npm run test:android-phone-recovery` in `backend` on Windows requires
  `ROCKBASE_MODE=local`, a fresh schema-only SQLite `DATABASE_URL` with `scratch` in the path,
  `ANDROID_PUBLISH_APPROVED=false`, `ANDROID_DISPOSABLE_REDIS=true`, `REDIS_HOST=127.0.0.1` and
  a dedicated empty Redis on `REDIS_PORT` above 20000. Use disposable instances only. The test
  simulates USB and stops at a test composer; it exercises real queue and database state.
- For photos with `ANDROID_PUBLISH_APPROVED` unset the job stops at `READY_FOR_REAL_POST` (post built, Share not
  pressed) and holds that phone up to `ANDROID_PREPARED_HOLD_MINUTES` (30) — so batches are meant for
  publish-approved RockBase. With it set, Share is pressed at most once per job; a confirmation that
  cannot be read ends `AMBIGUOUS` and is never retried automatically.
- Setup prompts: only a verified optional `Lain kali` is eligible. For the Redmi setup sheet missing
  from the hierarchy, verify two matching captures of the exact title and buttons; no coordinate
  fallback on another layout. Unrecognized overlays require review. Do not accept WhatsApp sharing.
- Photo UI: Indonesian (Instagram 458) and English (447). Reel UI: Indonesian 458, 1080×2400. Use light mode, screen on and
  unlocked while plugged in. [Screen Off otomatis](PHONE_SCREEN_OFF.md) can blank a compatible physical panel during an assigned job without sleeping Android.
  Unexpected Instagram UI ends `NEEDS_ATTENTION` with a screenshot; nothing is
  tapped blind. After an Instagram update, rehearse once without posting:
  `npx ts-node --transpile-only src/scripts/android-phone-post-probe.ts <serial> uploads/<img> --expect <username>`.
- Chromium accounts keep using `POST /internal/hermes/posts`; phone accounts are skipped there with
  the reason `Android account: publish through the Android device queue`.