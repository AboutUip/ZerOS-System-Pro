#!/bin/bash
# Shared build-host and target source-build steps. This file is sourced.

build_runtime() (
  local src="$1" work="$2" output="$3" vsix="$4"
  local root="$work/guest" rom="$work/rom"
  [[ "$(uname -s)/$(uname -m)" == Linux/x86_64 ]] || die "ISO payload build requires Linux x86_64"
  [[ ! -e "$root" && ! -e "$rom" && ! -e "$work/cache" && ! -e "$src/Toolchain/Dist" &&
     ! -e "$src/Toolchain/node_modules" && ! -e "$src/Compiler/ObrCompiler/build" &&
     ! -e "$src/Compiler/ObrCompiler/obrc" ]] || die "runtime build requires fresh source outputs and cache"
  export OBRC="$src/Compiler/ObrCompiler/obrc" ZEROS_ZBIN_OBRC="$src/Compiler/ObrCompiler/obrc"
  unset ESBUILD_BINARY_PATH ZEROS_GUEST_ROOT ZEROS_ZBIN_GUEST_PLAN ZEROS_ZBIN_KERNEL_PLAN
  (cd "$src/Toolchain" && npm ci --no-audit --no-fund)
  node "$src/Toolchain/gen-protocol-source.mjs" --check
  bash "$src/Compiler/ObrCompiler/build.sh"
  (cd "$src/Toolchain" && ZEROS_FIRMWARE_DIR="$rom" npm run build)
  node "$src/ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs" --root "$root" --incremental --verify --cache-dir "$work/cache"
  node "$src/Compiler/Installer/media.mjs" stage "$src" "$root" "$rom" "$output" "$vsix"
)

make_source() {
  node "$HERE/media.mjs" snapshot "$REPO" "$1"
  bash -n "$1/Compiler/Installer/target-install.sh"
}

pack_language_tools() {
  local src="$1" outputDir="$2"
  node "$src/Compiler/ObrLanguageTools/pack.mjs" "$outputDir"
  local candidates=("$outputDir"/*.vsix)
  [[ "${#candidates[@]}" -eq 1 && -s "${candidates[0]}" ]] || die "expected one generated VSIX"
  VSIX="${candidates[0]}"
}

verify_base_medium() {
  local actual expected
  [[ -n "${ZEROS_NETINST_ISO:-}" && -n "${ZEROS_NETINST_SHA256:-}" ]] ||
    die "provide ZEROS_NETINST_ISO and ZEROS_NETINST_SHA256"
  [[ -f "$ZEROS_NETINST_ISO" ]] || die "base ISO not found: $ZEROS_NETINST_ISO"
  NETINST="$(realpath -- "$ZEROS_NETINST_ISO")" || die "cannot resolve base ISO"
  expected="${ZEROS_NETINST_SHA256,,}"
  [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || die "invalid base ISO SHA-256"
  actual="$(sha256sum < "$NETINST")" || die "cannot hash base ISO"
  [[ "${actual%% *}" == "$expected" ]] || die "base ISO digest mismatch"
}

prepare_medium() {
  local variant="$1"
  [[ -n "${ZEROS_ISO_OUTPUT:-}" ]] || die "provide a new ZEROS_ISO_OUTPUT directory"
  verify_base_medium
  mkdir -- "$ZEROS_ISO_OUTPUT" || die "output directory already exists or cannot be created"
  OUT="$(cd "$ZEROS_ISO_OUTPUT" && pwd)"
  WORK="$(mktemp -d "$OUT/work.XXXXXX")"
  ISO="$OUT/zeros-$variant-amd64.iso"
}

medium_tools() {
  local variant="$1" mode="$2" tool missing=0
  local tools=(xorriso openssl tar gzip sha256sum realpath awk grep sed node vsce unzip)
  case "$variant" in
    fast) tools+=(npm cmake ninja c++ ctest) ;;
    lite) tools+=(git cmp) ;;
  esac
  for tool in "${tools[@]}"; do
    if command -v "$tool" >/dev/null 2>&1; then
      if [[ "$mode" == check ]]; then printf 'found %s\n' "$tool"; fi
    else
      printf 'missing %s\n' "$tool" >&2
      missing=1
    fi
  done
  if [[ "$mode" == check ]]; then
    if [[ -n "${ZEROS_NETINST_ISO:-}" && -f "$ZEROS_NETINST_ISO" ]]; then
      printf 'found base ISO (existence only)\n'
    else
      printf 'missing base ISO (ZEROS_NETINST_ISO)\n' >&2
      missing=1
    fi
  fi
  return "$missing"
}

preflight() {
  local variant="$1"
  shift
  case "${1:-}" in
    --check-base)
      [[ "$#" -eq 1 ]] || die "usage: $0 --check-base"
      verify_base_medium
      printf 'base ISO SHA-256 matches supplied digest: %s\n' "$NETINST"
      exit 0
      ;;
    --check-tools)
      [[ "$#" -eq 1 ]] || die "usage: $0 --check-tools"
      medium_tools "$variant" check
      exit 0
      ;;
    --preflight)
      [[ "$#" -eq 2 ]] || die "usage: $0 --preflight <new-directory>"
      mkdir "$2"
      make_source "$2/source"
      tar -czf "$2/source.tar.gz" -C "$2/source" .
      tar -tzf "$2/source.tar.gz" > "$2/source-list.txt"
      echo "offline source preflight ok: $2/source.tar.gz"
      exit 0
      ;;
    '') medium_tools "$variant" require || die "missing tools for the $variant ISO" ;;
    *) die "unknown argument: $1" ;;
  esac
}
