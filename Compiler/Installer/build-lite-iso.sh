#!/bin/bash
# Build the lite installer ISO: source comes from one pinned commit.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
LOGO="$HERE/assets/zeros-pro.png"
LOGO_GRUB="$HERE/assets/zeros-pro-grub.png"
PRESEED_SRC="$HERE/preseed-lite.cfg"
BOOTSTRAP="$HERE/lite-bootstrap.sh"
GIT_URL="${ZEROS_INSTALL_GIT_URL:-https://github.com/AboutUip/ZerOS-System-Pro.git}"
GIT_COMMIT="${ZEROS_INSTALL_COMMIT:-}"

die() { echo "error: $*" >&2; exit 1; }
source "$HERE/media-build.sh"
case "${1:-}" in --check-tools|--check-base) preflight lite "$@" ;; esac
[[ "$GIT_COMMIT" =~ ^[0-9a-f]{40}$ ]] || die "set ZEROS_INSTALL_COMMIT to the full, published source commit"
[[ "$GIT_URL" =~ ^https://[A-Za-z0-9.-]+/[A-Za-z0-9_./-]+$ ]] || die "use an HTTPS source URL without credentials"
bash -n "$BOOTSTRAP"
preflight lite "$@"

prepare_medium lite
BUILD="$(mktemp -d "$WORK/lite.XXXXXX")"
trap 'rm -rf "$BUILD"' EXIT
LITE_ROOT="$BUILD/zeros"
mkdir "$LITE_ROOT"

echo "Preparing pinned source and language tools ..."
# Materialize precisely the tree selected by the media. Never overlay the current worktree.
git -C "$REPO" archive "$GIT_COMMIT" > "$BUILD/source.tar"
mkdir "$BUILD/checkout"
tar -xf "$BUILD/source.tar" -C "$BUILD/checkout"
for file in build-lite-iso.sh lite-bootstrap.sh preseed-lite.cfg target-install.sh media.mjs media-build.sh \
    assets/zeros-pro.png assets/zeros-pro-grub.png; do
  cmp -s "$HERE/$file" "$BUILD/checkout/Compiler/Installer/$file" || die "pinned commit does not have the current $file"
done
node "$HERE/media.mjs" snapshot "$BUILD/checkout" "$BUILD/source"
pack_language_tools "$BUILD/source" "$BUILD"
cp "$VSIX" "$LITE_ROOT/obr-tools.vsix"
printf '%s\n%s\n' "$GIT_URL" "$GIT_COMMIT" > "$LITE_ROOT/source.conf"

echo "Preparing preseed ..."
HASH="$(openssl passwd -6 -salt zeros zeros)"
sed "s|__ZEROS_PASSWORD_HASH__|$HASH|g" "$PRESEED_SRC" > "$WORK/preseed.cfg"
grep -q '__ZEROS_PASSWORD_HASH__' "$WORK/preseed.cfg" && die "preseed password placeholder was not replaced"
grep -q 'lite-bootstrap.sh' "$WORK/preseed.cfg" || die "preseed does not call the lite bootstrap"
grep -q 'source.conf' "$WORK/preseed.cfg" || die "preseed does not reference the pinned source"

cp -f "$BOOTSTRAP" "$LITE_ROOT/lite-bootstrap.sh"

echo "Extracting boot configuration ..."
rm -f "$WORK/isolinux.cfg" "$WORK/grub.cfg"
xorriso -osirrox on -indev "$NETINST" \
  -extract /isolinux/isolinux.cfg "$WORK/isolinux.cfg" \
  -extract /boot/grub/grub.cfg "$WORK/grub.cfg" >/dev/null
[[ -s "$WORK/isolinux.cfg" ]] || die "isolinux.cfg missing from netinst"
[[ -s "$WORK/grub.cfg" ]] || die "grub.cfg missing from netinst"
chmod u+w "$WORK/isolinux.cfg" "$WORK/grub.cfg"

cat > "$WORK/isolinux.cfg" <<'EOF'
ui vesamenu.c32
menu title ZerOS-Pro Lite Installer
menu background splash.png
menu color title * #ff4d3dff *
menu color border * #00000000 #00000000 none
menu color sel * #ffffffff #ff4d3dff *
menu color hotsel 1;7;37;40 #ffffffff #ff4d3dff *
menu color tabmsg * #ffffffff #00000000 *
menu color help 37;40 #ffdddd00 #00000000 none
menu vshift 10
menu rows 8
menu helpmsgrow 14
menu cmdlinerow 16
menu timeoutrow 16
menu tabmsgrow 18
menu tabmsg Press ENTER to install ZerOS-Pro Lite
prompt 0
timeout 50
default zeros
label zeros
  menu label ^Install ZerOS-Pro Lite (erases disk)
  kernel /install.amd/vmlinuz
  append auto=true priority=critical preseed/file=/cdrom/preseed.cfg vga=788 initrd=/install.amd/initrd.gz --- quiet
EOF
grep -q '^default zeros' "$WORK/isolinux.cfg" || die "isolinux default was not set"
grep -q 'preseed/file=/cdrom/preseed.cfg' "$WORK/isolinux.cfg" || die "isolinux preseed path missing"

cat > "$WORK/grub.cfg" <<'EOF'
set default="0"
set timeout=5
if loadfont $prefix/font.pf2 ; then
  set gfxmode=800x600
  set gfxpayload=keep
  insmod efi_gop
  insmod efi_uga
  insmod video_bochs
  insmod video_cirrus
  insmod gfxterm
  terminal_output gfxterm
fi
insmod png
if background_image /boot/grub/zeros-pro.png; then
  set color_normal=light-gray/black
  set menu_color_normal=white/black
  set menu_color_highlight=black/light-gray
fi
menuentry 'Install ZerOS-Pro Lite (erases disk)' {
    set background_color=black
    linux /install.amd/vmlinuz auto=true priority=critical preseed/file=/cdrom/preseed.cfg vga=788 --- quiet
    initrd /install.amd/initrd.gz
}
EOF
grep -q "menuentry 'Install ZerOS-Pro Lite" "$WORK/grub.cfg" || die "grub lite entry missing"

remaster() {
  local mode="$1"
  rm -f "$ISO"
  xorriso -indev "$NETINST" -outdev "$ISO" \
    -volid ZEROS_PRO \
    -map "$WORK/preseed.cfg" /preseed.cfg \
    -map "$LITE_ROOT" /zeros \
    -map "$WORK/isolinux.cfg" /isolinux/isolinux.cfg \
    -map "$WORK/grub.cfg" /boot/grub/grub.cfg \
    -map "$LOGO" /isolinux/splash.png \
    -map "$LOGO_GRUB" /boot/grub/zeros-pro.png \
    -boot_image any "$mode"
}

boot_ok() {
  xorriso -indev "$ISO" -report_el_torito plain 2>/dev/null > "$WORK/boot-report.txt" || return 1
  grep -q 'El Torito boot img.*BIOS' "$WORK/boot-report.txt" \
    && grep -q 'El Torito boot img.*UEFI' "$WORK/boot-report.txt"
}

echo "Remastering lite ISO ..."
if ! remaster replay || ! boot_ok; then
  echo "boot replay failed; trying -boot_image any keep" >&2
  if ! remaster keep || ! boot_ok; then
    die "remaster did not produce a BIOS+UEFI bootable ISO"
  fi
fi

echo "Checking injected files ..."
xorriso -osirrox on -indev "$ISO" \
  -extract /preseed.cfg "$BUILD/verify-preseed.cfg" \
  -extract /zeros/lite-bootstrap.sh "$BUILD/verify-bootstrap.sh" \
  -extract /zeros/source.conf "$BUILD/verify-source.conf" \
  -extract /zeros/obr-tools.vsix "$BUILD/verify-obr-tools.vsix" >/dev/null
grep -q 'lite-bootstrap.sh' "$BUILD/verify-preseed.cfg" || die "ISO preseed lost the lite bootstrap"
grep -q 'source.conf' "$BUILD/verify-preseed.cfg" || die "ISO preseed lost the pinned source"
cmp -s "$BUILD/verify-bootstrap.sh" "$BOOTSTRAP" || die "ISO bootstrap differs from source"
cmp -s "$BUILD/verify-source.conf" "$LITE_ROOT/source.conf" || die "ISO source pin differs"
cmp -s "$BUILD/verify-obr-tools.vsix" "$VSIX" || die "ISO VSIX differs from the source-built extension"

sha256sum "$ISO" > "$ISO.sha256"
echo
echo "ISO: $ISO"
echo "SHA256: $(awk '{ print $1 }' "$ISO.sha256")"
echo "Source commit: $GIT_COMMIT"
ls -lh "$ISO" "$ISO.sha256"
