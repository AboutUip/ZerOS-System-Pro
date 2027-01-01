/* Run touch with real stdlib and a recording ZKABI2 peer. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { counted, processService, stdlibTest, words } from "./stdlib-test-runtime.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const { work, compile, execute, printLibrary, scratchMemory } = await stdlibTest("touch-set-times");
const update = (path, handle, mask, atime, mtime, status = 0) => ({
  op: 91, input: Buffer.concat([words(handle, mask, 0, 0, 0, atime, mtime), counted(path)]), status,
});
const open = (status = 0) => ({ op: 5, input: Buffer.concat([words(38), counted("/new")]), status,
  ...(status === 0 ? { data: words(17) } : {}) });
const close = (status = 0) => ({ op: 6, input: words(17), status });
const missing = update("/new", -1, 24, -125_000_000, -125_000_000, 10);
const created = (status = 0) => update("", 17, 24, -125_000_000, -125_000_000, status);
const reference = { op: 90, input: Buffer.concat([words(-1), counted("/reference")]),
  data: Buffer.concat([words(1, 1, 0, 222, 420, 0, 0, -111, -1, 0, 1, 1), counted("")]) };

try {
  const source = fs.readFileSync(path.join(repo, "ZerOS-PRO/Resource/Bin/touch.obr"), "utf8");
  const image = compile("touch", source.replace(/^#DYN\s*$/mu, ""));
  const libraries = [printLibrary()];
  for (const [label, options, name, expected, error] of [
    ["paired reference", ["-r", "/reference"], "/existing", [reference, update("/existing", -1, 24, -111, 222)]],
    ["access only", ["-a"], "/existing", [update("/existing", -1, 8, -125_000_000, 0)]],
    ["modify only", ["-m"], "/existing", [update("/existing", -1, 16, 0, -125_000_000)]],
    ["missing with -c", ["-c"], "/new", [missing]],
    ["create", [], "/new", [missing, open(), created(), close()]],
    ["guarded existing", [], "/existing", [update("/existing", -1, 24, -125_000_000, -125_000_000, 31)], "Permission denied"],
    ["denied existing", [], "/existing", [update("/existing", -1, 24, -125_000_000, -125_000_000, 3)], "Permission denied"],
    ["open failure", [], "/new", [missing, open(14)], "Input/output error"],
    ["close failure", [], "/new", [missing, open(), created(), close(14)], "Input/output error"],
    ["update failure after create", [], "/new", [missing, open(), created(31), close()], "Permission denied"],
  ]) {
    const useReference = options.includes("-r");
    const requests = useReference ? expected : [{ op: 41, input: Buffer.alloc(0), data: words(0, 1704067200000000000n) }, ...expected];
    let index = 0;
    const errors = [];
    const args = ["touch", ...options, ...(useReference ? [] : ["-d", "@-0.125"]), name];
    const peer = processService(args, ({ op, input }) => {
      if (op === 18) return scratch.allocate(input);
      if (op === 19) return scratch.release(input);
      if (op === 8) {
        const bytes = input.subarray(16);
        assert.deepEqual(input.subarray(0, 16), words(2, bytes.length));
        errors.push(bytes);
        return { data: words(bytes.length) };
      }
      if (op === 4) {
        assert.deepEqual(input, words(error ? 1 : 0));
        return {};
      }
      const request = requests[index++];
      assert.equal(op, request?.op, `${label}: unexpected operation at ${index}`);
      assert.deepEqual(input, request.input);
      return request;
    });
    const load = { ...peer.load, libraries };
    const scratch = scratchMemory(image, peer.options, load, 1024 * 1024);
    execute(label, image, peer.options, load);
    assert.equal(index, requests.length, label);
    assert.equal(peer.calls.at(-1)?.op, 4, label);
    const diagnostic = Buffer.concat(errors).toString("utf8");
    assert.equal(diagnostic, error ? `touch: cannot touch '${name}': ${error}\n` : "", label);
  }
  console.log("touch-set-times: paired/individual masks, no-create, append creation, cleanup and exact Wire failures passed");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
