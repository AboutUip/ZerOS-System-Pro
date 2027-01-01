/** Run the guest's real termface loader under ZCP3; NAS and display are boundary adapters. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { derive } from "./gen-machine-layout.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const product = path.join(repo, "ZerOS-PRO");
const spec = JSON.parse(fs.readFileSync(path.join(product, "Hardware/Machine/MachineSpec.json")));
const bus = derive(spec);
// Host bus coordinates are in bits; the generated kernel ABI uses bytes.
const layout = { fontFileOctetsMax: bus.fontFileOctetsMax };
for (const name of ['imageStage', 'imageStageOrigin', 'mapArenaEnd', 'mapArenaOrigin', 'taskPoolLimit']) {
  const bits = bus[`${name}Bits`];
  assert.equal(bits % bus.bitsPerByte, 0);
  layout[`${name}Bytes`] = bits / bus.bitsPerByte;
}
const fontMax = spec.font.fileOctetsMax;
const stageOctets = layout.imageStageBytes;
assert.equal(stageOctets, 64 * 1024 * 1024);
assert.equal(layout.fontFileOctetsMax, fontMax);
assert.ok(fontMax > 32 * 1024 * 1024 && fontMax <= stageOctets);
assert.ok(layout.mapArenaEndBytes - layout.mapArenaOriginBytes >= fontMax);
assert.ok(layout.imageStageOriginBytes + fontMax <= layout.taskPoolLimitBytes);

const work = fs.mkdtempSync(path.join(os.tmpdir(), "g3-termface-"));
try {
  const compiler = path.resolve(process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc"));
  const write = (name, text) => fs.writeFileSync(path.join(work, name), text);
  const kernel = path.join(product, "Kernel");
  const source = fs.readFileSync(path.join(kernel, "Fs/termface.obr"), "utf8");
  const theme = fs.readFileSync(path.join(kernel, "Fs/termtheme.obr"), "utf8");
  // NAS and fallback drawing use the fixture's memory bridge. Outline fonts
  // keep the real wrappers, so their operations cross instruction 56.
  write("termface.obr", source.replace("import obr.sys.nas;", "import probe_nas;")
    .replace("import obr.draw.ui;", "import probe_ui;"));
  write("termtheme.obr", theme.replace("import obr.draw.ui;", "import probe_ui;")
    .replace("import Gpu.gpu;", "import probe_gpu;"));
  write("probe_nas.mr", `namespace obr { namespace nas {
    deRfun stat(string path, long* kind, long* size): long;
    deRfun open(string path, long mode, long* handle): long;
    deRfun read(long handle, long offset, long address, long count, long* got): long;
    deRfun close(long handle): long;
  } }\n`);
  write("probe_ui.mr", `namespace obr { namespace ui {
    deRfun width(): long;
    deRfun height(): long;
    deRfun glyph(long code, long x, long y, long size, long color, long alpha): void;
    deRfun rect(long x, long y, long width, long height, long color, long alpha): void;
    deRfun clip(long x, long y, long width, long height): void;
    deRfun unclip(): void;
    deRfun clear(long color, long alpha): void;
  } }\n`);
  write("probe_gpu.mr", "namespace gpu { deRfun accel(long op, double a, double b, double c, double d): double; }\n");
  write("probe.obr", `#VERSION 2
import termface;
import termtheme;
import console;
import machine;
import memory;
import probe_nas;
import probe_ui;
import probe_gpu;
import obr.text.text;

deRfun boundary(long op): long {
  memory::store64(op, 96L);
  return memory::load64(104L);
}
deRfun obr::nas::stat(string path, long* kind, long* size): long {
  if (obr::text::same(path, "/font/sarasa-mono-sc.ttf") != 1L) { return -22L; }
  long status = boundary(0L);
  *kind = memory::load64(0L); *size = memory::load64(8L);
  return status;
}
deRfun obr::nas::open(string path, long mode, long* handle): long {
  if (obr::text::same(path, "/font/sarasa-mono-sc.ttf") != 1L || mode != 0L) { return -22L; }
  long status = boundary(1L);
  *handle = 17L;
  return status;
}
deRfun obr::nas::read(long handle, long offset, long address, long count, long* got): long {
  if (handle != 17L) { return -9L; }
  memory::store64(offset, 0L); memory::store64(address, 8L); memory::store64(count, 16L);
  long status = boundary(2L);
  *got = memory::load64(24L);
  return status;
}
deRfun obr::nas::close(long handle): long { return handle == 17L ? boundary(3L) : -9L; }
deRfun obr::ui::width(): long { return 640L; }
deRfun obr::ui::height(): long { return 480L; }
deRfun obr::ui::glyph(long code, long x, long y, long size, long color, long alpha): void {
  memory::store64(code, 0L); memory::store64(size, 8L); memory::store64(alpha, 16L);
  boundary(6L);
}
/* The termRun probe does not touch geometry callbacks or other painting paths. */
deRfun consoleFit(long cols, long rows, out long fitCols, out long fitRows): void { boundary(9L); }
deRfun consoleAdaptSize(long a, long b, long c, long d): void { boundary(9L); }
deRfun consoleInk(): long { return 0xffffffL; }
deRfun consolePaper(): long { return 0L; }
deRfun consoleCaretColor(): long { return 0xffffffL; }
deRfun consoleCaretShape(): long { return 1L; }
deRfun obr::ui::rect(long x, long y, long width, long height, long color, long alpha): void { boundary(9L); }
deRfun obr::ui::clip(long x, long y, long width, long height): void { boundary(9L); }
deRfun obr::ui::unclip(): void { boundary(9L); }
deRfun obr::ui::clear(long color, long alpha): void { boundary(9L); }
deRfun gpu::accel(long op, double a, double b, double c, double d): double {
  if (op != 6L) { boundary(9L); }
  return 0.0;
}
deRfun paint(): void {
  memory::store32(65L, 80L);
  memory::store32(9472L, 84L);
  memory::store32(19968L, 88L);
  termRun(80L, termFace() > 0L ? 1L : 3L, 0L, 0L, 0L);
}
deRfun main(): int {
  memory::store64(MachineFontFileOctetsMax, 32L);
  memory::store64(MachineImageStageBytes, 40L);
  memory::store64(termFaceOpen(), 48L);
  memory::store64(termFace(), 56L);
  paint();
  boundary(5L);
  memory::store64(termFaceOpen(), 64L);
  memory::store64(termFace(), 72L);
  paint();
  return 0;
}
`);
  const includes = [work, path.join(kernel, "Fs"), path.join(kernel, "Mm"), path.join(product, "Hardware/Memory"),
    path.join(repo, "Compiler/ObrCompiler/lib")];
  const buildProbe = spawnSync(compiler, ["probe.obr", "termface.obr", "termtheme.obr", "--freestanding",
    ...includes.flatMap(dir => ["-I", dir]), "-o", "probe.zbin"], { cwd: work, encoding: "utf8", windowsHide: true });
  assert.equal(buildProbe.status, 0, `${buildProbe.error ?? ""}\n${buildProbe.stdout}\n${buildProbe.stderr}`);
  const image = fs.readFileSync(path.join(work, "probe.zbin"));
  await build({ stdin: { resolveDir: product, contents: `
    export { ZerOS as Runtime } from "./Hardware/Cpu/Native/ZbinRuntime";
    export { ZerOS as Font } from "./Hardware/Gpu/Font/FontSession";
    export { ZerOS as Fixture } from "./Hardware/Gpu/Test/TtfCheck";
    export { ZerOS as Opcodes } from "./Hardware/Gpu/Enum/AccelOp";` },
    bundle: true, outfile: path.join(work, "runtime.mjs"), format: "esm", platform: "node" });
  const { Runtime, Font, Fixture, Opcodes } = await import(pathToFileURL(path.join(work, "runtime.mjs")));
  const { createFontSession, fontParameter: word } = Font.Hardware.Gpu;
  const { AccelOp: op } = Opcodes.Hardware.Gpu;
  const sourceFont = Buffer.from(Fixture.Hardware.Gpu.squareFontBytes());
  const large = Buffer.alloc(33 * 1024 * 1024 + 4096);
  large.set(sourceFont);
  large[large.length - 1] = 0x7c;
  assert.ok(large.length < fontMax);
  const exact = Buffer.alloc(fontMax);
  exact.set(large);
  exact[exact.length - 1] = 0xcb;
  const stage = Buffer.alloc(stageOctets);
  const stageBase = BigInt(layout.imageStageOriginBytes);

  function bridge(start, bytes, onWrite) {
    const offset = address => Number(address);
    return { kind: "bridge", start, length: BigInt(bytes.length), readable: true, writable: true,
      read(address, width) { return width === 8 ? bytes.readBigUInt64LE(offset(address)) : BigInt(bytes.readUIntLE(offset(address), width)); },
      write(address, value, width) {
        if (onWrite?.(address, value, width)) return;
        const safe = BigInt.asUintN(width * 8, value);
        if (width === 8) bytes.writeBigUInt64LE(safe, offset(address));
        else bytes.writeUIntLE(Number(safe), offset(address), width);
      },
    };
  }

  function launch(first, second) {
    const control = Buffer.alloc(112);
    const get = index => control.readBigInt64LE(index * 8);
    const set = (index, value) => control.writeBigInt64LE(BigInt(value), index * 8);
    const phases = [[], []];
    const painted = [[], []];
    let phase = 0;
    let readIndex = 0;
    const font = createFontSession();
    function boundary(command) {
      const { bytes, size = bytes.length, kind = 1, fault, faultAt = 1 } = phase === 0 ? first : second;
      switch (command) {
        case 0:
          phases[phase].push("stat"); set(0, kind); set(1, size);
          return fault === "stat" ? 2n : 0n;
        case 1:
          phases[phase].push("open");
          return fault === "open" ? 5n : 0n;
        case 2: {
          const offset = Number(get(0));
          const target = get(1);
          const count = Number(get(2));
          assert.equal(target, stageBase + BigInt(offset));
          assert.ok(count > 0 && count <= 4 * 1024 * 1024 && offset + count <= stage.length);
          const failing = readIndex++ === faultAt;
          const status = failing && fault === "read" ? 5n : 0n;
          const got = status !== 0n ? 0 : Math.min(bytes.length - offset, count - (failing && fault === "short" ? 1 : 0));
          assert.ok(got >= 0);
          bytes.copy(stage, offset, offset, offset + got);
          set(3, got);
          phases[phase].push({ offset, count, got, status });
          return status;
        }
        case 3: phases[phase].push("close"); return 0n;
        case 5: phase++; readIndex = 0; return 0n;
        case 6:
          assert.equal(get(1), 16n);
          assert.equal(get(2), 255n);
          painted[phase].push(Number(get(0)));
          return 0n;
        default: assert.fail(`unexpected probe command ${command}`);
      }
    }
    const runtime = new Runtime.Hardware.Cpu.ZbinRuntime({
      addressSpace: { start: 0x10000000000n, end: 0x10100000000n },
      extraMappings: [bridge(0n, control, (address, value, width) => {
        if (address !== 96n) return false;
        assert.equal(width, 8);
        set(13, boundary(Number(value)));
        return true;
      }), bridge(stageBase, stage)],
      platform: {
        svc() { assert.fail("termface probe must not issue private SVC requests"); },
        platformCall(group, operation, args) {
          assert.equal(group, 5n);
          switch (operation) {
            case 1n: {
              const { bytes, size = bytes.length } = phase === 0 ? first : second;
              phases[phase].push("font");
              assert.deepEqual(args, [stageBase, BigInt(size), 16n]);
              const staged = stage.subarray(0, size);
              assert.equal(staged.equals(bytes), true, "production loader stages the entire file");
              const face = font.command(op.FontFace, 0n, word(size), word(16), 0n, staged);
              return face.ok ? BigInt(face.id) : 0n;
            }
            case 2n: {
              assert.equal(args.length, 3);
              const [face, x, y] = args.map(value => word(Number(BigInt.asIntN(64, value))));
              assert.equal(font.command(op.FontSelect, face, x, y, 0n, null).ok, true);
              return 0n;
            }
            case 3n: {
              assert.deepEqual(args, [80n, 1n]);
              const draw = font.command(op.FontDraw, 0n, word(1), 0n, 0n, control.subarray(80, 84));
              assert.equal(draw.ok, true);
              assert.equal(draw.ink.length, 1);
              assert.equal(draw.ink[0].width, 16);
              assert.equal(draw.ink[0].height, 16);
              assert.ok(draw.ink[0].coverage.every(value => value === 255));
              painted[phase].push("outline");
              return 0n;
            }
            default: assert.fail(`unexpected font platform operation ${operation}`);
          }
        },
      },
    });
    const { core } = runtime.loadExecutable(image, { supervisor: true });
    const stop = core.runSlice(1_000_000);
    assert.equal(stop.kind, "halt", stop.fault?.message);
    assert.equal(core.getRegister(0), 0n);
    assert.equal(get(4), BigInt(fontMax), "compiled machine.mr agrees with MachineSpec");
    assert.equal(get(5), BigInt(layout.imageStageBytes));
    return { first: [get(6), get(7)], second: [get(8), get(9)], phases, painted };
  }

  function checkSuccess(events, count) {
    assert.deepEqual([events[0], events[1], ...events.slice(-2)], ["stat", "open", "close", "font"]);
    const reads = events.slice(2, -2);
    assert.ok(reads.length > 1);
    let offset = 0;
    for (const read of reads) {
      assert.equal(read.offset, offset);
      assert.equal(read.count, read.got);
      assert.equal(read.status, 0n);
      offset += read.got;
    }
    assert.equal(offset, count);
  }

  for (const bytes of [large, exact]) {
    const good = launch({ bytes }, { bytes, fault: "stat" });
    assert.deepEqual(good.first, [1n, 1n]);
    assert.deepEqual(good.second, [1n, 1n]);
    assert.deepEqual(good.phases[1], [], "cached face never reopens NAS");
    checkSuccess(good.phases[0], bytes.length);
    assert.deepEqual(good.painted, [["outline"], ["outline"]]);
  }

  for (const [label, input, trace, reads] of [
    ["undersize", { bytes: large, size: 11 }, ["stat"], 0],
    ["oversize", { bytes: large, size: fontMax + 1 }, ["stat"], 0],
    ["outside stage", { bytes: large, size: stageOctets + 1 }, ["stat"], 0],
    ["missing", { bytes: large, fault: "stat" }, ["stat"], 0],
    ["not a file", { bytes: large, kind: 2 }, ["stat"], 0],
    ["open failure", { bytes: large, fault: "open" }, ["stat", "open"], 0],
    ["short read", { bytes: large, fault: "short" }, ["stat", "open", "close"], 2],
    ["NAS error", { bytes: large, fault: "read" }, ["stat", "open", "close"], 2],
    ["late NAS error", { bytes: large, fault: "read", faultAt: 8 }, ["stat", "open", "close"], 9],
    ["bad header", { bytes: Buffer.alloc(64) }, ["stat", "open", "close"], 1],
    ["truncated TTF", { bytes: sourceFont.subarray(0, 64) }, ["stat", "open", "close", "font"], 1],
  ]) {
    const run = launch(input, { bytes: large });
    assert.deepEqual(run.first, [0n, 0n], `${label}: no face is activated; ASCII fallback remains selected`);
    assert.deepEqual(run.phases[0].filter(event => typeof event === "string"), trace, label);
    assert.equal(run.phases[0].length - trace.length, reads, label);
    assert.deepEqual(run.second, [1n, 1n], `${label}: can recover with a valid font`);
    assert.deepEqual(run.painted, [[65, 45, 63], ["outline"]], `${label}: ASCII fallback then real outline rasterization`);
    checkSuccess(run.phases[1], large.length);
  }
  console.log(`g3-guest-font-limit: real ZCP3 termface loaded ${large.length} B and exact ${fontMax} B; bounded I/O, fallback, cache and recovery verified`);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
