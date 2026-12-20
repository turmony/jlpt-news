#!/usr/bin/env bash
set -euo pipefail
if [ "$#" -ne 1 ]; then
  echo 'Usage: bash deploy/install.sh https://public-https-origin' >&2
  exit 2
fi
if [ "$(id -u)" -ne 0 ]; then
  echo 'Run as the server administrator' >&2
  exit 2
fi
cd /srv/jlpt-news/app
export PATH="/root/.local/bin:$PATH"
if ! command -v caddy >/dev/null; then
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y caddy
fi
node -e "const major=Number(process.versions.node.split('.')[0]);if(major<22 || major>=25)throw Error('Node 22-24 is required')"
if [ -L node_modules ]; then
  unlink node_modules
fi
npm ci --no-audit --no-fund
node scripts/build.mjs /srv/jlpt-news/static
if [ ! -x /srv/jlpt-news/venv/bin/python ]; then
  if command -v uv >/dev/null; then
    uv venv --python /usr/bin/python3 /srv/jlpt-news/venv
  else
    python3 -m venv /srv/jlpt-news/venv
  fi
fi
if command -v uv >/dev/null; then
  uv pip install --python /srv/jlpt-news/venv/bin/python -r requirements.txt
else
  /srv/jlpt-news/venv/bin/pip install -r requirements.txt
fi
python3 scripts/configure_server.py --base /srv/jlpt-news --origin "$1"
install -m 644 deploy/jlpt-news.service /etc/systemd/system/jlpt-news.service
install -m 644 deploy/Caddyfile /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile
systemctl daemon-reload
systemctl enable --now jlpt-news.service
systemctl restart jlpt-news.service
systemctl enable --now caddy.service
systemctl reload caddy.service
echo 'jlpt-news is running; website password is stored in /srv/jlpt-news/state/website-password'
