# JustGO

Bot Telegram jasa titip belanja multi-area (area uji pertama: sekitar kampus): **dua mode bayar** (Customer Deposit & CASH + Deposit Runner), **dispatch round-robin** dengan geofence 1,5 km, **live location runner** yang diteruskan bot ke customer, dan **chat anonim** lewat bot. Implementasi dari *Masterplan Gabungan v9*.

## Arsitektur: modular monolith (bukan microservice)

```
                 ┌──────────── Docker (satu VPS) ────────────────────────┐
Telegram ──HTTPS─┤ Caddy (TLS) ──► api ──┐                                │
  Bot API ◄──────┤                      ├──► MySQL 8.4 (jaringan internal)│
                 │                worker ┘                                │
                 └────────────────────────────────────────────────────────┘
   api    = webhook Telegram + alur bot + dashboard admin   (bisa >1 instance nanti)
   worker = timeout penawaran 60 dtk, retry/auto-cancel, pengingat live location,
            pembersihan data, rekonsiliasi saldo            (jalankan tepat 1 instance)
```

**Kenapa bukan microservice sekarang:** tim kecil, satu domain, trafik pilot ratusan order/hari. Operasi uang (saldo, order, dispatch) butuh **transaksi database tunggal** — memecahnya ke service terpisah justru menambah risiko (transaksi terdistribusi, saldo tidak konsisten) dan biaya operasional. Batas modul sudah dijaga supaya bisa dipecah kelak:

| Modul | Lokasi | Catatan |
|---|---|---|
| Core bisnis (order, wallet/ledger, dispatch, tracking, relay, top-up) | `src/core/` | Tidak tahu platform chat |
| Adapter Telegram | `src/channels/telegram/` | WhatsApp cukup tambah adapter baru yang mengimplementasikan `Notifier` |
| Dashboard admin | `src/admin/` | Server-rendered, tanpa JavaScript |
| Worker | `src/worker.ts` | Semua job idempotent |

### Penyesuaian dari masterplan

| Masterplan | Implementasi | Alasan |
|---|---|---|
| Redis (queue, lock, last location) | **Ditunda** — lock pakai *conditional UPDATE* MySQL, timer di worker | Satu komponen lebih sedikit untuk pilot; tetap aman dari race condition (ada test-nya). Tambahkan Redis saat api perlu >1 instance. |
| Next.js admin | Admin server-rendered di Fastify | Tanpa JS = permukaan XSS kecil (CSP `script-src 'none'`), satu deploy. |
| MinIO untuk struk | File tetap di Telegram, admin melihat lewat proxy terautentikasi | Tanpa storage tambahan; validasi magic bytes. |
| Nginx + Let's Encrypt | Caddy | TLS otomatis & perpanjang sendiri. |
| MySQL (umum) | MySQL **8.4 LTS** | 8.0 sudah EOL April 2026. |

Tambahan di luar masterplan: **kode unik top-up** (nominal + 1–299) agar admin mudah mencocokkan mutasi QRIS statis; **wallet pendapatan runner** terpisah dari deposit jaminan (order deposit = runner menalangi belanja, lalu dibayar platform) + fitur pindah ke deposit & penarikan.

## Menjalankan (development, Docker)

Syarat: Docker Desktop.

```bash
cp .env.example .env        # lalu isi secret (atau pakai .env dev yang sudah dibuat)
docker compose up -d --build
docker compose run --rm api node dist/cli/create-admin.js admin   # catat password & TOTP key
```

- Dashboard admin: http://localhost:3000/admin (login: username + password + kode authenticator). Bila port 3000 sudah dipakai aplikasi lain, isi `API_HOST_PORT=3010` (dan `PUBLIC_BASE_URL=http://localhost:3010`) di `.env`.
- MySQL dev: `127.0.0.1:3307` (hanya localhost)

### Menghubungkan bot Telegram

