# ROCK BASE Local Mode

Local Mode is for one Windows operator running RockBase on one computer.

## Start

```bat
START_ROCKBASE.bat
```

The launcher starts RockBase on:

```text
http://127.0.0.1:5173
```

Local Mode does not require a RockBase dashboard username/password. It does **not** bypass Instagram or TikTok login: account sessions still require a human to log in through Farm View / Session Control and explicitly save the session.

## Security boundary

Local Mode sets:

```text
ROCKBASE_MODE=local
```

The backend binds to `127.0.0.1` and rejects non-loopback requests. The frontend dev server also binds to `127.0.0.1`.

Local Mode is not for:

- LAN access
- another computer
- phone access
- VPS
- public hostname

Use Server Mode for those cases. Server Mode keeps Docker and dashboard authentication.

The Hermes internal API keeps its independent bearer-token boundary in both modes.

## Local prerequisites strategy

The launcher checks for Node and Redis. When `winget` is available, it can attempt to install:

- Node LTS through `OpenJS.NodeJS.LTS`
- Redis through `taizod1024.redis-windows-fork` (MIT-licensed portable Windows build distributed through winget)

No third-party binary is committed into this repository. If a package install is unavailable or Redis cannot start, Local Mode stops safely rather than bypassing queue safety.

The launcher installs project dependencies when missing, generates the Prisma client, and runs `npx playwright install chromium` for the project-local browser runtime. It does not log into social platforms or create social posts.

## Local data contract

To preserve compatibility with existing non-Docker installs, Local Mode keeps current repository-relative paths:

| Data | Local path |
|---|---|
| SQLite database | `backend/prisma/dev.db` when `DATABASE_URL=file:./dev.db` |
| configuration and encryption key | `backend/.env` |
| uploads | `backend/uploads/` |
| verified database backups | `backend/backups/` |
| logs | `backend/logs/` |
| Redis runtime data | `rockbase-data/redis/` |

Do not delete or replace `backend/.env` after sessions exist. `ENCRYPTION_KEY` remains required to decrypt saved cookie sessions.

The Local Mode launcher starts Redis with `--bind 127.0.0.1` and protected mode enabled. Its Redis persistence stays under `rockbase-data/redis/`, not the repository root.

## Phones (HP) on this PC

Phones are plugged in over USB and appear on Home ("Social media di HP") and on the HP page.

What another PC needs before a phone moves there:

1. Android SDK platform-tools (`adb`) in `%LOCALAPPDATA%\Android\Sdk\platform-tools`, or
   `ANDROID_SDK_ROOT`/`ANDROID_HOME`, or `adb` on `PATH`.
2. Internet once: the live screen downloads `scrcpy-server` and checks its SHA-256.
3. On the phone, the first time it is plugged into that PC: tap **Allow USB debugging** and tick
   *Always allow from this computer*. On Xiaomi/MIUI keep **USB debugging (Security settings)** on,
   otherwise taps are refused.

Moving a phone between PCs:

- Each PC keeps its own registry. Registering a phone that already carries a RockBase identity
  marker ADOPTS it, so the phone keeps working on every PC it was registered on.
- A phone whose marker changed (factory reset, or an older RockBase overwrote it) is locked as
  "Perlu dicek"; the HP page offers **Sambungkan lagi** after you confirm it is the same phone.

Moving an account between phones: log it in on the other phone, scan that phone, connect it.
An account that its old phone's last scan no longer shows moves automatically; an account logged
in on both phones moves only with **Pindah ke sini**.

ADB watchdog: when Windows still lists a phone's ADB interface but ADB lost it for 30 s, RockBase
restarts the ADB server (up to 3 tries, 60 s cooldown, never while a job holds a phone).
Disable with `PHONE_ADB_WATCHDOG=false`. Measured on the Redmi rig: phone back in 37-56 s, live
screen back about 3 s later.

## Stop

Run:

```bat
STOP_ROCKBASE.bat
```

The helper sends a loopback-only shutdown request to the backend, waits for its graceful session/browser cleanup path, then closes the Local Mode frontend listener. It intentionally does not hard-kill every Node process. Redis remains running locally for the next start.

## Server Mode

Use [setup-rockbase.ps1](../setup-rockbase.ps1) and the Docker workflow for shared/team/server use. See [UPGRADE.md](UPGRADE.md) for existing-install upgrades.
