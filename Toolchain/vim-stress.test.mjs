// The terminal-stress file sequence, using production SVC vector checks and
// an isolated in-memory peer. Times here do not include a browser or NAS.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { withVim } from "./fixtures/vim-zbin-build.mjs";
import { replayVim } from "./fixtures/vim-zbin-vt.mjs";

const directory = "/temp/test";
const options = { directories: ["/temp", directory], columns: 110, rows: 27, high: true, resources: true };
const line = "0123456789".repeat(10) + "\n";

await withVim(run => {
  function exercise(mib, failStage) {
    const n = 1024 * 1024 * mib;
    const data = "first line\n" + line.repeat(Math.floor((n - 16) / line.length)) + "x".repeat((n - 16) % line.length) + "last\n";
    assert.equal(data.length, n);
    const file = `${directory}/large-${mib}.txt`;
    const start = performance.now();
    let openMs, jumpMs;
    const steps = [
      { send: "Oheader\x1bG", after({ lines, sample }) {
        assert.ok(lines.some(l => l.endsWith("last")) && lines[0] !== "header");
        jumpMs = sample.ms;
        assert.ok(jumpMs < 30000, `G took ${jumpMs} ms`);
      } },
      { send: "A!\x1b:wq\n" },
    ];
    if (failStage) {
      steps[1].after = ({ lines, files }) => {
        assert.match(lines.at(-1), /E514: Stage failed/);
        assert.match(lines.at(-2), /\[\+\]/);
        assert.ok(files.get(file).data.equals(Buffer.from(data)));
        assert.ok(![...files.keys()].some(name => name.includes(".vim-write-")));
      };
      steps.push({ send: ":wq\n" });
    }
    const result = replayVim(run, ["-n", file], { [file]: data }, steps, {
      ...options, failStage, checkLimits: mib === 1,
      initial({ lines }) {
        openMs = Math.round(performance.now() - start);
        assert.ok(openMs < 90000);
        assert.equal(lines[0], "first line");
        assert.ok(lines.at(-2).includes(file));
      },
    });
    const { resources, trace, finalSample } = result;
    assert.equal(result.statusCode, 0, result.errors);
    assert.ok(finalSample.ms < 120000);
    assert.equal(result.mode, 7);
    assert.ok(result.output.endsWith("\x1b[?1049l"));
    assert.ok(result.files.get(file).data.equals(Buffer.from("header\n" + data.slice(0, -1) + "!\n")));
    assert.ok(![...result.files.keys()].some(name => name.includes(".vim-write-")));
    assert.equal(trace.filter(x => x.op === 98).length, 1);
    assert.ok(resources.heapUsed > 0 && resources.heapUsed < resources.heapBytes);
    assert.ok(resources.peakStackAtSvc > 0 && resources.peakStackAtSvc < resources.stackBytes);
    const io = trace.filter(x => x.op === 9 || x.op === 10);
    assert.ok(io.every(x => x.count <= 262144));
    if (failStage) assert.equal(io.filter(x => x.status === failStage.status && x.op === failStage.op).length, 1);
    const stage = trace.findLast(x => x.op === 5 && x.path.includes(".vim-write-"));
    console.log(file, { failStage, openMs, jumpMs, saveMs: finalSample.ms,
      stageToCommitMs: Math.round(trace.find(x => x.op === 98).at - stage.at),
      writes: io.filter(x => x.op === 10).length, ...resources });
  }
  const single = "a".repeat(65535) + "页" + "b".repeat(213000) + "\r\n";
  const longFile = `${directory}/long-line.txt`;
  const long = replayVim(run, ["-n", "-u", "NONE", longFile], { [longFile]: single }, [
    { send: "i" }, { send: "!\x1b:wq\n" },
  ], { ...options, initial({ lines }) { assert.ok(lines[0].startsWith("aaaa")); } });
  assert.equal(long.statusCode, 0, long.errors);
  assert.ok(long.finalSample.ms < 120000);
  assert.ok(long.files.get(longFile).data.equals(Buffer.from("!" + single)));
  exercise(1);
  exercise(10);
  const typed = "0123456789".repeat(1000);
  const path = `${directory}/typed.txt`;
  const typing = replayVim(run, ["-n", path], {}, [
    { send: "i", after({ lines }) { assert.match(lines.at(-1), /-- INSERT --/); } },
    ...typed.match(/.{1,256}/g).map(send => ({ send })), { send: "\x1b:wq\n" },
  ], options);
  assert.equal(typing.statusCode, 0, typing.errors);
  assert.equal(typing.files.get(path).data.toString(), typed + "\n");
  assert.ok(typing.finalSample.ms < 120000);
  console.log("long-line and 10000-character insert OK");
  exercise(2, { op: 9, status: 6 }); // ENOMEM during source copy
  exercise(2, { op: 10, status: 23 }); // ENOSPC after staged header
});