1. Chat **@BotFather** → `/newbot` → salin token.
2. Isi `TELEGRAM_BOT_TOKEN=` di `.env` (`TELEGRAM_MODE=polling` untuk dev).
3. `docker compose up -d api` → buka bot, tekan **Start**.
4. **Akun Telegram admin**: kirim `/myid` ke bot, isi angkanya ke `ADMIN_TELEGRAM_CHAT_IDS`, restart `api worker`. Akun itu menerima notifikasi driver baru, top-up, penarikan (dengan biaya & jadwal cutoff), tiket, ulasan rendah, ringkasan harian (`ADMIN_DIGEST_HOUR`), pengingat 1 jam sebelum cutoff penarikan, dan bisa mengetik `/admin` kapan saja untuk melihat antrean. Persetujuan (top-up, verifikasi runner, penarikan) tetap di dashboard yang dilindungi 2FA — sengaja tidak lewat tombol Telegram, supaya akun Telegram yang dibajak tidak bisa mencairkan uang.

> Polling dan webhook tidak boleh aktif bersamaan, dan hanya satu proses boleh polling. Untuk hot-reload lokal (`npm run dev`), hentikan dulu `docker compose stop api worker`.

### Test

```bash
npm install
npm test        # ledger, double-spend, alur CASH & Deposit, hold dana, race ACCEPT, timeout, live gating, filter chat,
                # pendaftaran driver oleh admin + foto terenkripsi, ulasan, cutoff/biaya penarikan, simulasi percakapan bot
npm run typecheck
npm audit
```

Test memakai database `justgo_test` di MySQL Docker (dibuat otomatis).

### Laporan keuangan & data dummy

Menu **Keuangan** di dashboard admin (`/admin/finance`):

- **Laporan**: GMV, pendapatan JustGO (biaya platform), ongkos driver, rincian Deposit vs CASH, arus kas (top-up, penarikan), posisi saldo (dana titipan pengguna vs milik JustGO), per area, dan driver teratas. Bisa difilter per periode/area dan diunduh sebagai CSV.
- **Proyeksi 6 bulan** (`/admin/finance/projection`): kalkulator skenario pesimis/moderat/optimis. Asumsinya bisa diubah, dan perhitungannya memakai rumus ongkir dan biaya platform yang sama dengan aplikasi.

Data simulasi untuk demo/development (ditolak bila `NODE_ENV=production`). Order dummy berkode `DMY…` dan tanggalnya mundur ke N bulan terakhir:

```bash
npm run dummy:seed                # 6 bulan terakhir, skenario moderat
npm run dummy:seed -- 6 optimis   # jumlah bulan & skenario (pesimis | moderat | optimis)
npm run dummy:clean               # hapus semua data dummy
```

Selama data dummy ada, halaman Laporan menampilkan peringatan "Data simulasi aktif".

## Deploy production (VPS)

1. Pasang Docker, arahkan DNS domain ke VPS, buka port 80/443 saja (firewall).
2. Salin repo, buat `.env` dari `.env.example`: `NODE_ENV=production`, `TELEGRAM_MODE=webhook`, `PUBLIC_BASE_URL=https://domainmu`, `DOMAIN=domainmu`, semua secret acak panjang. `chmod 600 .env`.
3. `docker compose -f docker-compose.yml --profile prod up -d --build` (**tanpa** file override dev).
4. `docker compose -f docker-compose.yml run --rm api node dist/cli/create-admin.js <username>`.

Aplikasi menolak start di production bila konfigurasi tidak aman (webhook secret < 32 karakter, kunci enkripsi salah, cookie tidak `Secure`, URL bukan https).

### CI/CD (GitHub Actions)

- **CI** (`.github/workflows/ci.yml`, tiap push & PR): typecheck, seluruh test dengan MySQL 8.4 asli, `npm audit` (gagal bila ada celah high/critical), build image runtime & migrator.
- **CodeQL** (`codeql.yml`): analisis keamanan statis TypeScript + workflow, tiap push/PR & mingguan.
- **Dependabot** (`.github/dependabot.yml`): PR update mingguan untuk npm, GitHub Actions, base image Docker.
- **Deploy** (`deploy.yml`): otomatis setelah CI sukses di `main` (atau manual dari tab Actions). SSH ke server → `git checkout <commit>` → `docker compose -f docker-compose.yml --profile prod up -d --build` → cek `/healthz`.

Persiapan sekali: di server buat user deploy (anggota grup `docker`, bukan root), clone repo ke mis. `/opt/justgo` (akses repo pakai *deploy key* read-only), isi `.env` produksi. Di GitHub → Settings → Environments → `production` (aktifkan *Required reviewers*): secret `DEPLOY_SSH_KEY` (private key khusus deploy) & `DEPLOY_KNOWN_HOSTS` (hasil `ssh-keyscan -t ed25519 <host>`, cek fingerprint-nya), variable `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_PATH`, `PUBLIC_URL`. Aktifkan Branch protection di `main`: wajib lolos `test` & `docker`.

