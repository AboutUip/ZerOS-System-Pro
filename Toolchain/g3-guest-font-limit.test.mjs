/**
 * G3 W37 guest-kernel font limit regression.
 *
 * Closes the gap left after the W12 host-path work: the guest terminal font
 * loader (Kernel/Fs/termface.obr) must accept a >32 MiB font up to the new
 * MachineSpec font.fileOctetsMax, bounded by the dedicated 64 MiB image
 * stage, while preserving the ASCII fallback on every failure path.
 *
 * Verifies:
 * - MachineSpec / derived layout / generated TS / generated machine.mr agree
 *   on font.fileOctetsMax > 32 MiB and <= ImageStageBits/8 (and <= map arena);
 * - termface uses the generated constants, has no stale 33554432 literal,
 *   reads NAS in bounded chunks, checks short reads and NAS status, checks
 *   the sfnt header and only activates a positive font face id;
 * - NAS read capacity (512 MiB transfer, 256 MiB carry) and bounded chunk
 *   size are consistent;
 * - functionally: a real >32 MiB padded valid TTF is staged through the
 *   termface-style bounded fill and opened by the real bundled FontSession /
 *   TtfParse; >max, too-small, short-read, NAS error, bad-header and truncated
 *   TTF failures all reject without activating a face or breaking fallback.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { derive } from "./gen-machine-layout.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

/* -------------------------------------------------------------------------- */
/* 1. Static source / layout audit                                             */
/* -------------------------------------------------------------------------- */

const spec = JSON.parse(read("ZerOS-PRO/Hardware/Machine/MachineSpec.json"));
const layout = derive(spec);
const fontMax = spec.font.fileOctetsMax;
const imageStageOctets = layout.imageStageBits / 8;
const thirtyTwoMiB = 32 * 1024 * 1024;

assert.ok(Number.isSafeInteger(fontMax), "font.fileOctetsMax is an integer");
assert.ok(fontMax > thirtyTwoMiB, `font.fileOctetsMax ${String(fontMax)} must exceed 32 MiB`);
assert.ok(fontMax <= imageStageOctets, `font.fileOctetsMax ${String(fontMax)} must fit the dedicated image stage ${String(imageStageOctets)}`);
assert.equal(layout.fontFileOctetsMax, fontMax, "derive carries font.fileOctetsMax");
assert.equal(layout.imageStageBits, 67108864 * 8, "image stage stays the 64 MiB dedicated stage");
assert.ok(layout.mapArenaEndBits - layout.mapArenaOriginBits >= layout.fontFileOctetsMax * 8,
  "map arena holds the raised font maximum");
assert.ok(layout.imageStageOriginBits + layout.fontFileOctetsMax * 8 <= layout.taskPoolLimitBits,
  "font maximum stays inside the image stage before the compat tail");

const layoutTs = read("ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts");
const machineMr = read("ZerOS-PRO/Kernel/Mm/machine.mr");
const fontLimit = read("ZerOS-PRO/Hardware/Gpu/Config/FontLimit.ts");
const termface = read("ZerOS-PRO/Kernel/Fs/termface.obr");
const termtheme = read("ZerOS-PRO/Kernel/Fs/termtheme.obr");
const nasObr = read("Compiler/ObrCompiler/lib/obr/sys/nas.obr");
const nasConfig = read("ZerOS-PRO/Hardware/Nas/Config/NasConfig.ts");
const cpuRuntime = read("ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts");
const coreDispatch = read("ZerOS-PRO/Hardware/Cpu/Host/CoreDispatch.ts");

assert.match(layoutTs, new RegExp(`export const FontFileOctetsMax = ${String(fontMax)};`));
assert.match(layoutTs, new RegExp(`export const ImageStageBits = ${String(layout.imageStageBits)};`));
assert.ok(!layoutTs.includes("FontFileOctetsMax = 33554432"), "generated TS has no stale 32 MiB font cap");
assert.match(machineMr, new RegExp(`const long MachineFontFileOctetsMax = ${String(fontMax)}L;`));
assert.match(machineMr, /const long MachineImageStageBits = 536870912L;/);
assert.ok(!machineMr.includes("MachineFontFileOctetsMax = 33554432L"), "machine.mr has no stale 32 MiB font cap");
assert.ok(fontLimit.includes("export const FontFileOctets = MachineLayoutRoot.Hardware.Machine.FontFileOctetsMax;"),
  "FontLimit consumes the generated MachineFontFileOctetsMax");
assert.ok(!fontLimit.includes("33554432"), "FontLimit has no fixed 32 MiB font literal");

