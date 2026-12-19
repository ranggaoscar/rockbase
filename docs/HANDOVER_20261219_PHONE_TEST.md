# Handover — uji live 19 Des 2026 (build `d23a086`, tag `phone-build-20261219`)

Uji live pipeline posting HP (planner otomatis + batch auto) dihentikan operator pukul 08:57 WIB.
Dokumen ini mencatat apa yang sudah jalan, apa yang rusak, apa yang sudah diperbaiki sesudah
build terkunci, dan apa yang harus diketahui agent berikutnya.

## 1. Yang dijalankan

- Instance uji: `scratch/rb-hp-test/run.cjs` dengan `RB_PUBLISH=1` (ANDROID_PUBLISH_APPROVED=true),
  `ANDROID_REEL_PUBLISH_MODE=allow_meta_ai`, `PHONE_AUTO_BATCH=1` (run pertama), lalu
  `PHONE_AUTO_BATCH=0` (run kedua setelah restart) + resume manual batch. Backend :3011, frontend :5175,
  Redis in-memory acak, DB `hp-test.db`.
- 08:00:23 WIB — planner otomatis membuat `agent-batch:auto-20261219-1`: 42 akun (semua akun Android
  yang boleh posting hari ini), 2 TikTok dilewati (tidak ada di scan). Satu batch, urut slot, 24 video
  slab marmer berbeda (dari `backend/content/phone-auto-catalog.json`).
- Sebelum posting, worker melakukan scan akun read-only per HP (~3 mnt): HP-1 11 IG + 5 TikTok;
  HP-7D73 20 IG + 6 TikTok.
- Job pertama mulai 08:02:59 (HP-7D73) dan 08:05:12 (HP-1).

## 2. Hasil sampai dihentikan (08:57 WIB)

| Hasil | Akun | Kapan | Materi |
| --- | --- | --- | --- |
| COMPLETED / SUCCESS | @adamarmerdisini (HP-7D73 IG u0) | 08:32–08:37, Share 08:36 | rb-v-statuario-verde-20261218.mp4 |
| COMPLETED / SUCCESS | @asep.jaya.makmur (HP-7D73 IG u0) | 08:40–08:46, Share 08:45 | rb-v-portoro-silver-20261218.mp4 |
| AMBIGUOUS / UNVERIFIED | @gold.marble3 (HP-7D73 IG u0) | 08:49–08:55, Share 08:54 | rb-v-new-empire-20261218.mp4 |
| NEEDS_ATTENTION / REEL_MANUAL_REVIEW | @adamarmeroke (HP-7D73 IG u0) | 08:02:59–08:06 | rb-v-compress-statuario |
| NEEDS_ATTENTION / REEL_MANUAL_REVIEW | @rinoenoki (HP-1 IG u0) | 08:05–08:07 | rb-v-statuarieto |
| NEEDS_ATTENTION / REEL_MANUAL_REVIEW | @aliaasoy (HP-1 IG u0) | 08:31–08:33 | rb-v-artic-gold |
| PAUSED (antrean, dihentikan operator) | 36 akun (HP-1 24, HP-7D73 12) | — | — |

Status perangkat saat berhenti: HP-1 `ATTENTION` (`[IG_REEL:0] Periksa Reel @aliaasoy di Utama`),
HP-7D73 `READY`. Instance sudah dimatikan; Redis & backend tidak berjalan.

### Sisa keadaan di HP (perlu dibersihkan sebelum uji berikutnya)

- HP-1 (`423e3dda`): Instagram terbuka di modal (`TransparentModalActivity`) — sisa dialog draf
  @aliaasoy; sebelumnya ada draf @rinoenoki juga (picker dengan video terpilih).
- HP-7D73 (`e927292d7d73`): draf Reel @adamarmeroke belum selesai (`draftDiscarded:false`);
  reconcile manual sudah jalan 1/3: "Instagram is inside an unfinished Reel composer".

## 3. Kendala yang ditemukan