### Referral (dashboard → Referral)

- **Customer ajak customer**: link dari menu bot *🎁 Ajak Teman* (`t.me/<bot>?start=<KODE>`), hanya untuk akun baru. Setelah order pertama yang diajak selesai (belanja ≥ minimal, nomor HP terverifikasi lewat tombol kontak atau `/nomor`), kedua pihak dapat **saldo deposit** (tidak bisa ditarik).
- **Driver ajak driver**: admin mengisi kode driver pengajak saat mendaftarkan driver. Setelah driver baru menyelesaikan N order, pengajak dapat bonus ke saldo pendapatan.
- **Anti-curang**: satu nomor HP hanya menghasilkan bonus sekali, nomor sama dengan pengajak ditolak, pengajak customer harus pernah menyelesaikan order, batas bonus per 30 hari & seumur akun. Semua bonus tercatat di ledger (`REFERRAL_BONUS`), laporan Keuangan, dan audit.
- **Bonus vs uang riil**: setiap dompet menyimpan `bonusBalance` (bagian saldo dari bonus) dan setiap entri ledger menyimpan `bonusPart`. Saat bayar order, saldo bonus dipakai lebih dulu; refund mengembalikan porsi bonusnya, dan transfer pendapatan → deposit driver ikut membawa porsi bonus. Keuangan → kartu *Bonus referral vs uang riil* menampilkan bonus diberikan/terpakai/belum terpakai dan pendapatan bersih setelah bonus. `reconcile()` juga mengecek `bonusBalance` = Σ `bonusPart` dan 0 ≤ bonus ≤ saldo.

### Mode maintenance

`MAINTENANCE_MODE=true` di `.env` lalu `docker compose up -d api worker`. Selama aktif: bot membalas semua customer & driver dengan pesan maintenance (tidak ada pendaftaran, order, atau aksi driver), worker membekukan dispatch, timeout penawaran, auto-cancel & pengingat live location supaya order berjalan tidak batal. Yang tetap jalan: dashboard admin (dengan banner merah), chat admin di bot (`ADMIN_TELEGRAM_CHAT_IDS`), notifikasi admin, housekeeping. Kembalikan ke `false` dan restart untuk membuka lagi.

## Keamanan yang sudah diterapkan

- **Saldo**: ledger append-only, transaksi DB, conditional UPDATE (tidak bisa negatif/double spend), unique reference (idempotent), rekonsiliasi otomatis tiap jam + alert.
- **Dispatch**: atomic claim, satu runner = satu penawaran & satu order aktif, eligibility dihitung ulang saat ACCEPT, ACCEPT terlambat/ganda ditolak.
- **Hold dana (anti celah kerugian)**:
  - Order Deposit menahan saldo customer sebesar estimasi + cadangan selisih harga, jadi struk yang lolos tanpa persetujuan selalu tertutup dana.
  - Order CASH menahan platform fee dari deposit runner sejak ACCEPT; order CASH hanya ditawarkan ke runner yang deposit tersedianya ≥ platform fee. Order deposit tidak memakai deposit runner.
  - Order CASH wajib nomor HP customer terverifikasi dan hanya untuk belanja ≤ batas di dashboard → **Tarif** (di atasnya wajib bayar pakai saldo deposit).
  - Pendapatan runner baru masuk saat order selesai.
  - Halaman penarikan menandai runner yang punya tiket terbuka/sengketa sebelum admin membayar.
