# Instagram Reels lewat HP Android

Hermes menyiapkan video dan caption, lalu mengirim pekerjaan ke RockBase. Setelah diterima, antrean dan worker RockBase yang menjalankan jadwal. Chat dan LLM tidak perlu terus aktif. PC, Redis, worker dan sambungan HP tetap diperlukan.

## Cek sebelum digunakan

1. Pastikan API dan worker di PC tujuan memakai versi yang sama. Periksa `GET /internal/hermes/phones` dengan autentikasi internal. Jika `reelPublishMode` tidak ada, jangan anggap build tersebut bisa menerbitkan Reel. Jika `null`, publikasi Reel otomatis tidak aktif.
2. Pastikan HP fisik terdaftar, profil sudah dipetakan ke slot yang benar, status akun `HEALTHY` dan HP siap. Gunakan Instagram 458 bahasa Indonesia, mode terang, tampilan 1080 × 2400. Android harus tetap aktif dan tidak terkunci. [Screen Off](PHONE_SCREEN_OFF.md) hanya untuk panel yang sudah lolos uji.
3. Video boleh langsung dari kamera HP atau editor (MP4/MOV, 1–90 detik). RockBase merapikannya otomatis sebelum masuk antrean: diputar tegak, 1080 × 1920, HDR jadi SDR, maksimal 30 fps, H.264 + AAC, dan **semua metadata dihapus, termasuk lokasi GPS dari HP**. Video landscape atau 4:5 tetap utuh dengan bar hitam; tidak dipotong, tidak dipendekkan. `POST /internal/hermes/phone-media/prepare` menunjukkan apa yang diubah sebelum posting. `ffmpeg` dan `ffprobe` harus tersedia di PATH. Gunakan caption ASCII, boleh beberapa baris. Ikuti [kontrak API](AGENT_API.md) untuk file dan autentikasi.
4. Untuk gladi, **jangan** aktifkan publikasi atau mengirim `reelPublish`. Uji hanya satu pekerjaan terisolasi. Jangan mengaktifkan ulang antrean lama.

## Keputusan pemilik akun

Kedua tombol pada popup **Pembaruan terhadap audio asli Anda** langsung menerbitkan Reel. Pilih kebijakan sesuai izin pemilik akun sebelum menjadwalkan konten:

| Mode | Jika popup audio muncul |
| --- | --- |
| `direct_only` | Berhenti sebelum memilih apa pun. |
| `disable_meta_ai` | Pilih **Nonaktifkan dan bagikan**. Tolak penggunaan audio asli untuk membuat video di Meta AI. Suara Reel tetap ada. |
| `allow_meta_ai` | Pilih **Bagikan**. Izinkan penggunaan audio asli untuk membuat video di Meta AI. |

Akun publik yang belum pernah memposting Reel bisa menampilkan **Tentang Reels** setelah **Selanjutnya**. Lembar itu tidak punya pilihan menolak Meta AI, dan **Bagikan** di sana langsung menerbitkan Reel dengan izin audio asli bawaan. Hanya `allow_meta_ai` yang menekannya, lalu menjawab popup audio berikutnya dengan **Bagikan** bila muncul. Mode lain menekan **Batal**, menyimpan Reel sebagai draf dan berhenti dengan `REEL_MANUAL_REVIEW`. Penyelesaian manual dicek otomatis (lihat bagian berikut).

Pilihan di popup berlaku juga untuk Reel berikutnya pada akun tersebut. Jika popup tidak muncul, ketiga mode mengizinkan tombol **Bagikan** yang dikenali pada halaman Reel. RockBase tidak membuka pengaturan untuk mengubah atau membuktikan preferensi sebelumnya. Jika preferensi tertentu wajib berlaku, periksa sendiri di Instagram terlebih dahulu.

## Mengaktifkan setelah disetujui

