#!/bin/bash
# Lite install path: no ZerOS source in the ISO.
# Fetches only the pinned commit, snapshots clean inputs, then hands off.
set -euo pipefail

LOG=/var/log/zeros-bootstrap.log
DEST=/opt/zeros-src
mapfile -t SOURCE < /opt/zeros-source.conf
[[ "${#SOURCE[@]}" -eq 2 && "${SOURCE[1]}" =~ ^[0-9a-f]{40}$ &&
   "${SOURCE[0]}" =~ ^https://[A-Za-z0-9.-]+/[A-Za-z0-9_./-]+$ ]] || { echo "invalid lite source pin" >&2; exit 1; }
GIT_URL="${SOURCE[0]}"
GIT_COMMIT="${SOURCE[1]}"
[[ ! -e "$DEST" ]] || { echo "lite source destination already exists" >&2; exit 1; }

exec > >(tee -a "$LOG") 2>&1
echo "== ZerOS lite bootstrap start: $(date -u +%Y-%m-%dT%H:%M:%SZ) =="

MIRROR_FALLBACKS=(
  mirrors.ustc.edu.cn
  deb.debian.org
)

apt_update() {
  apt-get -o Acquire::Retries=5 update
}

remove_cdrom_sources() {
  local file
  for file in /etc/apt/sources.list /etc/apt/sources.list.d/*.sources /etc/apt/sources.list.d/*.list; do
    [ -f "$file" ] || continue
    sed -i -E '/^[[:space:]]*(deb|deb-src)[[:space:]]+cdrom:/d' "$file" || true
    if grep -qE '^[[:space:]]*URIs:[[:space:]]*cdrom:' "$file"; then
      rm -f "$file"
    fi
  done
}

use_fallback_mirror() {
  local host="$1" file
  echo "switching apt mirror to $host"
  for file in /etc/apt/sources.list /etc/apt/sources.list.d/*.sources /etc/apt/sources.list.d/*.list; do
    [ -f "$file" ] || continue
    sed -i -E "s#(https?://)(deb\.debian\.org|security\.debian\.org|mirrors\.tuna\.tsinghua\.edu\.cn|mirrors\.aliyun\.com|mirrors\.ustc\.edu\.cn)#\1$host#g" "$file" || true
  done
}

remove_cdrom_sources
use_fallback_mirror "mirrors.aliyun.com"

apt_ok=0
if apt_update; then
  apt_ok=1
fi
if [ "$apt_ok" -eq 0 ]; then
  for host in "${MIRROR_FALLBACKS[@]}"; do
    use_fallback_mirror "$host"
    if apt_update; then
      apt_ok=1
      break
    fi
  done
fi
[ "$apt_ok" -eq 1 ] || { echo "apt update failed"; exit 1; }

echo "Installing git ..."
if ! apt-get -o Acquire::Retries=5 install -y --no-install-recommends git nodejs ca-certificates; then
  installed=0
  for host in "${MIRROR_FALLBACKS[@]}"; do
    use_fallback_mirror "$host"
    apt_update || true
    if apt-get -o Acquire::Retries=5 install -y --no-install-recommends git nodejs ca-certificates; then
      installed=1
      break
    fi
  done
  [ "$installed" -eq 1 ] || { echo "could not install git"; exit 1; }
fi

echo "Fetching $GIT_URL ($GIT_COMMIT) ..."
CHECKOUT="$(mktemp -d /opt/zeros-checkout.XXXXXX)"
trap 'rm -rf "$CHECKOUT"' EXIT
git -C "$CHECKOUT" init -q
git -C "$CHECKOUT" fetch --depth 1 "$GIT_URL" "$GIT_COMMIT"
git -C "$CHECKOUT" checkout --detach FETCH_HEAD
[[ "$(git -C "$CHECKOUT" rev-parse HEAD)" == "$GIT_COMMIT" ]] || { echo "unexpected source commit"; exit 1; }
node "$CHECKOUT/Compiler/Installer/media.mjs" snapshot "$CHECKOUT" "$DEST"
rm -rf "$CHECKOUT"
trap - EXIT

[ -f "$DEST/Compiler/Installer/target-install.sh" ] \
  || { echo "target installer missing from pinned source"; exit 1; }

echo "Handing off to target installer ..."
exec bash "$DEST/Compiler/Installer/target-install.sh"