### 3.1. HP-1 memakai Instagram berbahasa Inggris / build UI berbeda (BELUM DIPERBAIKI)

- Tile picker HP-1: `"Selected Video thumbnail created on 19 Desember 2026 8:05"` — template English
  + nama bulan Indonesia + jam 24-an tanpa AM/PM. Parser lama → `null`.
- Setelah tile terpilih, tombol Next = `next_button_textview` dengan content-desc `Next`
  (kode mengharapkan `Selanjutnya` → "Missing or disabled video picker Next").
- Lebih dalam lagi: setelah tap Next, layar editor Reel di build HP-1 hanya menampilkan
  `capture_interactive_drawable_container` desc `Reel preview playing`; tombol-tombolnya
  (`clips_right_action_button` desc `Berikutnya`, dll.) **tidak ada di accessibility tree**.
  Jadi `reelEditor()` tidak akan mengenali layar ini. Perlu pemetaan UI ulang untuk build IG di HP-1
  (koordinat/warna seperti quick-editor foto, atau dump UI lengkap) — semua string Reel di
  `AdbInstagramUiAdapter.ts` saat ini hardcoded Indonesia.
- Rekomendasi produk: jangan pakai jalur Reel untuk HP-1 sampai build IG-nya dipetakan ulang, atau
  samakan bahasa aplikasi Instagram.

### 3.2. Ganti menit di picker bikin gagal (SUDAH DIPERBAIKI di branch ini)

- HP-7D73 @adamarmeroke: staging 08:02:59 → tile `dibuat pada ... 8:02` tapi jam perangkat
  sudah 8:03 → selisih 1 menit → `staged image did not appear in the picker`.
- Perbaikan: toleransi 1 menit untuk video di `selectStagedImage` (matches + post-selection check);
  guard satu kandidat (`Ambiguous video selection`) tetap ada.

### 3.3. Parser tanggal tile belum mengenal template campuran (SUDAH DIPERBAIKI di branch ini)

- `parseTileCreatedAt` sekarang menerima:
  - `created on <day> <Month> <year> <H>:<MM>` (nama bulan EN maupun ID, 24 jam)
  - `dibuat pada <day> <Month> <year> <H>:<MM>` (EN/ID)
  - `<month-first>` dengan/tanpa AM/PM, `created on` / `dibuat pada`
  - bulan tak dikenal → `null` (tidak menebak).
- Tambahan: `console.info('[RockBase] staged minute', ...)` saat tile tidak ketemu (diagnosa).

### 3.4. Satu kegagalan Reel = HP berhenti total sampai operator klik Verifikasi (BELUM DIPERBAIKI)

- Kegagalan `REEL_MANUAL_REVIEW` mengembalikan `deviceAttention` bila pembersihan draf gagal
  (`abandonUnsharedReel` mengembalikan false). HP → `ATTENTION`; semua job di HP itu menunggu
  ("Phone ATTENTION; waiting for READY") → antrean HP berhenti.
- Uji ini bisa lanjut karena operator menandai HP sudah diperiksa (update status `READY` di DB).
- Ini bertentangan dengan keinginan alur: "skip akun itu, tandai error, lanjut akun berikutnya".
  Perbaikan yang perlu: bila hp bisa dipastikan bersih (kembali ke feed/profil, tidak ada draf),
  lepaskan device ke READY dan tahan hanya di level akun; kalau draf benar-benar tertinggal,
  ATTENTION memang disengaja + akun di-hold (`heldForManualPost`).
- Catatan: jalur pemulihan draf dari kegagalan di picker (sebelum composer jadi) perlu
  memperbaiki `abandonUnsharedReel`/`discardBlockedReel` agar mengembalikan `true` dan
  tidak menyisakan dialog modal.

### 3.5. AMBIGUOUS @gold.marble3

- Share ditekan 08:54, verifikasi awal belum konfirmasi (status `AMBIGUOUS`), reconcile otomatis
  dijadwalkan (10/30/120 menit). Jangan kirim ulang; cek profil IG @gold.marble3 manual.

