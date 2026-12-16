# All-in-One Personal Assistant

Asisten pribadi multimodal 24/7 berbasis **WhatsApp Bot (`@whiskeysockets/baileys` v7)** + **Dual AI Orchestrator (`gemini-3.8-flash` & Groq `qwen/qwen3.8-27b` + Groq Whisper `whisper-large-v3-turbo`)** + **SQLite WAL (`better-sqlite3`)** + **PWA Web Dashboard bertema macOS Sonoma (Light & Dark Mode)** + **Dering Keras HP (`ntfy` Urgent Priority 5)**.

> **Live Web Dashboard (Mode Tamu):** [https://bot.fnanda.my.id](https://bot.fnanda.my.id)  
> Pengunjung dapat langsung melihat antarmuka Web Dashboard (**Light & Dark Mode**, **6 tab modul**, layout macOS Sonoma) tanpa masuk. Seluruh endpoint database (`/api/*`) dan berkas upload (`/uploads/*`) terkunci penuh di sisi server (`HTTP 401` Zero-Leak) kecuali masuk ke akun pribadi atau mendaftar dengan kode undangan.

Kode Regis: `INV-E451-871A`

---

## Tampilan Web Dashboard

Antarmuka Web Dashboard mengusung tema **macOS Sonoma** dengan **Zero-Emoji Policy** (100% ikon vektor Lucide), dukungan **Mode Terang & Mode Gelap**, serta sinkronisasi real-time (SSE) langsung dari WhatsApp.

### Overview — Mode Terang (Light Mode)
![Overview Dashboard Light Mode](docs/screenshots/overview-light.png)

### Overview — Mode Gelap (Dark Mode)
![Overview Dashboard Dark Mode](docs/screenshots/overview-dark.png)

### Jadwal Presensi & Link Kelas (Google Meet / Zoom / Classroom)
![Jadwal Presensi & Link Kelas](docs/screenshots/jadwal-light.png)

### Keuangan, Budget Bulanan & Riwayat Transaksi
![Keuangan & Budget Bulanan](docs/screenshots/keuangan-light.png)

---

## Arsitektur & Highlight Utama

- **Multi-User BYOK (*Bring Your Own Key*) & Multi-Session / Shared Bot WhatsApp:**
  - Mendukung banyak akun terisolasi di satu server dengan **Kode Undangan (Invite-Only)** dan batas kuota akun (`MAX_USERS`, default `10`) yang dikelola dari **Panel Admin**.
  - **Isolasi Fisik Penuh per Akun:** Setiap akun memiliki database SQLite terpisah (`data/users/user_<id>/assistant.db`), folder upload tersendiri (kuota 50 MB), pilihan sesi Baileys WA sendiri maupun **Shared Bot WA Utama** (dengan persetujuan Admin `/acc`), serta stream SSE real-time yang terisolasi.
  - **Strict BYOK + Enkripsi AES-256-GCM:** Setiap akun menyimpan API Key AI miliknya sendiri (Groq, Gemini, Cloudflare Workers AI, Hugging Face) dalam bentuk terenkripsi **AES-256-GCM** di `data/master.db` dan tidak pernah mengambil kuota token `.env` milik Admin.
  - **Akun Admin (#1)** dapat masuk cepat via `WEB_PIN`, mewarisi fallback `.env`, serta memiliki Panel Admin untuk mengelola kode undangan, persetujuan Shared Bot WA, dan akun pengguna.
- **Triple-Layer Processing:**
  1. **0ms Slash Commands & Local Fast-Path** — perintah deterministik diproses instan tanpa latensi jaringan.
  2. **Groq Primary + Whisper STT** — respon super cepat (`< 1 detik`) dan transkripsi Voice Note akurat (`whisper-large-v3-turbo`).
  3. **Google Gemini (`gemini-3.8-flash`)** — multimodal native (PDF, gambar/struk/KRS, teks) dengan hedged fallback chain otomatis & pencatatan telemetri ke SQLite.
- **Keamanan Berlapis (Zero-Leak + Brute-Force & Stored-XSS Protection):**
  - Strict whitelist utama hanya untuk nomor pemilik terdaftar (`fromMe === false`); pesan grup, broadcast, newsletter, dan nomor asing langsung diabaikan (*Silent Drop*).
  - **Mode Tamu VIP Terbatas (Opsional via `/vip <nomor> on`):** Nomor terpilih bisa chat AI, generate gambar AI, serta memasang alarm/pengingat dengan sandbox terisolasi yang **100% mengunci** seluruh data pribadi pemilik (Keuangan, Vault, Jadwal Kuliah, Tugas, Catatan, Backup).
  - **Rate Limiting Brute-Force** untuk login, pendaftaran, dan verifikasi PIN + **Stored-XSS Sandbox** pada `/uploads/*` + **Security Audit Logs** (IP, perkiraan lokasi, perangkat, dan notifikasi WA saat percobaan PIN salah).
- **Web Dashboard PWA (macOS Sonoma Light & Dark Mode + Mode Tamu):**
  - **Mode Tamu (Pratinjau Tampilan / Zero-Leak):** Pengunjung tanpa login melihat pratinjau antarmuka dalam kondisi *empty state* tanpa akses ke database maupun file upload (`HTTP 401`).
  - **Zero-Emoji Policy** di seluruh antarmuka web — 100% menggunakan ikon vektor **Lucide Icons** (`stroke-width: 1.75px`).
  - **Sinkronisasi Real-Time (SSE)** antara WhatsApp, Scheduler, dan Web Dashboard + **OS Web Push Notification** via Service Worker.

---

## Fitur Utama

### 1. Jadwal Kuliah, Presensi Berulang (`ok`), Link Kelas & Alarm Biasa
- **Pemisahan Otomatis Presensi vs Alarm Biasa:** AI (`is_presensi`) dan fast-path otomatis membedakan:
  - **Mode Presensi** (kuliah, matkul, praktikum, kelas, KRS): mengirim pengingat berulang setiap **20 menit** (interval dapat diatur `1–180` menit) sampai kamu membalas **`ok`** (atau `/ok` / klik tombol di Dashboard).
  - **Alarm Biasa** (kegiatan pribadi, rapat, eksperimen, bangun pagi): berbunyi **1 kali** saja pada waktunya (tetap mendukung Snooze `"tunda 10 menit"` / `/s 10`).
- **Link Kelas / Meeting Otomatis (Zoom, Google Meet, MS Teams, Classroom):**
  - Simpan URL meeting langsung pada jadwal via Web Dashboard, slash command (`/j senin 08:00 MPTI | https://meet.google.com/...` atau `/uj MPTI | https://...`), maupun bahasa natural dengan pencocokan **akronim mata kuliah** (*"tiap matkul MPTI kirim link https://meet.google.com/... ke aku"*).
  - Link otomatis ikut terkirim saat **pengingat jadwal berbunyi**, **pengingat presensi berulang**, dan **Morning Briefing**, serta muncul sebagai tombol cepat di Dashboard.
- Mendukung input teks santai, voice note, maupun **screenshot KRS** (multi-jadwal sekaligus), serta **Edit & Hapus Jadwal/Alarm** langsung via chat (`/uj`, `/hj`, `/ha`, atau bahasa natural).
- **Calendar Sync (`.ics` Feed):** Endpoint RFC 5545 (`/api/calendar.ics?token=...`, timezone `Asia/Jakarta`) untuk sinkronisasi otomatis jadwal aktif & deadline tugas ke **Apple Calendar (iOS)** dan **Google Calendar**.

### 2. Alarm & Kirim Gambar ke Nomor Lain + AI Image Generator
- Suruh bot mengirim pengingat atau gambar ke nomor WA lain melalui bahasa natural, slash command (`/kirim`, `/gambar`), maupun Web Dashboard (**Tab Jadwal Presensi → Alarm ke Nomor Lain**).
- **4 Mode Jadwal:** *Setiap Hari (Harian)*, *Rutin Mingguan*, *Sekali Jalan (Tanggal & Jam)*, atau *Kirim Langsung Sekarang*.
- **Kirim Foto & AI Image Generator (Multi-Provider FLUX):**
  - Kirim foto WA ke bot dengan caption *"kirim foto ini ke 0812xxxx dengan pesan '...'"* (langsung terkirim atau dijadwalkan rutin).
  - Buat gambar AI langsung dari teks (`/gambar <deskripsi>`, atau modal **Generate Gambar AI** di Dashboard) dengan rantai provider otomatis: **Cloudflare Workers AI (`FLUX.1-schnell`, gratis ~150 gambar/hari tanpa watermark)** → **Hugging Face Router (`FLUX.1-schnell`)** → **Gemini Image** → **Pollinations (`model=flux`)**.
- **Pengulangan Fleksibel & Aman:** Interval bisa diatur (`2–180` menit), batas maksimal pengulangan (`1–60` kali), tombol **Kirim Sekarang** & **Stop Manual**, serta laporan otomatis ke WA pemilik begitu penerima membalas `"ok"`.

### 3. Mode Dering Keras HP (`ntfy` Urgent Priority 5 & `[ALARM-RING]`)
- Agar HP Android berdering keras terus-menerus seperti ditelepon (tembus mode silent/DND) tanpa berisiko banned WA:
  - Terintegrasi langsung dengan aplikasi open-source **`ntfy`** (`https://ntfy.sh`, topik rahasia otomatis dibuat per akun, dikirim dengan `Priority: 5 / Urgent`).
  - Menyematkan tag `[ALARM-RING]` di baris pertama pesan WA jika dipasangkan dengan aplikasi otomatisasi Android.
- **Kontrol Per-Alarm lewat Bahasa Natural:** Cukup selipkan kata **`ring`**, **`dering keras`**, **`telpon`**, **`call`**, atau **`bangunin`** (contoh: *"Ingatkan aku jam 2 siang pakai ring"*).
- Pengaturan global & tombol **Salin Topik `ntfy`** / **Test Dering (5 Detik)** tersedia di Dashboard maupun perintah `/ntfy` dan `/ring [detik]`.

### 4. Tugas & Deadline Tracker (Anti-SKS)
- Ekstrak tugas dari teks, copy-paste pengumuman grup, screenshot, voice note, atau PDF.
- Pengingat ganda otomatis yang bisa diatur waktunya (default **H-24 Jam** & **H-3 Jam** sebelum deadline) + tandai selesai langsung via chat (*"tugas Kriptografi udah kelar"* atau `/td`).

### 5. Catatan Kuliah & Ide (Voice-to-Notes)
- Kirim **Voice Note**, foto papan tulis/slide, atau teks panjang (*"Rangkumin jadi catatan kuliah Kriptografi"*) → otomatis ditranskrip via **Groq Whisper** lalu dirangkum menjadi poin-poin terstruktur ke tabel `catatan_kuliah`.
- Pencarian catatan via WA (*"Cari catatan kuliah Kriptografi tentang enkripsi"*, `/n cari ...`) dan tampilan **Bento Grid** dengan filter kategori & modal baca rapi di tab **Catatan Kuliah**.

### 6. Quick Vault (Link, Catatan, & Dokumen)
- Simpan, cari, dan ubah nama link presensi/Zoom/Drive, teks catatan, maupun file dokumen (`PDF`, `DOCX`, `XLSX`, `ZIP`, gambar, audio) lewat WhatsApp maupun Web Dashboard.
- AI otomatis membuatkan judul rapi jika caption hanya *"simpan ini"*, dan mendukung pratinjau langsung di modal web.

### 7. Keuangan Lengkap (Shorthand `+/-`, Budget, Edit/Undo & Export CSV)
- **Catat Cepat 0ms:** Pakai shorthand **`+50k uang saku`** (pemasukan) / **`-20k kopi`** (pengeluaran), format ribuan Indonesia (`50.000`), foto struk belanja, maupun `/k` & `/pm`.
- **Koreksi & Hapus via WA:** Salah catat? Cukup balas *"harusnya pemasukan"*, `/ut`, atau `/ht` untuk mengubah/membatalkan transaksi langsung dari WhatsApp.
- Rekap saldo bersih harian/mingguan/bulanan (`/rk`), ring chart SVG native (tanpa Chart.js), batas **Budget Bulanan & Per-Kategori** dengan peringatan otomatis di **80% & 100%**, serta **Export CSV**.

### 8. Produktivitas Harian, Telemetri AI, & Utilitas
- **System & AI Telemetry Widget (Overview):** Pantau kuota & latensi harian **Gemini vs Groq**, status fallback terakhir, uptime server, penggunaan RAM, ukuran database, serta tombol **Test AI Engine**.
- **Habit Tracker:** Checklist harian dengan visualisasi 56-day streak grid & pengingat malam pukul `21:00 WIB` (`/h`).
- **Focus / Pomodoro Timer:** Timer fokus tersinkronisasi antara WA (`/fokus 25 belajar PCD`) & Dashboard.
- **Pengingat Cepat (`/r`):** Pengingat berbasis durasi (*"ingetin 30 menit lagi matiin kompor pakai ring"* atau `/r 30m angkat jemuran ring`).
- **Global Spotlight Search (`Ctrl + K` / `Cmd + K`):** Pencarian instan lintas modul.
- **Morning Briefing Otomatis** (default `06:00 WIB`) & **Auto-Backup Database Mingguan** langsung ke WhatsApp (default Minggu `23:00 WIB`).

---

## Daftar Perintah Cepat WhatsApp (0ms Slash Commands)

| Modul | Perintah | Fungsi |
| :--- | :--- | :--- |
| **Bantuan** | `/help` atau `/menu` | Menampilkan daftar perintah cepat |
| **Jadwal & Presensi** | `/j` | Lihat jadwal aktif hari ini (beserta `#id` dan link kelas) |
| | `/j <hari/YYYY-MM-DD> <HH:MM> <nama> [\| <link>] [ring]` | Tambah jadwal rutin/sekali jalan (opsional link Zoom/Meet & `ring`) |
| | `/uj <#id/nama> \| <hari/tgl/jam/nama/link baru>` | Ubah jadwal, pasang link kelas, atau `hapus link` (`/ej`, `/ua`) |
| | `/hj [kata kunci / jam / #id / semua]` | Hapus jadwal/alarm pribadi (atau `/j hapus ...`) |
| | `/ha [kata kunci / jam / #id / semua]` | Hapus alarm lintas jenis (jadwal pribadi, pengingat cepat, nomor lain) |
| | `/ok` _(atau balas `ok`)_ | Hentikan pengingat presensi berulang (tiap 20m) |
| | `/s <menit>` | Snooze pengingat terakhir |
| **Dering Keras (`ntfy`)** | `/ntfy` | Lihat topik rahasia & panduan pasang `ntfy` di Android |
| | `/ring [detik]` | Tes dering keras HP (`ntfy` Urgent + `[ALARM-RING]`) |
| **Alarm Nomor Lain & Gambar AI** | `/vip` / `/vip <nomor> <on\|off>` | Atur izin akses Mode Tamu VIP Terbatas |
| | `/kirim` | Lihat jadwal & antrean alarm nomor lain yang aktif |
| | `/kirim <nomor> <sekarang\|harian\|hari\|YYYY-MM-DD> [HH:MM] \| <pesan> [\| interval_m] [\| max]` | Kirim / jadwalkan alarm atau foto ke nomor lain sampai balas `ok` |
| | `/uk <#id/nomor> \| <harian/hari/jam> [\| <pesan baru>]` | Ubah jadwal/pesan alarm ke nomor lain (atau `/kirim ubah ...`) |
| | `/hk [nomor / pesan / #id / semua]` | Hapus jadwal alarm ke nomor lain & hentikan pengulangannya |
| | `/stopkirim [nomor]` | Hentikan alarm berulang ke nomor lain secara manual |
| | `/gambar <deskripsi>` / `/gambar ke <nomor> \| <deskripsi> [\| pesan]` | Generate gambar AI (FLUX) untuk diri sendiri atau kirim ke nomor lain |
| **Tugas** | `/t` | Lihat semua tugas aktif |
| | `/t <YYYY-MM-DD> [HH:MM] <matkul> \| <judul>` | Tambah tugas baru |
| | `/td <kata kunci>` | Tandai tugas selesai |
| **Catatan Kuliah** | `/n` / `/n cari <topik>` | Lihat daftar atau cari catatan kuliah & ide |
| | `/n <Kategori> \| <Judul> \| <Ringkasan>` | Tambah catatan manual |
| **Quick Vault** | `/v` / `/v <kata kunci>` / `/v <kata kunci> \| <isi>` | Lihat, ambil, atau simpan link/teks/file |
| | `/rv [nama lama \|] <nama baru>` | Ubah nama item di Quick Vault |
| **Keuangan** | `+50k [ket]` / `-20k [ket]` | Catat cepat pemasukan (`+`) atau pengeluaran (`-`) |
| | `/k [item] <nominal>, ...` / `/pm [sumber] <nominal>, ...` | Catat pengeluaran atau pemasukan |
| | `/ut [pemasukan\|pengeluaran\|nominal]` / `/ht [terakhir\|#id]` | Koreksi/ubah atau hapus transaksi keuangan |
| | `/rk [hari\|minggu\|bulan]` | Rekap keuangan & saldo bersih |
| **Produktivitas** | `/r <30m\|2j> <pesan> [ring]` / `/ur` / `/hr` | Pasang, lihat, ubah, atau hapus pengingat cepat berbasis durasi |
| | `/h` / `/h + <nama>` / `/h <kata kunci>` | Habit tracker & check-in harian |
| | `/fokus [menit] [topik]` / `/fokus stop` | Mulai atau hentikan sesi Pomodoro |
| **Utilitas** | `/log`, `/briefing`, `/backup` | Log keamanan web, kirim Morning Briefing, kirim backup DB |
| **Admin Shared WA** | `/acc [username]` / `/tolak <username>` | Setujui atau tolak izin akun teman memakai Bot WA Utama (DB tetap terpisah) |

---

## Struktur Proyek

```text
├── docs/
│   └── screenshots/           # Tangkapan layar Web Dashboard (Light & Dark Mode)
├── public/
│   ├── css/style.css          # Tema macOS Sonoma Light & Dark Mode (Zero-Emoji)
│   ├── js/app.js              # SPA Dashboard, SSE Live Sync, Web Push, CRUD UI
│   ├── index.html             # Layout Bento Grid, Segmented Control & Modals
│   ├── manifest.json          # Konfigurasi PWA
│   └── sw.js                  # Service Worker (caching + OS Web Push handler)
├── src/
│   ├── config/
│   │   ├── db.js              # Per-user SQLite WAL pool + dynamic Proxy & repositories
│   │   ├── masterDb.js        # Master DB (users, sessions, invite codes, encrypted BYOK keys)
│   │   └── userContext.js     # AsyncLocalStorage request & WhatsApp user-context isolator
│   ├── routes/api.js          # REST API (/api/*), Multi-User Auth/PIN, BYOK Profile, Admin Panel, SSE, .ics, upload
│   ├── services/
│   │   ├── audit.js           # Security & access audit logger + GeoIP lookup
│   │   ├── budget.js          # Pengecekan threshold budget bulanan (80% & 100%)
│   │   ├── calendar.js        # Generator feed iCalendar (.ics) RFC 5545 (WIB)
│   │   ├── commands.js        # 0ms WhatsApp slash command router
│   │   ├── crypto.js          # Password hashing (scrypt) & AES-256-GCM secret encryption
│   │   ├── events.js          # Per-user event bus untuk SSE real-time push
│   │   ├── gemini.js          # Dual AI orchestrator per-user BYOK (Gemini 3.8 Flash + Groq + Whisper + FLUX)
│   │   ├── notifier.js        # Engine notifikasi (WhatsApp + Web Push + ntfy Urgent + Target WA)
│   │   ├── rateLimit.js       # Brute-force rate limiter untuk auth/PIN/login/register
│   │   ├── scheduler.js       # Multi-user cron job (jadwal, presensi 20m, outbound alarm, tugas, briefing, backup)
│   │   └── whatsapp.js        # Multi-session Baileys v7 manager, whitelist, VIP sandbox & target OK handler
│   ├── utils/time.js          # Helper waktu WIB (Asia/Jakarta)
│   └── app.js                 # Entry point Express + Scheduler + Multi-Session WhatsApp
├── tests/
│   └── verify.test.js         # 25 end-to-end automated test suites (isolated temp DB)
├── ecosystem.config.cjs       # Konfigurasi PM2 24/7
├── .env.example               # Template environment variables
└── package.json
```

---

## Konfigurasi (`.env`)

Salin `.env.example` menjadi `.env`, lalu sesuaikan nilainya:

```env
PORT=3000
GEMINI_API_KEY=your_gemini_api_key_here
GROQ_API_KEY=your_groq_api_key_here
GEMINI_MODEL=gemini-3.8-flash
NOMOR_UTAMA=6281234567890
VAPID_PUBLIC_KEY=
VAPID_PRIVATE_KEY=
VAPID_SUBJECT=mailto:admin@localhost
WEB_PIN=
MAX_USERS=10
REQUIRE_INVITE_CODE=true
APP_ENCRYPTION_KEY=
CALENDAR_TOKEN=
NTFY_TOPIC=

# Opsional: AI Image Generator tanpa watermark (Cloudflare Workers AI FLUX gratis ~150 gambar/hari)
CLOUDFLARE_ACCOUNT_ID=
CLOUDFLARE_API_TOKEN=
HF_TOKEN=
POLLINATIONS_API_KEY=
# IMAGE_PROVIDER=auto
```

- `NOMOR_UTAMA`: Nomor WA pemilik dalam format internasional tanpa `+` atau spasi (contoh: `6281234567890`).
- `GROQ_API_KEY`: Sangat disarankan agar respon teks `< 1 detik` dan Voice Note ditranskrip cepat via Whisper.
- `CLOUDFLARE_ACCOUNT_ID` & `CLOUDFLARE_API_TOKEN`: Opsional (gratis ~10.000 Neurons/hari ≈ ~150 gambar **FLUX.1-schnell** tajam tanpa watermark).
- `HF_TOKEN`: Opsional fallback tambahan untuk Hugging Face Inference Router (`FLUX.1-schnell`).
- `WEB_PIN`: Opsional. Jika diisi, Web Dashboard menampilkan Mode Tamu (pratinjau tanpa data) bagi pengunjung dan pemilik utama bisa membuka cepat lewat tab **PIN Pemilik**.
- `MAX_USERS` & `REQUIRE_INVITE_CODE`: Mengatur kuota maksimal akun terdaftar (default `10`) serta mewajibkan kode undangan dari Panel Admin saat pendaftaran akun baru (default `true`).
- `APP_ENCRYPTION_KEY`: Opsional kunci 32-byte (64 karakter hex) untuk enkripsi AES-256-GCM API key pengguna; jika kosong, otomatis dibuat ke `data/.master_key` (`chmod 600`).
- `CALENDAR_TOKEN` & `NTFY_TOPIC`: Opsional. Jika dikosongkan, sistem otomatis menghasilkan token & topik acak yang aman dan menyimpannya permanen di SQLite.
- Generate pasangan VAPID keys baru dengan: `npm run generate-vapid`.

---

## Cara Menjalankan

### 1. Lokal / Pengembangan
```bash
npm install
npm start
```
Buka `http://localhost:3000`, pindai QR Code WhatsApp melalui menu **Perangkat Tertaut → Tautkan Perangkat** pada nomor khusus bot, lalu klik **Aktifkan Notifikasi**.

### 2. Produksi 24/7 (Linux VPS / Azure VM + PM2 + Caddy HTTPS)
```bash
npm install --omit=dev
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup
```
> Disarankan menggunakan **Caddy** sebagai reverse proxy HTTPS otomatis agar **PWA** dan **Web Push Notification** aktif penuh (pastikan `encode zstd gzip` mengecualikan endpoint SSE `/api/events`).

### 3. Setup Dering Keras HP (`ntfy` — 30 Detik di Android)
1. Kirim `/ntfy` ke bot WhatsApp (atau buka Dashboard → **Atur Waktu Notif**) untuk menyalin **Topik Rahasia `ntfy`**.
2. Install aplikasi **ntfy** (gratis & open-source) di Play Store → tap **`+`** → tempel topik rahasia → **Subscribe**.
3. Di menu **Settings** aplikasi `ntfy`, aktifkan **Keep alerting for highest priority** & **Instant delivery**, serta matikan pembatasan baterai (*No restrictions* + *Autostart*).
4. Uji dengan mengirim `/ring 5` di WhatsApp lalu kunci layar HP.

---

## Pengujian Otomatis

Seluruh **25 suite pengujian** berjalan pada database SQLite sementara yang terisolasi (tidak menyentuh `assistant.db` produksi):

```bash
npm test
```

Mencakup pengujian Strict Whitelist & Silent Drop, Jadwal/Presensi berulang 20m & pemisahan Alarm Biasa, Link Kelas/Meeting & pencocokan akronim mata kuliah, Edit/Hapus Jadwal & Alarm via WA, Tugas Anti-SKS, Morning Briefing/Vault/Keuangan (shorthand `+/-`, koreksi `/ut`, undo `/ht`, Budget & CSV)/Backup, SSE & `WEB_PIN`, Slash Commands, Power Features (Habits/Focus/Spotlight), Study Notes/AI Telemetry/Calendar `.ics`, Zero-Emoji Frontend Policy, Dering Keras (`ntfy` Priority 5 + `[ALARM-RING]`), Alarm & Kirim Gambar ke Nomor Lain (*repeat-until-ok* & Zero-Leak), rantai AI Image Generator multi-provider (Cloudflare FLUX → Hugging Face → Pollinations), **Mode Tamu VIP Terbatas**, **Multi-User BYOK & Shared Bot WA Mode**, **Hardening Keamanan** (Brute-Force Rate Limiting & Stored-XSS `/uploads`), serta **Pembatasan Fitur Khusus Pemilik/Admin**.
