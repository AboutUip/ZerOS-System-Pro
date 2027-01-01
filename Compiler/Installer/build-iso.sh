#!/bin/bash
# Build the ZerOS installer ISO from a Debian netinst image.
# Runs on Linux/WSL. All host paths are derived from this script's location.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
LOGO="$HERE/assets/zeros-pro.png"
LOGO_GRUB="$HERE/assets/zeros-pro-grub.png"
TARGET="$HERE/target-install.sh"
PRESEED_SRC="$HERE/preseed.cfg"

die() {
  echo "error: $*" >&2
  exit 1
}

source "$HERE/media-build.sh"
preflight standard "$@"

prepare_medium standard
mkdir "$WORK/zeros"
SRC_TAR="$WORK/zeros/src.tar.gz"

echo "Building source archive ..."
BUILD="$(mktemp -d "$WORK/standard.XXXXXX")"
trap 'rm -rf "$BUILD"' EXIT
make_source "$BUILD/source"
pack_language_tools "$BUILD/source" "$BUILD"
cp "$VSIX" "$WORK/zeros/obr-tools.vsix"
tar -czf "$SRC_TAR" -C "$BUILD/source" .

SRC_LIST="$WORK/src-list.txt"
tar -tzf "$SRC_TAR" > "$SRC_LIST" || die "could not list source archive"

for path in \
  ./Compiler/Installer/target-install.sh \
  ./Compiler/Installer/kiosk-session.mjs \
  ./Toolchain/nas-kiosk.mjs \
  ./Compiler/ObrCompiler/build.sh \
  ./Compiler/ObrCompiler/src/obrc.cpp \
  ./ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs \
  ./ZerOS-PRO/Hardware/Nas/Server/nas-private.mjs \
  ./ZerOS-PRO/Kernel/Sys/kabiprivate.obr \
  ./ZerOS-PRO/Resource/Bin/pwd.obr \
  ./ZerOS-PRO/Resource/Font/sarasa-mono-sc.ttf \
  ./Toolchain/package-lock.json \
  ./Toolchain/vite.config.ts \
  ./eslint.config.js; do
  if ! grep -Fqx -- "$path" "$SRC_LIST"; then
    die "source archive is missing $path"
  fi
done

if grep -qE \
    '(^|/)node_modules/|^\./ZerOS-PRO/Hardware/Nas/Root/|^\./Toolchain/(Dist|Zap)/|^\./Compiler/ObrCompiler/(build|out)/|^\./Compiler/Installer/(work|out)/' \
    "$SRC_LIST"; then
  die "source archive contains ignored build output"
fi

bash -n "$TARGET" || die "target-install.sh has a syntax error"

echo "Preparing preseed ..."
HASH="$(openssl passwd -6 -salt zeros zeros)"
sed "s|__ZEROS_PASSWORD_HASH__|$HASH|g" "$PRESEED_SRC" > "$WORK/preseed.cfg"
grep -q '__ZEROS_PASSWORD_HASH__' "$WORK/preseed.cfg" && die "preseed password placeholder was not replaced"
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
menu title ZerOS-Pro Installer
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
menu tabmsg Press ENTER to install ZerOS-Pro
prompt 0
timeout 50
default zeros
label zeros
  menu label ^Install ZerOS-Pro (erases disk)
  kernel /install.amd/vmlinuz
  append auto=true priority=critical preseed/file=/cdrom/preseed.cfg vga=788 initrd=/install.amd/initrd.gz --- quiet
EOF
grep -q '^default zeros' "$WORK/isolinux.cfg" || die "isolinux default was not set"
grep -q '^timeout 50' "$WORK/isolinux.cfg" || die "isolinux timeout was not set"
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
menuentry 'Install ZerOS-Pro (erases disk)' {
    set background_color=black
    linux /install.amd/vmlinuz auto=true priority=critical preseed/file=/cdrom/preseed.cfg vga=788 --- quiet
    initrd /install.amd/initrd.gz
}
EOF
grep -q "menuentry 'Install ZerOS-Pro" "$WORK/grub.cfg" || die "grub ZerOS-Pro entry missing"
grep -q 'preseed/file=/cdrom/preseed.cfg' "$WORK/grub.cfg" || die "grub preseed path missing"

remaster() {
  local mode="$1"
  rm -f "$ISO"
  xorriso -indev "$NETINST" -outdev "$ISO" \
    -volid ZEROS_PRO \
    -map "$WORK/preseed.cfg" /preseed.cfg \
    -map "$SRC_TAR" /zeros/src.tar.gz \
    -map "$WORK/zeros/obr-tools.vsix" /zeros/obr-tools.vsix \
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

echo "Remastering ISO ..."
if ! remaster replay || ! boot_ok; then
  echo "boot replay failed; trying -boot_image any keep" >&2
  if ! remaster keep || ! boot_ok; then
    die "remaster did not produce a BIOS+UEFI bootable ISO"
  fi
fi

echo "Checking boot catalog ..."
grep -E 'El Torito (boot img|catalog)' "$WORK/boot-report.txt"

echo "Checking injected files ..."
rm -f "$WORK/verify-preseed.cfg" "$WORK/verify-isolinux.cfg" \
  "$WORK/verify-grub.cfg" "$WORK/verify-src.tar.gz"
xorriso -osirrox on -indev "$ISO" \
  -extract /preseed.cfg "$WORK/verify-preseed.cfg" \
  -extract /isolinux/isolinux.cfg "$WORK/verify-isolinux.cfg" \
  -extract /boot/grub/grub.cfg "$WORK/verify-grub.cfg" \
  -extract /zeros/src.tar.gz "$WORK/verify-src.tar.gz" \
  -extract /zeros/obr-tools.vsix "$BUILD/verify-obr-tools.vsix" >/dev/null
cmp -s "$BUILD/verify-obr-tools.vsix" "$VSIX" || die "ISO VSIX differs from the source-built extension"
cmp -s "$WORK/verify-src.tar.gz" "$SRC_TAR" || die "ISO source differs from the clean snapshot"

grep -q 'Compiler/Installer/target-install.sh' "$WORK/verify-preseed.cfg" \
  || die "ISO preseed points at the wrong target script"
grep -q '^default zeros' "$WORK/verify-isolinux.cfg" \
  || die "ISO isolinux default is wrong"
grep -q "menuentry 'Install ZerOS" "$WORK/verify-grub.cfg" \
  || die "ISO grub menu is missing the ZerOS entry"
tar -tzf "$WORK/verify-src.tar.gz" > "$WORK/verify-src-list.txt" \
  || die "could not list ISO source archive"
grep -Fqx -- './Compiler/Installer/target-install.sh' \
  "$WORK/verify-src-list.txt" \
  || die "ISO source archive is missing target-install.sh"

echo "Self-check OK; writing checksum ..."
sha256sum "$ISO" > "$ISO.sha256"

echo
echo "ISO: $ISO"
echo "SHA256: $(awk '{ print $1 }' "$ISO.sha256")"
echo "Source archive: $SRC_TAR"
echo "Preseed: $WORK/preseed.cfg"
ls -lh "$ISO" "$ISO.sha256" "$SRC_TAR"
