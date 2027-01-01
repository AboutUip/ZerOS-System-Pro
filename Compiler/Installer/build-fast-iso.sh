#!/bin/bash
# Build the fast installer ISO: the host prebuilds the ZerOS payload, the
# target only installs Debian packages, deploys the payload, and starts it.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
LOGO="$HERE/assets/zeros-pro.png"
LOGO_GRUB="$HERE/assets/zeros-pro-grub.png"
TARGET="$HERE/target-install.sh"
PRESEED_SRC="$HERE/preseed-fast.cfg"

die() { echo "error: $*" >&2; exit 1; }
source "$HERE/media-build.sh"
preflight fast "$@"

prepare_medium fast
PAYLOAD="$WORK/payload.tar.gz"

build_payload() {
  make_source "$BUILD/source"
  pack_language_tools "$BUILD/source" "$BUILD"
  build_runtime "$BUILD/source" "$BUILD" "$BUILD/payload" "$VSIX"
  tar -czf "$PAYLOAD" -C "$BUILD/payload" .

  tar -tzf "$PAYLOAD" > "$WORK/payload-list.txt" || die "payload is unreadable"
  for path in ./web/index.html ./ZerOS-PRO/Hardware/Nas/Root/kernel/start ./ZerOS-PRO/Hardware/Nas/Server/serve.mjs \
      ./ZerOS-PRO/Hardware/Nas/Server/nas-private.mjs \
      ./Compiler/Installer/kiosk-session.mjs ./Toolchain/nas-kiosk.mjs ./Toolchain/nas-launch.mjs ./Toolchain/browser-executable.mjs \
      ./Toolchain/Zap/Logo ./Toolchain/Zap/Bios ./Toolchain/Zap/Load ./SDK/SDK-MANIFEST.json ./SHA256SUMS; do
    grep -Fqx -- "$path" "$WORK/payload-list.txt" \
      || die "payload is missing $path"
  done
}

BUILD="$(mktemp -d "$WORK/fast.XXXXXX")"
trap 'rm -rf "$BUILD"' EXIT
build_payload
bash -n "$TARGET" || die "target-install.sh has a syntax error"

echo "Preparing preseed ..."
HASH="$(openssl passwd -6 -salt zeros zeros)"
sed "s|__ZEROS_PASSWORD_HASH__|$HASH|g" "$PRESEED_SRC" > "$WORK/preseed.cfg"
grep -q '__ZEROS_PASSWORD_HASH__' "$WORK/preseed.cfg" && die "preseed password placeholder was not replaced"
grep -q 'payload.tar.gz' "$WORK/preseed.cfg" || die "preseed does not reference the fast payload"
grep -q 'target-install.sh' "$WORK/preseed.cfg" || die "preseed does not call target-install.sh"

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
menu title ZerOS-Pro Fast Installer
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
menu tabmsg Press ENTER to install ZerOS-Pro Fast
prompt 0
timeout 50
default zeros
label zeros
  menu label ^Install ZerOS-Pro Fast (erases disk)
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
menuentry 'Install ZerOS-Pro Fast (erases disk)' {
    set background_color=black
    linux /install.amd/vmlinuz auto=true priority=critical preseed/file=/cdrom/preseed.cfg vga=788 --- quiet
    initrd /install.amd/initrd.gz
}
EOF
grep -q "menuentry 'Install ZerOS-Pro Fast" "$WORK/grub.cfg" || die "grub fast entry missing"

remaster() {
  local mode="$1"
  rm -f "$ISO"
  xorriso -indev "$NETINST" -outdev "$ISO" \
    -volid ZEROS_PRO \
    -map "$WORK/preseed.cfg" /preseed.cfg \
    -map "$PAYLOAD" /zeros/payload.tar.gz \
    -map "$TARGET" /zeros/target-install.sh \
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

echo "Remastering fast ISO ..."
if ! remaster replay || ! boot_ok; then
  echo "boot replay failed; trying -boot_image any keep" >&2
  if ! remaster keep || ! boot_ok; then
    die "remaster did not produce a BIOS+UEFI bootable ISO"
  fi
fi

echo "Checking injected files ..."
rm -f "$WORK/verify-preseed.cfg" "$WORK/verify-payload.tar.gz"
xorriso -osirrox on -indev "$ISO" \
  -extract /preseed.cfg "$WORK/verify-preseed.cfg" \
  -extract /zeros/payload.tar.gz "$WORK/verify-payload.tar.gz" \
  -extract /zeros/target-install.sh "$WORK/verify-target-install.sh" >/dev/null
grep -q 'payload.tar.gz' "$WORK/verify-preseed.cfg" || die "ISO preseed lost the payload path"
grep -q 'ZEROS_FAST_PAYLOAD' "$WORK/verify-preseed.cfg" || die "ISO preseed lost fast mode"
cmp -s "$WORK/verify-payload.tar.gz" "$PAYLOAD" || die "ISO payload differs from host payload"
cmp -s "$WORK/verify-target-install.sh" "$TARGET" || die "ISO target script differs from source"

sha256sum "$ISO" > "$ISO.sha256"
echo
echo "ISO: $ISO"
echo "SHA256: $(awk '{ print $1 }' "$ISO.sha256")"
echo "Payload: $PAYLOAD"
ls -lh "$ISO" "$ISO.sha256" "$PAYLOAD"