- **Pendaftaran driver hanya oleh admin** (dashboard → Runner → *Daftarkan driver baru*): nama lengkap, nomor Telegram, nomor HP, foto KTP, foto diri, area operasional, kendaraan, status persetujuan — semua wajib. Bot **tidak** punya pendaftaran driver; driver hanya menautkan akun Telegram dengan membagikan kontak bernomor sama (`/start` → *Saya Driver*). Verifikasi ditolak bila foto belum lengkap.
- **Data identitas driver**: foto KTP & foto diri divalidasi magic bytes (JPG/PNG/WebP, maks 5 MB), disimpan **terenkripsi AES-256-GCM** di database dengan AAD `runner:<id>:<jenis>` (blob tidak bisa dipindah ke runner lain), hash SHA-256 untuk mendeteksi KTP yang dipakai dua akun. Hanya admin yang bisa membuka, tanpa cache, setiap pembukaan dicatat di audit log. Upload multipart hanya di rute admin; sesi dicek sebelum file dibaca, lalu CSRF.
- **Webhook**: secret token dibandingkan constant-time, dedupe `update_id`, `allowed_updates` dibatasi, payload dibatasi 1 MB.
- **Admin**: password scrypt, MFA TOTP wajib (secret terenkripsi AES-256-GCM), cookie HttpOnly + SameSite=Strict + Secure, sesi di DB (bisa dicabut), CSRF token, rate limit login 5/menit, audit log (termasuk saat membuka log chat).
- **Privasi**: chat lewat bot (bukan forward), nomor HP/username/link disaring, lokasi hanya selama order aktif, titik lokasi dihapus setelah 30 hari.
- **Infra**: MySQL di jaringan Docker `internal` (tanpa internet, tidak terekspos), user DB aplikasi hanya SELECT/INSERT/UPDATE/DELETE (migrasi pakai user terpisah), container non-root + read-only + `cap_drop: ALL` + `no-new-privileges`, image runtime tanpa npm/CLI (273 MB), header keamanan (CSP ketat, HSTS, no-referrer).
- **Versi**: Node 24 LTS, MySQL 8.4 LTS, dependency di-pin versi persis, `npm audit` = 0 kerentanan (`effect` di-override ke versi yang sudah ditambal).

### Sebelum go-live (belum dikerjakan)

- [ ] Pin image Docker ke digest (`node:24-alpine@sha256:…`, `mysql:8.4@sha256:…`) dan pindai CVE (`docker scout cves` / Trivy) di CI.
- [ ] Backup MySQL terenkripsi ke luar server + uji restore.
- [ ] Maker-checker (2 admin) untuk top-up nominal besar & koreksi saldo.
- [ ] Syarat layanan & kebijakan privasi (UU PDP) untuk customer dan runner.
- [ ] Uji lapangan live location di HP Android & iOS (frekuensi update tergantung aplikasi Telegram).
- [ ] CI/CD (GitHub Actions: typecheck, test, audit, build image).

## Konfigurasi bisnis

Area layanan dikelola di dashboard → **Area** (bisa banyak area; `.env` hanya area awal). Penarikan driver diatur di dashboard → **Operasional** (nilai awal: cutoff 15.00 WIB, gratis ke BCA, bank lain/e-wallet Rp2.500, minimal Rp10.000). Ulasan wajib: `RATING_REQUIRED_DAYS=14`. Ongkir yang dilihat customer = ongkos driver + biaya platform (biaya platform tidak dirinci di Telegram), diatur di dashboard → **Tarif**: ongkos driver per tier jarak warung→titik antar (garis lurus × faktor jalan; warung tanpa lokasi memakai jarak default) + tambahan bila estimasi belanja melewati batas tertentu (diambil yang tertinggi), biaya platform tetap per order, dan batas belanja yang wajib bayar deposit. Tarif awal: ≤1,5 km Rp7.500 · 1,5–3 km Rp9.000 · >3 km Rp10.500, platform Rp1.500, belanja >Rp50rb +Rp1.000 (wajib deposit), >Rp100rb +Rp2.000. Order deposit menahan saldo sebesar estimasi total (belanja + ongkir); bila struk lebih mahal, kekurangannya dipotong dari sisa saldo atau customer diminta top-up. Driver wajib mengirim foto serah terima sebelum order selesai. Angka lain di `.env`: `MIN_BALANCE=25000` (saldo minimal customer untuk order deposit; driver cukup punya deposit ≥ biaya platform order itu untuk ditawari order CASH, order deposit tanpa syarat deposit), timeout penawaran `OFFER_TTL_SECONDS=60`, ambang selisih harga struk (`PRICE_DIFF_PCT=20`, `PRICE_DIFF_MIN=5000`), batas live location (pengingat 3 menit, alert 6 menit, Mulai Antar butuh ping ≤ 90 detik, selesai ≤ 150 m dari titik antar).
