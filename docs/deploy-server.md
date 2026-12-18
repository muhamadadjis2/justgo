# Deploy JustGO ke server SKI

JustGO berjalan di server yang sama dengan SKI, dengan pola deploy yang sama:
GitHub Actions membangun image, mengirimnya ke Docker Hub, lalu server hanya pull dan restart.
Container JustGO terpisah dari SKI: folder `/var/www/justgo`, network `justgo-*`, dan volume `justgo_mysql`.
HTTPS ditangani Nginx Proxy Manager milik SKI.

| Container | Limit RAM | Keterangan |
|---|---|---|
| `justgo-mysql` | 320M | MySQL 8.4, tidak terekspos, tanpa akses internet |
| `justgo-api` | 192M | Dashboard admin + webhook Telegram, di `172.17.0.1:3020` |
| `justgo-worker` | 160M | Dispatch, timeout, pengingat |
| `justgo-migrate` | 160M | Jalan sesaat saat deploy, lalu berhenti |

> RAM server SKI sudah ketat (lihat `docker-compose.prod.yml` di repo SKI). JustGO menambah sekitar 670 MB limit.
> Setelah deploy pertama, pantau dengan `docker stats` dan `free -m`. Bila swap terus terpakai, upgrade RAM server.

## Sekali saja

### 1. Bot Telegram produksi
Buat bot baru di @BotFather khusus produksi. Jangan pakai token bot development: bot lokal (mode polling)
akan menghapus webhook produksi bila token yang sama dipakai.

### 2. DNS
Buat A record untuk domain JustGO (mis. `justgo.skioneservice.id`) yang mengarah ke IP server SKI.

### 3. Server: buat `.env` produksi
SSH ke server sebagai root, lalu:

```bash
curl -fsSL https://raw.githubusercontent.com/muhamadadjis2/justgo/master/scripts/server-setup.sh -o /tmp/justgo-setup.sh
bash /tmp/justgo-setup.sh
```

Repo ini publik, jadi perintah di atas langsung jalan. Kalau nanti repo dijadikan privat, salin `scripts/server-setup.sh` ke server dengan `scp`.
Skrip menanyakan domain, token bot, chat ID admin, username Docker Hub, dan rekening top-up (bank, nomor, atas nama).
Password database, webhook secret, dan kunci enkripsi dibuat acak di server dan tidak pernah lewat GitHub.

### 4. Nginx Proxy Manager → Add Proxy Host

| Domain Names | Scheme | Forward Hostname / IP | Forward Port | SSL |
|---|---|---|---|---|
| domain JustGO | `http` | `172.17.0.1` | `3020` | Let's Encrypt, Force SSL, HTTP/2 |

Aktifkan *Block Common Exploits*. Sebelum deploy pertama, domain ini menampilkan 502; itu normal.

### 5. GitHub → repo justgo → Settings → Secrets and variables → Actions
Nama secret sama dengan repo SKI. Secret berlaku per repo, jadi isi ulang di repo ini.

| Jenis | Nama | Isi |
|---|---|---|
| secret | `DOCKERHUB_USERNAME` | sama dengan SKI |
| secret | `DOCKERHUB_TOKEN` | sama dengan SKI (Read & Write) |
| secret | `SERVER_HOST` | IP server SKI |
| secret | `SERVER_USER` | sama dengan SKI (mis. `root`) |
| secret | `SERVER_SSH_KEY` atau `SERVER_PASSWORD` | sama dengan SKI |
| secret | `SERVER_PORT` | opsional, default 22 |
| secret | `SERVER_FINGERPRINT` | disarankan: `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` di server, ambil bagian `SHA256:...` |
| variable | `PUBLIC_URL` | `https://<domain JustGO>` |

Repo image di Docker Hub (`justgo-api`, `justgo-migrator`) dibuat otomatis saat push pertama.
Kalau akun Docker Hub gratis hanya boleh 1 repo privat, set kedua repo itu ke privat atau upgrade akun.

## Setiap deploy
Push ke `master`. CI jalan, dan kalau lolos, workflow **Deploy** membangun image, mengirim compose, lalu restart container.
Deploy manual: tab **Actions → Deploy → Run workflow**.

## Setelah deploy pertama
```bash
docker exec -it justgo-api node dist/cli/create-admin.js admin
```
Simpan password dan TOTP yang tampil (hanya sekali), lalu buka `https://<domain JustGO>/admin/login`.
Kirim `/start` ke bot produksi untuk mencoba.

## Perintah berguna di server
```bash
cd /var/www/justgo
docker compose -f docker-compose.prod.yml ps
docker compose -f docker-compose.prod.yml logs -f --tail 100 api worker
docker stats --no-stream | grep justgo
# backup database
docker exec justgo-mysql sh -c 'mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" --single-transaction justgo' | gzip > backup-$(date +%F).sql.gz
```

Mode maintenance: ubah `MAINTENANCE_MODE=true` di `/var/www/justgo/.env`, lalu
`docker compose -f docker-compose.prod.yml up -d api worker`.
