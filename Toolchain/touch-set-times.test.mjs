/* Native execution of the production touchOne consumer with recording fs/proc doubles. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const lib = path.join(repo, "Compiler/ObrCompiler/lib/obr");
const compiler = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const memoryDir = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const work = path.join(repo, "dev/tmp", `touch-set-times-${String(process.pid)}`);
fs.mkdirSync(work, { recursive: true });

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const nativeFaultDetail = Run.Hardware.Cpu.nativeFaultDetail;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "touch-set-times-native-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const runtime = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { runNative, fresh, nativeFaultDetail } = runtime;
const read = (file) => fs.readFileSync(file, "utf8").replace(/\r\n/gu, "\n");
const touchText = read(path.join(repo, "ZerOS-PRO/Resource/Bin/touch.obr"));
const touchStart = touchText.indexOf("deRfun touchOne(");
const touchEnd = touchText.indexOf("deRfun takeValue(", touchStart);
assert.ok(touchStart >= 0 && touchEnd > touchStart, "production touchOne fixture extraction");
const touchOne = touchText.slice(touchStart, touchEnd);

try {
  fs.writeFileSync(path.join(work, "fixture.mr"), [
    read(path.join(lib, "fs/item.mr")),
    read(path.join(lib, "fs/ops.mr")),
    "namespace obr { namespace proc {",
    "deRfun slot(long home, long offset): long;",
    "deRfun open(long home, long flags): long;",
    "deRfun close(long home, long fd): long;",
    "deRfun utime(long home, long setAccess, long setModify, long access, long modify): long;",
    "} }",
  ].join("\n"), "utf8");
  const input = path.join(work, "touch-set-times.obr");
  const output = path.join(work, "touch-set-times");
  fs.writeFileSync(input, [
    "#VERSION 2\nimport memory;\nimport fixture;",
    `const long FakeScenario = 134217728L;
    const long FakeSetCalls = FakeScenario + 64L;
    const long FakeOldCalls = FakeScenario + 128L;
    const long FakePlantCalls = FakeScenario + 192L;
    const long FakeBlameStatus = FakeScenario + 256L;
    const long FakeAccess = FakeScenario + 320L;
    const long FakeModify = FakeScenario + 384L;
    const long FakeSetAccess = FakeScenario + 448L;
    const long FakeSetModify = FakeScenario + 512L;
    const long FakeOpenCalls = FakeScenario + 576L;
    const long FakeCloseCalls = FakeScenario + 640L;
    const long FakeBadPath = FakeScenario + 704L;
    deRfun fakeRead(long slot): long { return memory::load64(slot); }
    deRfun fakeWrite(long slot, long value): void { memory::store64(value, slot); }
    deRfun fakeReset(long scenario): void {
      fakeWrite(FakeScenario, scenario);
      fakeWrite(FakeSetCalls, 0L);
      fakeWrite(FakeOldCalls, 0L);
      fakeWrite(FakePlantCalls, 0L);
      fakeWrite(FakeBlameStatus, 0L);
      fakeWrite(FakeAccess, 0L);
      fakeWrite(FakeModify, 0L);
      fakeWrite(FakeSetAccess, 0L);
      fakeWrite(FakeSetModify, 0L);
      fakeWrite(FakeOpenCalls, 0L);
      fakeWrite(FakeCloseCalls, 0L);
      fakeWrite(FakeBadPath, 0L);
    }
    deRfun fakePath(string path): void {
      if (path != "/existing" && path != "/created") { fakeWrite(FakeBadPath, 1L); }
    }
    deRfun fakeCount(long calls, long oldCalls, long plants, long opens, long closes): int {
      if (fakeRead(FakeSetCalls) != calls || fakeRead(FakeOldCalls) != oldCalls) { return 1; }
      if (fakeRead(FakePlantCalls) != plants || fakeRead(FakeOpenCalls) != opens || fakeRead(FakeCloseCalls) != closes) { return 1; }
      if (fakeRead(FakeBadPath) != 0L) { return 1; }
      return 0;
    }
    @Fails deRfun obr::item::look(string path): obr::item::Item {
      fakePath(path);
      if (path == "/created") { throw fail.of(obr::item::Status::Missing); }
      if (fakeRead(FakeScenario) == 90L) { throw fail.of(obr::item::Status::Denied); }
      obr::item::Item found;
      found.kind = obr::item::Kind::File;
      found.size = 0L;
      found.access = 0L;
      found.modify = 0L;
      found.change = 0L;
      return found;
    }
    deRfun plant(long home, string path): long {
      fakePath(path);
      fakeWrite(FakePlantCalls, fakeRead(FakePlantCalls) + 1L);
      return 0L;
    }
    deRfun blame(long home, string path, long status): void {
      fakePath(path);
      fakeWrite(FakeBlameStatus, status);
    }
    deRfun obr::proc::slot(long home, long offset): long { return 3L; }
    deRfun obr::proc::open(long home, long flags): long {
      fakeWrite(FakeOpenCalls, fakeRead(FakeOpenCalls) + 1L);
      if (flags != 3L) { return 13L; }
      return 0L;
    }
    deRfun obr::proc::close(long home, long fd): long {
      fakeWrite(FakeCloseCalls, fakeRead(FakeCloseCalls) + 1L);
      if (fd != 3L) { return 5L; }
      return 0L;
    }
    deRfun obr::proc::utime(long home, long setAccess, long setModify, long access, long modify): long {
      fakeWrite(FakeOldCalls, fakeRead(FakeOldCalls) + 1L);
      fakeWrite(FakeSetAccess, setAccess);
      fakeWrite(FakeSetModify, setModify);
      fakeWrite(FakeAccess, access);
      fakeWrite(FakeModify, modify);
      if (fakeRead(FakeScenario) == 14L) { return 3L; }
      return 0L;
    }
    @Fails deRfun obr::ops::setTimes(string path, long access, long modify): void {
      fakePath(path);
      fakeWrite(FakeSetCalls, fakeRead(FakeSetCalls) + 1L);
      fakeWrite(FakeAccess, access);
      fakeWrite(FakeModify, modify);
      if (fakeRead(FakeScenario) == 13L) { throw fail.of(-13L); }
    }`,
    touchOne,
    `deRfun main(): int {
      fakeReset(0L);
      if (touchOne(0L, "/existing", 0L, 1L, 1L, 111L, 222L) != 0L) { return 1; }
      if (fakeCount(1L, 0L, 0L, 0L, 0L) != 0) { return 2; }
      if (fakeRead(FakeAccess) != 111L || fakeRead(FakeModify) != 222L) { return 3; }

      fakeReset(0L);
      if (touchOne(0L, "/existing", 0L, 1L, 0L, 333L, 444L) != 0L) { return 4; }
      if (fakeCount(0L, 1L, 1L, 0L, 0L) != 0) { return 5; }
      if (fakeRead(FakeSetAccess) != 1L || fakeRead(FakeSetModify) != 0L || fakeRead(FakeAccess) != 333L || fakeRead(FakeModify) != 444L) { return 6; }

      fakeReset(0L);
      if (touchOne(0L, "/existing", 0L, 0L, 1L, 555L, 666L) != 0L) { return 7; }
      if (fakeCount(0L, 1L, 1L, 0L, 0L) != 0) { return 8; }
      if (fakeRead(FakeSetAccess) != 0L || fakeRead(FakeSetModify) != 1L || fakeRead(FakeAccess) != 555L || fakeRead(FakeModify) != 666L) { return 9; }

      fakeReset(13L);
      if (touchOne(0L, "/existing", 0L, 1L, 1L, 777L, 888L) != 1L) { return 10; }
      if (fakeCount(1L, 0L, 0L, 0L, 0L) != 0 || fakeRead(FakeBlameStatus) != -13L) { return 11; }

      fakeReset(14L);
      if (touchOne(0L, "/existing", 0L, 0L, 1L, 999L, 1000L) != 1L) { return 12; }
      if (fakeCount(0L, 1L, 1L, 0L, 0L) != 0 || fakeRead(FakeBlameStatus) != 3L) { return 13; }

      fakeReset(0L);
      if (touchOne(0L, "/created", 0L, 1L, 1L, 1001L, 1002L) != 0L) { return 14; }
      if (fakeCount(1L, 0L, 1L, 1L, 1L) != 0) { return 15; }

      fakeReset(0L);
      if (touchOne(0L, "/created", 1L, 1L, 1L, 1003L, 1004L) != 0L) { return 16; }
      if (fakeCount(0L, 0L, 0L, 0L, 0L) != 0) { return 17; }

      fakeReset(90L);
      if (touchOne(0L, "/existing", 0L, 1L, 1L, 1005L, 1006L) != 1L) { return 18; }
      if (fakeCount(0L, 0L, 0L, 0L, 0L) != 0 || fakeRead(FakeBlameStatus) != -1L) { return 19; }
      return 0;
    }`,
  ].join("\n"), "utf8");
  const compiled = spawnSync(compiler, [input, "--legacy", "-zap", "-slot", "0", "-I", memoryDir, "-o", output], {
    encoding: "utf8",
    timeout: 120000,
    windowsHide: true,
  });
  assert.equal(compiled.status, 0, compiled.stderr || compiled.stdout);
  const image = fs.readFileSync(output);
  assert.equal(image.subarray(0, 4).toString("ascii"), "ZNB1");
  const memory = new Uint8Array(32 * 1024 * 1024);
  memory.set(image, 0);
  const result = runNative(fresh(96n), {
    limitBit: BigInt(memory.length) * 8n,
    load: (bit) => memory[Number(bit / 8n)] ?? 0,
    store: (bit, value) => { memory[Number(bit / 8n)] = value & 255; },
  }, 40_000_000);
  assert.equal(result.kind, "halt", nativeFaultDetail?.() ?? "native fault");
  assert.equal(BigInt.asIntN(64, result.state.reg[0]), 0n, "production touchOne fixture exit code");
  console.log("touch-set-times: paired public API, single-field legacy updates, creation and error mapping ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