### 3.6. Yang terbukti jalan

- Planner otomatis 08:00 (env `PHONE_AUTO_BATCH=1`) membuat batch lengkap tanpa campur tangan.
- Urutan slot & pacing `cepat`: 1 akun per HP per sesi, jeda antar akun ±2–4 mnt, Share 08:36 →
  08:45 → 08:54 (spacing 4+ menit terjaga).
- Publish approval + Reel allow_meta_ai + verifikasi SUCCESS (post count naik, caption cocok).
- `Kirim ulang` (retry operator) & `reconcile` sudah ada di kode (commit `7e51e8e`), belum teruji live.

## 4. Kode di branch ini (`fix/reel-picker-locale`, di atas `d23a086`)

- `backend/src/services/instagram/instagramLocale.ts` — parser tanggal tile multi-locale.
- `backend/src/services/instagram/AdbInstagramUiAdapter.ts` — toleransi 1 menit video (dua cek),
  log diagnosa menit staging.
- `backend/src/scripts/android-instagram-458-test.ts` — tes template campuran.

`main`/tag `phone-build-20261219` (`d23a086`) TIDAK diubah; perbaikan ini belum di-merge.

## 5. Infrastruktur & cara mengulang

- Repo: `C:/AI PROJECTS/Dashboard_Sentral/RockBase-review-6770c67` (worktree), remote PR #24 sudah merged.
- Instance uji: `C:/Users/rangg/AppData/Local/hermes/cache/scratch/rb-hp-test/run.cjs`
  - `RB_PUBLISH=1` → `ANDROID_PUBLISH_APPROVED=true` + worker in-process (Share nyata).
  - `PHONE_AUTO_BATCH=1` → planner tick tiap 5 mnt dalam 08:00–22:00 WIB (HATI-HATI: kalau antrean
    lama dipause, planner bisa bikin batch baru untuk akun yang sama bila `inFlight` tidak menghitung
    PAUSED → uji ulang harus pakai `PHONE_AUTO_BATCH=0` saat ada batch pause).
  - `ANDROID_REEL_PUBLISH_MODE=allow_meta_ai` wajib untuk katalog video.
  - `RB_WORKER=1` → worker in-process tanpa izin publikasi (re-check read-only).
- DB uji: `hp-test.db` (salinan `rb-dry-18/tiktok-ui/scratch-base.db`), keys `keys.json`,
  bearer internal `test-token.txt`. Rekaman job hari ini ada di `hp-test.db`
  (`auto-20261219-1`).
- Regression harness: `rb-dry-18/tiktok-ui/regression.py <test.ts>` (buat DB scratch + Redis palsu).
- HP: HP-1 `adbSerial 423e3dda` (IG English; slot u0/u999), HP-7D73 `e927292d7d73`
  (MIUI dual app u999, IG Indonesia). adb: `%LOCALAPPDATA%/Android/Sdk/platform-tools/adb.exe`.
- Endpoint operator: pause/resume internal `POST /internal/hermes/phone-batches/:key/{pause,resume}`
  (Bearer `test-token.txt`); monitor Admin JWT `POST /api/android/devices/campaigns/:key/retry/:jobId`;
  planner `GET/POST /internal/hermes/phone-auto[/plan]`; verifikasi HP = `POST /api/android/devices/:id/health`.

## 6. Rekomendasi sebelum uji berikutnya

1. Bersihkan draf di HP-1 (Instagram modal → "Start over"/back) dan HP-7D73 (@adamarmeroke),
   atau selesaikan manual.
2. Perbaiki 3.4 (auto-release HP saat bersih + skip-lanjut) dan 3.1 (dukungan IG berbahasa Inggris/
   build hp-1) atau batasi HP-1 dari jalur Reel.
3. Uji ulang 1 akun per HP dulu (bukan 42) sebelum batch penuh; baru nyalakan `PHONE_AUTO_BATCH=1`.
4. Putuskan nasib `gold.marble3` (AMBIGUOUS) dan dua akun yang tertahan hari ini.
