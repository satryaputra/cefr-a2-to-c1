# Latihan Kosakata (A2 hingga C1)

Web app (PWA) latihan kosakata bahasa Inggris berbasis **Spaced Repetition System (`ts-fsrs`)** yang tenang, ringan, dan siap dipakai di desktop maupun ponsel. Dirancang untuk sesi review harian singkat (sekitar 10 hingga 15 menit per hari) dari tingkat A2 menuju C1.

## Fitur Utama

- **Dua Sesi Berurutan di Hari Ini**:
  1. **Listening**: Dengarkan audio kalimat (dukungan aksen US/UK melalui suara browser atau ElevenLabs dengan cache lokal). Di Mode Fondasi transkrip rumpang langsung terlihat, sedangkan di mode lain transkrip dibuka setelah menyimak. Setelah kata terbuka, tersedia arti, IPA, pemutar audio kata, dan terjemahan kalimat.
  2. **Tebak Kata**: Melanjutkan kata dari sesi Listening dalam kalimat konteks yang berbeda tanpa mengetik jawaban, lalu diikuti kartu terjadwal yang sudah jatuh tempo. Gunakan **Minta petunjuk** secara bertahap untuk melihat deskripsi bahasa Inggris maupun arti kalimat bahasa Indonesia, atau **Lihat jawaban** untuk membuka kata target.
- **Penilaian Mandiri Tanpa Ketikan**:
  - Nilai diri di setiap kartu menggunakan empat tombol: **Baru** (`1`), **Susah** (`2`), **Biasa** (`3`), dan **Mudah** (`4`).
  - Kartu yang sudah dinilai dapat diubah nilainya selama sesi masih berlangsung (selama bukan kartu lama dengan data riwayat tidak lengkap).
  - Navigasi antar kartu memakai **Sebelumnya** dan **Lanjut**, dengan gerbang **Selesai Listening** dan **Selesai Tebak Kata** di kartu terakhir agar progres sesi tersimpan utuh.
  - Sesi yang sudah selesai tetap dapat dibuka kembali dalam mode **Lihat ulang** (read-only), dan Anda bisa menambah 5 kata baru ekstra setelah latihan hari ini selesai. Tekan `Esc` kapan saja untuk kembali ke **Hari Ini**.
- **200 Kartu Bawaan (4 Deck Terkurasi)**:
  1. **Kosakata Fondasi (A2-B1)** - 50 kartu
  2. **Kosakata Menengah (B1-B2)** - 50 kartu
  3. **Idiom & Percakapan (B1-B2)** - 50 kartu
  4. **Kosakata Mahir C1 (B2-C1)** - 50 kartu
- **Setelan Terstruktur**:
  - **Preferensi**: *Belajar & Tampilan* (mode belajar, jatah kata baru harian 5/10/15, tema Terang/Gelap/Ikuti Sistem) dan *Aksen & Suara* (aksen US/UK, kecepatan bicara, pilihan suara browser atau ElevenLabs).
  - **Koleksi Kata**: *Deck Kosakata* untuk mengaktifkan deck dan *Tambah & Import* untuk membuat kartu kustom atau mengimpor CSV/TSV (termasuk kolom opsional `practiceSentence` dan `sentenceTranslationId`).
  - **Data**: *Backup & Reset* untuk Export/Import Backup JSON serta reset progres review, dan *Cloud Sync* untuk menyimpan data ke Cloudflare D1 (lihat di bawah).
- **Progres Belajar**:
  - Streak harian, kalender aktivitas 28 hari dengan rincian penilaian sesi Listening dan Tebak Kata per tanggal, status penguasaan kartu, dan progres per level CEFR (`A2` hingga `C1`).

## Cara Menjalankan

```bash
pnpm install
pnpm dev
```

### Mengaktifkan Suara ElevenLabs (Opsional)

1. Salin `.env.example` menjadi `.env.local` dan isi `ELEVENLABS_API_KEY` dari akun ElevenLabs Anda. Proxy lokal Vite (`/api/tts/elevenlabs`) menyambungkannya secara aman di `pnpm dev` maupun `pnpm preview`.
2. Atau buka **Atur suara** saat sesi berlangsung (atau menu **Setelan** bagian **Aksen & Suara**), pilih **ElevenLabs**, masukkan API key lokal jika tidak memakai proxy server, lalu pilih voice UK/US dan model (`Flash v2.5` atau `Multilingual v2`). Klip audio yang sudah diputar disimpan di cache browser lokal dan otomatis beralih ke suara browser bila offline.

