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
    "maxAccountsPerSubmit": 20
  },
  "activeHours": { "timeZone": "Asia/Jakarta", "window": "08:00-22:00", "enforcedByPostingWorker": false, "withinWindowNow": true }
}
```

`redis.reachable: false` means the queue could not be probed within 2.5s — the read
never hangs. `activeHours.enforcedByPostingWorker` is reported as `false` until the
posting worker enforces the window (today only the engagement/campaign workers do).

Capacity reality with no proxies: one IP, worker concurrency 1, 30-90s throttle and a
5 minute batch pause put the safe ceiling at roughly 50-80 posts per day per machine.
`maxPerAccountPerDay` is a hard cap, not a daily target.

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

## Not in this contract (yet)

- session onboarding / login automation — login stays human-controlled; the API only
  reports `hasSession`
- account creation and cookie import — use the dashboard routes
  (`POST /api/accounts`, `POST /api/accounts/:id/cookies`) from Local Mode or with an
  admin JWT
- enforced active hours in the posting worker (reported as `false` today)
- proxy assignment on account creation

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