- Tinjau antrean foto lebih dulu: `ANDROID_PUBLISH_APPROVED=true` juga mengizinkan publikasi foto. Tetapkan nilai itu dan `ANDROID_REEL_PUBLISH_MODE` sesuai satu mode di atas pada **API dan worker**. Muat ulang kedua proses secara aman saat tidak ada pekerjaan aktif. Tidak ada migrasi baru untuk fitur ini.
- Baca ulang `/internal/hermes/phones`. Hanya setelah ada persetujuan untuk akun, media, caption dan pilihan audio, kirim `reelPublish` sesuai mode itu di `POST /internal/hermes/phone-posts` atau di setiap item MP4 yang disetujui pada `posts[]` di `/internal/hermes/phone-posts/batch`. Jangan isi pada foto atau di level batch. Pekerjaan lama tidak otomatis mendapat izin.
- HTTP 202 berarti diterima, bukan terbit. Periksa `job.reelPublish` atau `plan[].reelPublish` dan status masing-masing. Jika respons hilang, periksa pekerjaan asli. Jangan mengganti kunci untuk melewati konflik. Campaign Monitor menampilkan pekerjaan otomatis, manual dan izin yang berubah.
- Nonaktifkan publikasi Reel dengan menghapus mode dari konfigurasi kedua proses dan memuat ulang saat aman. Jeda pekerjaan tertunda terlebih dahulu. Jeda tidak membatalkan pengiriman yang sudah dimulai atau mengubah pilihan audio di Instagram.

## Memastikan hasil

Satu percobaan Bagikan per akun per hari WIB, termasuk foto. RockBase memeriksa profil, jumlah posting bertambah satu, Reel teratas, pemilik di detail dan caption lengkap setelah normalisasi. Caption yang terpotong, posting disematkan atau unggahan yang lambat dapat menghalangi konfirmasi. `AMBIGUOUS` berarti kemungkinan sudah terbit dan tidak pernah dikirim ulang. Jika Bagikan selesai tetapi hasil belum terbaca, RockBase mengecek ulang profil secara read-only sekitar 10 menit, 30 menit dan 2 jam kemudian (08.00–22.00 WIB). Hasil yang cocok menjadi `COMPLETED` / `RECONCILED`. Setelah tiga kali tidak cocok, atau jika Bagikan terputus, periksa Instagram manual. Tawaran Status WhatsApp hanya boleh ditolak.

`REEL_AUDIO_REVIEW` dan `REEL_MANUAL_REVIEW` berarti proses berhenti sebelum publikasi:

- **HP sudah bersih** (`draftDiscarded: true`): Reel yang belum dibagikan dibuang lewat dialog **Simpan draf?** (pilihan **Mulai dari awal**, dua bentuk dialog dikenali) dan Instagram kembali ke profil akun. HP langsung lanjut ke akun berikutnya. Pekerjaan bisa diantrekan ulang.
- **Draf disimpan di HP** (Tentang Reels) atau layar tidak dikenali (HP ditahan): akun dianggap sudah memakai jatah hari itu, jadi RockBase tidak memposting Reel lain di sampingnya. Profil dicek read-only sekitar 20 menit, 2 jam dan 6 jam kemudian. Jika Reel itu sudah diselesaikan manual, pekerjaan menjadi `COMPLETED` / `MANUAL_CONFIRMED`. Operator atau Hermes juga bisa meminta cek segera lewat `POST /internal/hermes/phone-posts/:id/reconcile`.

Saat sesi dimulai, Instagram kadang terbuka di editor Reel sisa pekerjaan sebelumnya. RockBase menyimpannya sebagai draf (tidak pernah dibuang atau dibagikan), lalu kembali ke layar utama sebelum memulai pekerjaan baru.

Kolom caption Reel di IG 458 digambar dengan Compose dan tidak terlihat di pohon aksesibilitas. RockBase mencarinya dari struktur layar (di bawah pratinjau atau sampul, di atas baris opsi pertama, placeholder abu-abu) dan baru mengetik setelah keyboard Android melayani `caption_input_text_view`. Kolom yang sudah berisi teks tidak pernah diketik ulang.

Sebelum memperluas penggunaan, uji satu Reel yang disetujui dan cocokkan akun, video, caption, suara, jumlah posting serta pelepasan HP. Uji otomatis menggunakan data layar dan perangkat simulasi, bukan bukti publikasi langsung. Jalankan `test:phone-video-prep`, `test:android-instagram-458`, `test:android-reel-live`, `test:android-instagram`, `test:android-reconcile` dan `test:android-phone-batch` lewat npm di backend hanya dengan database uji terpisah.