## Perintah Pengembangan & Pengujian

```bash
pnpm run typecheck   # Cek TypeScript
pnpm test            # Jalankan unit test Vitest
pnpm run build       # Build produksi (dist/)
pnpm run preview     # Preview hasil build produksi
```

## Cloud Sync (Cloudflare D1 — Free Plan)

Seluruh data belajar — progres FSRS, sesi harian (`dailyStudy`), streak dan aktivitas harian, setelan, serta kartu/deck kustom — dapat disimpan ke **Cloudflare D1** agar tetap ada saat ganti perangkat. Tanpa akun/login dan tanpa biaya, dalam batas free plan D1: 5 juta baris dibaca/hari, 100 ribu baris ditulis/hari, 500 MB penyimpanan. Satu sesi belajar hanya menulis beberapa kali (debounce ±1,5 detik setelah perubahan), jadi jauh di bawah batas tersebut.

**Cara kerja**

- Di **Setelan → Data → Cloud Sync**, aktifkan sync (default **nonaktif/opt-in** — tanpa diaktifkan, data hanya tersimpan di `localStorage` seperti sebelumnya).
- Aplikasi membuat **kode sinkronisasi** (`syncId`, UUID) yang tersimpan di `localStorage` (`pagikata_sync_id_v1`). Salin kode itu ke perangkat lain, tempel di kolom yang sama, dan data akan tersinkron.
- Konflik diselesaikan dengan **last-write-wins** berdasarkan `updatedAt`: saat membuka aplikasi, data cloud yang lebih baru dari sinkronisasi terakhir akan menggantikan data lokal; sebaliknya data lokal akan diunggah.
- Saat offline atau server D1 belum dikonfigurasi, aplikasi tetap berjalan normal dari `localStorage` dan menampilkan pesan error ringan (tidak crash).
- **Privasi:** yang disinkronkan hanya `AppState`. API key ElevenLabs **tidak pernah** ikut tersinkron — key itu disimpan di key `localStorage` terpisah dan tidak ada di dalam `AppState`. Perlakukan kode sinkronisasi seperti kata sandi: siapa pun yang memegangnya bisa membaca data tersebut.

**Endpoint Worker** (`worker/index.ts`, `GET/PUT /api/sync/state`, `GET /api/sync/status`): `GET` mengembalikan `404 { code: "not_found" }` bila belum ada data; `PUT` memvalidasi `syncId` (8–64 karakter `[A-Za-z0-9_-]`), bentuk minimal `AppState` (`schemaVersion: 1`), dan menolak payload di atas 1 MB (`413`) serta origin lintas origin (`403`), lalu melakukan UPSERT ke tabel `sync_states`.

**Setup D1 (sudah dibuat untuk repo ini)**

Database `cefr-a2-to-c1-sync` (`0c6961e2-6c08-4366-a75d-810da4afdb4e`) sudah dibuat dan tabel `sync_states` sudah diterapkan via migrasi `migrations/0001_create_sync_state.sql`. Untuk setup dari nol di akun lain:

```bash
pnpm dlx wrangler d1 create cefr-a2-to-c1-sync
# salin database_id hasil perintah di atas ke wrangler.jsonc (d1_databases)
pnpm dlx wrangler d1 migrations apply DB --local    # tes lokal
pnpm dlx wrangler d1 migrations apply DB --remote   # terapkan ke D1 remote
```

**Pengujian lokal:** `pnpm dev` dan `pnpm preview` memakai proxy `server/syncProxy.ts` (store in-memory, berlaku selama server berjalan) untuk `/api/sync/*`, sehingga sync bisa dites tanpa deploy.

## Deploy ke Cloudflare Workers

Aplikasi ini dikonfigurasi untuk berjalan di **Cloudflare Workers with Static Assets** (`wrangler.jsonc`) dengan proxy API ElevenLabs di `worker/index.ts`.

```bash
# Simpan API key ElevenLabs sebagai secret di Cloudflare Workers (opsional)
pnpm dlx wrangler secret put ELEVENLABS_API_KEY

# Build aset statis lalu deploy ke Cloudflare Workers
pnpm run deploy
```