/* Termface must use generated constants, never the retired 32 MiB literal. */
assert.ok(!termface.includes("33554432"), "termface has no stale 33554432 cap");
assert.ok(termface.includes("MachineFontFileOctetsMax"), "termface uses generated MachineFontFileOctetsMax");
assert.ok(termface.includes("MachineImageStageBits / 8L"), "termface bounds size by the generated image stage");
assert.ok(termface.includes("MachineImageStageOriginBits"), "termface stages into the dedicated image stage");
assert.ok(!termface.includes("MachineWindowLimitBits"), "termface does not borrow the supervisor window");
assert.match(termface, /if \(size < 12L \|\| size > MachineFontFileOctetsMax \|\| size > MachineImageStageBits \/ 8L\)/);
assert.match(termface, /if \(obr::nas::stat\(path, &kind, &size\) != 0L \|\| kind != 1L\)/);
assert.match(termface, /if \(obr::nas::open\(path, 0L, &handle\) != 0L\)/);
assert.match(termface, /long base = MachineImageStageOriginBits;/);
assert.match(termface, /while \(offset < size\)/);
assert.match(termface, /obr::nas::read\(handle, offset, base \+ offset \* 8L, room, &got\)/);
assert.match(termface, /if \(status != 0L \|\| got != room\)/);
assert.match(termface, /offset = offset \+ got;/);
assert.match(termface, /obr::nas::close\(handle\);/);
assert.match(termface, /if \(status != 0L \|\| offset != size \|\| memory::load32\(base\) != 256L\)/);
assert.match(termface, /return faceState\(obr::font::face\(base, size, termFontSize\(\)\)\)/);
assert.match(termface, /if \(id > 0L\) \{ active = id; \}/, "faceState activates only a positive face id");
assert.match(termtheme, /cachedFace = termFace\(\);[\s\S]*if \(cachedFace > 0L\)[\s\S]*obr::ui::glyph\(/, "terminal paint falls back when no font face is active");

const chunkMatch = /const long TermFaceReadChunkOctets = (\d+)L;/.exec(termface);
assert.ok(chunkMatch !== null, "termface declares a bounded read chunk constant");
const termChunk = Number(chunkMatch[1]);
assert.ok(Number.isInteger(termChunk) && termChunk > 0, "termface chunk size is positive");
assert.ok(termChunk < thirtyTwoMiB, "termface reads fonts in bounded chunks smaller than 32 MiB");
assert.ok(termChunk <= imageStageOctets, "termface chunk fits the image stage");

/* NAS / CPU carry capacity checked for a >32 MiB font and the bounded chunks. */
assert.match(nasConfig, /TransferCeil: 536870912,/);
const nasTransferCeil = 536870912;
const carryCeil = 268435456;
assert.ok(fontMax <= nasTransferCeil, "font maximum fits the NAS transfer ceiling");
assert.ok(fontMax <= carryCeil, "font maximum fits the CPU carry ceiling");
assert.ok(termChunk <= carryCeil, "termface chunk fits the CPU carry ceiling");
assert.ok(nasObr.includes("if (buf.count > 536870912L)"), "obr::nas::read exposes the 512 MiB transfer ceiling");
assert.ok(nasObr.includes("carry(2L, handle, offset, buf.data, buf.count)"), "obr::nas::read fills guest staging via carry");
assert.ok(cpuRuntime.includes("count > 268435456n"), "nativeCarry enforces the 256 MiB carry ceiling");
assert.ok(coreDispatch.includes("countWord > 268435456n") && coreDispatch.includes("count > 268435456"),
  "CoreDispatch enforces the 256 MiB carry ceiling");

/* -------------------------------------------------------------------------- */
/* 2. Real FontSession / TtfParse + termface-style bounded loader harness      */
/* -------------------------------------------------------------------------- */

const entrySource = `
export { ZerOS as FontSessionMod } from "./ZerOS-PRO/Hardware/Gpu/Font/FontSession";
export { ZerOS as TtfCheckMod } from "./ZerOS-PRO/Hardware/Gpu/Test/TtfCheck";
export { ZerOS as TtfParseMod } from "./ZerOS-PRO/Hardware/Gpu/Font/TtfParse";
export { ZerOS as MachineLayoutMod } from "./ZerOS-PRO/Hardware/Machine/MachineLayout.generated";
`;
const { outputFiles } = await build({
  stdin: {
    contents: entrySource,
    resolveDir: repo,
    sourcefile: "g3-guest-font-limit-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const loaded = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { createFontSession, fontParameter } = loaded.FontSessionMod.Hardware.Gpu;
const { squareFontBytes } = loaded.TtfCheckMod.Hardware.Gpu;
const { openTtf } = loaded.TtfParseMod.Hardware.Gpu;
const machineLayout = loaded.MachineLayoutMod.Hardware.Machine;

assert.equal(machineLayout.FontFileOctetsMax, fontMax, "bundled layout matches MachineSpec font max");
assert.equal(machineLayout.ImageStageBits, layout.imageStageBits, "bundled layout matches image stage bits");
assert.equal(machineLayout.ImageStageOriginBits, layout.imageStageOriginBits, "bundled layout matches stage origin");

const baseFont = squareFontBytes();
const bigFontLength = 33 * 1024 * 1024 + 4096; /* 34,607,104 B, > 32 MiB and < 64 MiB */
assert.ok(bigFontLength > thirtyTwoMiB, "fixture exceeds 32 MiB");
assert.ok(bigFontLength < fontMax, "fixture is under the raised maximum");
const bigFont = new Uint8Array(bigFontLength);
bigFont.set(baseFont, 0);
assert.equal(openTtf(bigFont).ok, true, "real TTF parser opens the padded >32 MiB font");

const stage = new Uint8Array(imageStageOctets);
const stageBaseBits = Number(machineLayout.ImageStageOriginBits);

function createGuestLoader() {
  const session = createFontSession();
  let active = 0;
  const stats = { opens: 0, closes: 0, reads: [], fontFaceCalls: 0, statFails: 0 };

  function load32(at) {
    return (stage[at] | (stage[at + 1] << 8) | (stage[at + 2] << 16) | (stage[at + 3] << 24)) >>> 0;
  }

  function load(file, behavior = {}) {
    /* Mirrors Kernel/Fs/termface.obr termFaceOpen() control flow. */
    if (active > 0) {
      return active;
    }
    if (file === null || (file.statStatus !== undefined && file.statStatus !== 0) || file.kind !== 1) {
      stats.statFails += 1;
      return 0;
    }
    const size = file.size;
    if (size < 12 || size > machineLayout.FontFileOctetsMax || size > machineLayout.ImageStageBits / 8) {
      return 0;
    }
    if (file.openStatus !== undefined && file.openStatus !== 0) {
      return 0;
    }
    stats.opens += 1;
    let handle = 0;
    let status = 0;
    let offset = 0;
    let readIndex = 0;
    while (offset < size) {
      let room = size - offset;
      if (room > termChunk) {
        room = termChunk;
      }
      const addressBit = stageBaseBits + offset * 8;
      assert.equal(addressBit, stageBaseBits + offset * 8);
      /* Simulated obr::nas::read(handle, offset, base + offset * 8L, room, &got). */
      let got = 0;
      if (behavior.failAt === readIndex) {
        status = behavior.failStatus ?? 5;
      } else if (behavior.shortAt === readIndex) {
        got = Math.max(0, room - 1);
        status = 0;
      } else {
        const available = file.bytes.length - offset;
        if (available < 0) {
          got = 0;
          status = 0;
        } else {
          const take = Math.min(room, available);
          stage.set(file.bytes.subarray(offset, offset + take), offset);
          got = take;
          status = 0;
        }
      }
      stats.reads.push({ offset, count: room, got, status, addressBit });
      if (status !== 0 || got !== room) {
        if (status === 0) {
          status = 8;
        }
        break;
      }
      offset += got;
      readIndex += 1;
    }
    stats.closes += 1;
    if (status !== 0 || offset !== size || load32(0) !== 256) {
      return 0;
    }
    stats.fontFaceCalls += 1;
    const answer = session.command(
      40,
      fontParameter(0),
      fontParameter(size),
      fontParameter(8),
      0n,
      stage.subarray(0, size),
    );
    const id = answer.ok ? answer.id : 0;
    if (id > 0) {
      active = id;
    }
    return active;
  }

  return {
    load,
    session,
    stats,
    termFace: () => active,
    reset() {
      active = 0;
    },
  };
}

const loader = createGuestLoader();

/* >32 MiB valid font stages in bounded chunks and opens in the real session. */
const bigFile = { kind: 1, size: bigFontLength, bytes: bigFont };
const faceId = loader.load(bigFile);
assert.ok(faceId > 0, "guest-path loader accepts the >32 MiB font");
assert.equal(loader.termFace(), faceId, "active face updated after success");
assert.equal(loader.stats.opens, 1);
assert.equal(loader.stats.closes, 1);
assert.equal(loader.stats.fontFaceCalls, 1);
assert.ok(loader.stats.reads.length > 1, "large font is filled in bounded chunks");
assert.ok(loader.stats.reads.every((item) => item.count <= termChunk), "every read is bounded by TermFaceReadChunkOctets");
assert.ok(loader.stats.reads.every((item) => item.addressBit === stageBaseBits + item.offset * 8),
  "each chunk fills the dedicated image stage at the matching bit address");
assert.equal(loader.stats.reads.reduce((sum, item) => sum + item.got, 0), bigFontLength, "all chunks fill the whole font");
assert.equal(
  Buffer.from(stage.buffer, stage.byteOffset, bigFontLength)
    .equals(Buffer.from(bigFont.buffer, bigFont.byteOffset, bigFontLength)),
  true,
  "image stage receives the complete >32 MiB font",
);

/* The opened real face is usable for selection and glyph rasterization. */
assert.equal(loader.session.command(41, fontParameter(faceId), fontParameter(4), fontParameter(12), 0n, null).ok, true);
const glyph = loader.session.command(42, fontParameter(0), fontParameter(1), 0n, 0n, Uint8Array.of(0x41, 0, 0, 0));
assert.equal(glyph.ok, true, "real FontSession draws a glyph from the >32 MiB font");
assert.equal(glyph.ink.length, 1);
assert.equal(glyph.ink[0].width, 8);
assert.equal(glyph.ink[0].height, 8);

/* Cached termFace returns without reopening or reading again. */
const readsAfterSuccess = loader.stats.reads.length;
assert.equal(loader.load(bigFile), faceId);
assert.equal(loader.stats.opens, 1, "cached face does not reopen the font");
assert.equal(loader.stats.reads.length, readsAfterSuccess, "cached face does not read NAS again");

/* Size gates reject before open/read and preserve the ASCII fallback. */
const fresh = createGuestLoader();
function assertFallbackRejected(label, file, behavior = {}, options = {}) {
  const beforeOpens = fresh.stats.opens;
  const beforeCloses = fresh.stats.closes;
  const beforeReads = fresh.stats.reads.length;
  const beforeFace = fresh.stats.fontFaceCalls;
  const result = fresh.load(file, behavior);
  assert.equal(result, 0, `${label}: rejected`);
  assert.equal(fresh.termFace(), 0, `${label}: no active face, ASCII fallback stays available`);
  if (options.faceAttempt === true) {
    assert.equal(fresh.stats.fontFaceCalls, beforeFace + 1, `${label}: invalid TTF reaches real FontSession and is rejected`);
  } else {
    assert.equal(fresh.stats.fontFaceCalls, beforeFace, `${label}: never opens a font face`);
  }
  if (fresh.stats.opens === beforeOpens) {
    assert.equal(fresh.stats.closes, beforeCloses, `${label}: no close without open`);
    assert.equal(fresh.stats.reads.length, beforeReads, `${label}: no read without open`);
  } else {
    assert.equal(fresh.stats.closes, fresh.stats.opens, `${label}: every opened handle is closed`);
  }
}

assertFallbackRejected("file smaller than header", { kind: 1, size: 11, bytes: baseFont.subarray(0, 11) });
assertFallbackRejected("file beyond raised max", { kind: 1, size: fontMax + 1, bytes: bigFont });
assertFallbackRejected("file beyond image stage", { kind: 1, size: imageStageOctets + 1, bytes: bigFont });
assertFallbackRejected("missing file", null);
assertFallbackRejected("non-file kind", { kind: 2, size: bigFontLength, bytes: bigFont });
assertFallbackRejected("stat failure", { kind: 1, size: bigFontLength, bytes: bigFont, statStatus: 5 });
assertFallbackRejected("open failure", { kind: 1, size: bigFontLength, bytes: bigFont, openStatus: 5 });
assertFallbackRejected("short read on second chunk", { kind: 1, size: bigFontLength, bytes: bigFont }, { shortAt: 1 });
assertFallbackRejected("NAS status error on second chunk", { kind: 1, size: bigFontLength, bytes: bigFont }, { failAt: 1, failStatus: 5 });
assertFallbackRejected("NAS error at end of larger file", { kind: 1, size: bigFontLength, bytes: bigFont }, { failAt: 8, failStatus: 8 });
assertFallbackRejected("bad sfnt header", { kind: 1, size: 64, bytes: new Uint8Array(64) });
assertFallbackRejected("valid header but truncated TTF tables", {
  kind: 1,
  size: 64,
  bytes: (() => {
    const bytes = new Uint8Array(64);
    bytes.set(baseFont.subarray(0, 64), 0);
    return bytes;
  })(),
}, {}, { faceAttempt: true });

/* After failures a valid >32 MiB load still succeeds (recovery/atomic fallback). */
const recovered = fresh.load({ kind: 1, size: bigFontLength, bytes: bigFont });
assert.ok(recovered > 0, "valid >32 MiB font still loads after rejected attempts");
assert.equal(fresh.termFace(), recovered);
assert.ok(fresh.stats.reads.every((item) => item.count <= termChunk));

console.log(
  `g3-guest-font-limit: fontMax=${String(fontMax)} >32MiB and <=imageStage=${String(imageStageOctets)}; ` +
  `chunk=${String(termChunk)}; real FontSession opened ${String(bigFontLength)} B font; ` +
  `oversize/short-read/NAS-error/bad-header/truncated rejected with ASCII fallback preserved`,
);
