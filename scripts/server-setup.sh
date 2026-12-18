#!/usr/bin/env bash
# ============================================================================
# JustGO — persiapan server SEKALI SAJA (server bersama SKI).
# Membuat /var/www/justgo/.env produksi dengan secret acak baru. Tidak menyentuh container/folder SKI.
#
# Cara pakai (di server, sebagai root):
#   curl -fsSL https://raw.githubusercontent.com/muhamadadjis2/justgo/master/scripts/server-setup.sh -o /tmp/justgo-setup.sh
#   bash /tmp/justgo-setup.sh
# atau salin file ini ke server lalu `bash server-setup.sh`.
#
# Aman dijalankan ulang: .env yang sudah ada TIDAK ditimpa.
# ============================================================================
set -euo pipefail

DEPLOY_PATH="${DEPLOY_PATH:-/var/www/justgo}"
ENV_FILE="$DEPLOY_PATH/.env"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
rand() { openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c "${1:-40}"; }

command -v docker >/dev/null || { echo "Docker belum terpasang."; exit 1; }
command -v openssl >/dev/null || { echo "openssl belum terpasang (apt install -y openssl)."; exit 1; }
ip -4 addr show docker0 2>/dev/null | grep -q '172.17.0.1' \
  || echo "⚠️  docker0 bukan 172.17.0.1 — sesuaikan Forward Hostname di Nginx Proxy Manager dan bind port di docker-compose.prod.yml."

mkdir -p "$DEPLOY_PATH/docker/mysql/init"
chmod 750 "$DEPLOY_PATH"

if [ -f "$ENV_FILE" ]; then
  say "✅ $ENV_FILE sudah ada — tidak diubah. Hapus manual bila ingin membuat ulang (data DB tetap di volume)."
else
  say "Isi beberapa nilai (Enter = pakai default di dalam kurung)."
  read -rp "Domain JustGO (mis. justgo.skioneservice.id): " DOMAIN
  [ -n "$DOMAIN" ] || { echo "Domain wajib diisi."; exit 1; }
  read -rp "Token bot Telegram PRODUKSI dari @BotFather: " BOT_TOKEN
  [ -n "$BOT_TOKEN" ] || { echo "Token bot wajib diisi."; exit 1; }
  read -rp "Chat ID admin Telegram (pisahkan koma): " ADMIN_IDS
  read -rp "Username Docker Hub (sama dengan SKI): " DH_USER
  [ -n "$DH_USER" ] || { echo "Username Docker Hub wajib diisi."; exit 1; }
  read -rp "Port api di host [3020]: " PORT_IN
  read -rp "Bank rekening top-up (mis. BCA): " BANK
  read -rp "Nomor rekening top-up: " ACCNO
  read -rp "Atas nama rekening: " ACCNAME

  DOMAIN="${DOMAIN#https://}"; DOMAIN="${DOMAIN#http://}"; DOMAIN="${DOMAIN%%/*}"
  ACCNAME="${ACCNAME//\"/\'}"
  ROOT_PW="$(rand 40)"; MIG_PW="$(rand 40)"; APP_PW="$(rand 40)"
  umask 077
  cat > "$ENV_FILE" <<EOF
# JustGO produksi — dibuat oleh server-setup.sh pada $(date -u +%FT%TZ). JANGAN dibagikan / di-commit.
NODE_ENV=production
LOG_LEVEL=info
PORT=3000
JUSTGO_PORT=${PORT_IN:-3020}
PUBLIC_BASE_URL=https://${DOMAIN}
DOCKERHUB_USERNAME=${DH_USER}

MYSQL_ROOT_PASSWORD=${ROOT_PW}
MYSQL_DATABASE=justgo
MYSQL_MIGRATOR_USER=justgo_migrator
MYSQL_MIGRATOR_PASSWORD=${MIG_PW}
MYSQL_APP_USER=justgo_app
MYSQL_APP_PASSWORD=${APP_PW}

TELEGRAM_BOT_TOKEN=${BOT_TOKEN}
TELEGRAM_MODE=webhook
TELEGRAM_WEBHOOK_SECRET=$(rand 48)
ADMIN_TELEGRAM_CHAT_IDS=${ADMIN_IDS}
MAINTENANCE_MODE=false
ADMIN_DIGEST_HOUR=8

APP_ENCRYPTION_KEY=$(openssl rand -base64 32)
ADMIN_HARD_DELETE=false
ADMIN_COOKIE_SECURE=true
ADMIN_SESSION_HOURS=8

TOPUP_BANK_NAME=${BANK}
TOPUP_ACCOUNT_NUMBER=${ACCNO}
TOPUP_ACCOUNT_NAME="${ACCNAME}"
PAYMENT_INSTRUCTIONS=
EOF
  chmod 600 "$ENV_FILE"
  say "✅ $ENV_FILE dibuat (secret acak baru, chmod 600)."
fi

say "Langkah berikutnya:"
cat <<EOF
 1. DNS: buat A record domain JustGO → IP server ini (lewat Cloudflare boleh, mode proxy/DNS only).
 2. Nginx Proxy Manager → Add Proxy Host:
      Domain: <domain JustGO> · Scheme: http · Forward: 172.17.0.1 : $(grep -E '^JUSTGO_PORT=' "$ENV_FILE" | cut -d= -f2)
      Block Common Exploits: ON · SSL: Request new certificate, Force SSL, HTTP/2
 3. Jalankan workflow "Deploy" di GitHub (otomatis setelah push ke master).
 4. Setelah container sehat, buat akun admin:
      docker exec -it justgo-api node dist/cli/create-admin.js admin
    Simpan password & TOTP yang tampil (hanya sekali).
 5. Buka https://<domain JustGO>/admin/login
EOF
