#!/usr/bin/env bash
# Cai server game "Thap Gioi Trieu Hon" len VPS Ubuntu/Debian.
# Dung:  curl -fsSL https://raw.githubusercontent.com/ntphong130605-netizen/thap-gioi-trieu-hon/main/server/deploy/cai-server.sh | sudo bash -s TEN-MIEN
# TEN-MIEN la ten mien con tro ve IP VPS nay (vi du game.ten-ban.xyz). Bo trong = chi chay cong noi bo.
set -e
DOMAIN="$1"; PORT=8090; APP=/opt/thap-gioi; ORIGINS_V="https://ntphong130605-netizen.github.io"
say(){ echo; echo "=== $*"; }
[ "$(id -u)" = 0 ] || { echo "Chay bang sudo/root."; exit 1; }

say "1/6 Kiem tra he thong"
. /etc/os-release; echo "$PRETTY_NAME"
ss -tlnp 2>/dev/null | grep -E ':(80|443|'$PORT')\b' || echo "(cong 80/443/$PORT chua ai dung)"
if ss -tln | grep -q ":$PORT\b"; then echo "Cong $PORT dang bi dung, doi PORT trong script."; exit 1; fi

say "2/6 Cai Node 20, git, pm2"
apt-get update -y >/dev/null
apt-get install -y curl git ca-certificates >/dev/null
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash - >/dev/null
  apt-get install -y nodejs >/dev/null
fi
node -v
command -v pm2 >/dev/null || npm i -g pm2 >/dev/null

say "3/6 Tai code tu GitHub"
if [ -d $APP/.git ]; then git -C $APP pull -q; else git clone -q https://github.com/ntphong130605-netizen/thap-gioi-trieu-hon.git $APP; fi
cd $APP/server && npm install --omit=dev --silent

say "4/6 Nhap chuoi ket noi Neon (DATABASE_URL)"
if [ ! -s /etc/thap-gioi.env ]; then
  echo "Dan chuoi postgresql://... roi bam Enter (khong hien tren man hinh):"
  read -rs DBURL < /dev/tty; echo
  [ -n "$DBURL" ] || { echo "Chua nhap."; exit 1; }
  umask 077
  printf 'DATABASE_URL=%s\nORIGINS=%s\nPORT=%s\n' "$DBURL" "$ORIGINS_V" "$PORT" > /etc/thap-gioi.env
fi

say "5/6 Chay server bang pm2"
pm2 delete thap-gioi >/dev/null 2>&1 || true
cat > $APP/start.sh <<'S'
#!/usr/bin/env bash
set -a; . /etc/thap-gioi.env; set +a
cd /opt/thap-gioi/server && exec node server.js
S
chmod +x $APP/start.sh
pm2 start $APP/start.sh --name thap-gioi >/dev/null
pm2 save >/dev/null; pm2 startup systemd -u root --hp /root >/dev/null 2>&1 || true
sleep 2; echo -n "Noi bo: "; curl -s localhost:$PORT/health; echo

say "6/6 HTTPS cho ten mien"
if [ -z "$DOMAIN" ]; then echo "Khong co ten mien: bo qua buoc nay."; exit 0; fi
if command -v nginx >/dev/null; then
  apt-get install -y certbot python3-certbot-nginx >/dev/null
  cat > /etc/nginx/sites-available/thap-gioi <<N
server {
  listen 80; server_name $DOMAIN;
  location / { proxy_pass http://127.0.0.1:$PORT; proxy_http_version 1.1;
    proxy_set_header Upgrade \$http_upgrade; proxy_set_header Connection "upgrade";
    proxy_set_header Host \$host; proxy_read_timeout 3600s; }
}
N
  ln -sf /etc/nginx/sites-available/thap-gioi /etc/nginx/sites-enabled/thap-gioi
  nginx -t && systemctl reload nginx
  certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos -m admin@"$DOMAIN" --redirect || echo "certbot loi: kiem tra DNS cua $DOMAIN da tro ve IP VPS chua."
else
  if ss -tln | grep -qE ':(80|443)\b'; then echo "Cong 80/443 dang co dich vu khac, khong cai Caddy. Gui ket qua 'ss -tlnp' cho Claude."; exit 0; fi
  apt-get install -y debian-keyring debian-archive-keyring apt-transport-https gpg >/dev/null
  curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor -o /usr/share/keyrings/caddy.gpg
  echo "deb [signed-by=/usr/share/keyrings/caddy.gpg] https://dl.cloudsmith.io/public/caddy/stable/deb/debian any-version main" > /etc/apt/sources.list.d/caddy.list
  apt-get update -y >/dev/null; apt-get install -y caddy >/dev/null
  printf '%s {\n  reverse_proxy 127.0.0.1:%s\n}\n' "$DOMAIN" "$PORT" > /etc/caddy/Caddyfile
  systemctl restart caddy
fi
echo; echo "XONG. Thu: https://$DOMAIN/health  (phai ra {\"ok\":true,...})"
