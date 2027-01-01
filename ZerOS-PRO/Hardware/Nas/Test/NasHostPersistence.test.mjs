import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { renameWindowsFile, syncHostDirectories, syncPrivateDirectory } from "../Server/nas-host-persistence.mjs";

const windows = process.platform === "win32";

test("host directory persistence and checked replacement use only the named entries", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "zeros-nas-persistence-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = await fs.mkdir(path.join(root, "卷 [fixture] $data"), { recursive: true });
  const source = path.join(directory, "source");
  const target = path.join(directory, "target");
  await fs.writeFile(target, "previous");
  assert.equal(await syncHostDirectories(root, directory), true);
  assert.equal(await syncPrivateDirectory(directory), true);
  assert.equal(await syncHostDirectories(path.join(root, "missing")), false);
  if (!windows) return;

  const junction = path.join(root, "junction");
  await fs.symlink(directory, junction, "junction");
  assert.equal(await syncHostDirectories(junction), false);
  assert.equal(await syncHostDirectories(directory, target), false);
  assert.equal(await renameWindowsFile(source, target, true), false);

  const previous = await fs.open(target, "r");
  try {
    await fs.writeFile(source, "first");
    assert.equal(await renameWindowsFile(source, target, false), false);
    assert.equal(await fs.readFile(source, "utf8"), "first");
    assert.equal(await renameWindowsFile(source, target, true), true);
    assert.equal(await fs.readFile(target, "utf8"), "first");
    assert.equal(await previous.readFile("utf8"), "previous");

    await fs.writeFile(source, "second");
    assert.equal(await renameWindowsFile(source, target, true), true);
    assert.equal(await syncHostDirectories(directory), true);
    assert.equal(await syncPrivateDirectory(root), true);
    assert.equal(await fs.readFile(target, "utf8"), "second");
    await assert.rejects(fs.stat(source), { code: "ENOENT" });
  } finally {
    await previous.close();
  }
});

test("Windows worker reuses its pipe and reaps unknown renames without replay", { skip: !windows }, () => {
  const moduleUrl = new URL("../Server/nas-host-persistence.mjs", import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import path from 'node:path';
    const workers = [];
    const spawn = childProcess.spawn;
    childProcess.spawn = (_file, _args, options) => {
      const plan = [['1', '0', 'stall'], ['1', 'exit'], ['1']][workers.length];
      assert.ok(plan, 'unexpected worker restart');
      const program = \`
        import { createInterface } from 'node:readline';
        const plan = \${JSON.stringify(plan)};
        const input = createInterface({ input: process.stdin });
        const newline = String.fromCharCode(10);
        process.stdout.write('R' + newline);
        let count = 0;
        for await (const line of input) {
          JSON.parse(line);
          const reply = plan[count++];
          if (reply === 'exit') process.exit(1);
          if (reply !== 'stall') process.stdout.write(reply + newline);
        }
      \`;
      const child = spawn(process.execPath, ['--input-type=module', '--eval', program], { ...options, stdio: ['pipe', 'pipe', 'inherit'] });
      const worker = { operations: [], reaped: false };
      workers.push(worker);
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = (message, callback) => {
        worker.operations.push(JSON.parse(message).operation);
        return write(message, callback);
      };
      worker.closed = new Promise(resolve => child.once('close', code => {
        worker.reaped = true;
        resolve(code);
      }));
      return child;
    };
    syncBuiltinESMExports();
    const { renameWindowsFile, syncHostDirectories, syncPrivateDirectory } = await import(${JSON.stringify(moduleUrl)});
    const source = path.resolve('synthetic-source');
    const target = path.resolve('synthetic-target');
    assert.equal(await syncHostDirectories(source), true);
    assert.equal(await renameWindowsFile(source, target, false), false);
    const timedOut = renameWindowsFile(source, target, true);
    const expiredInQueue = syncHostDirectories(source);
    const privateSync = syncPrivateDirectory(source);
    assert.equal(await timedOut, null);
    assert.equal(workers[0].reaped, true);
    assert.equal(await expiredInQueue, false);
    assert.equal(await privateSync, true);
    assert.deepEqual(workers[0].operations, ['sync', 'rename', 'rename']);
    assert.deepEqual(workers[1].operations, ['sync']);
    assert.equal(await renameWindowsFile(source, target, true), null);
    assert.equal(workers[1].reaped, true);
    assert.equal(await syncHostDirectories(source), true);
    assert.deepEqual(workers[2].operations, ['sync']);
    const idleWatchdog = setTimeout(() => assert.fail('idle worker did not close'), 7000);
    try { assert.equal(await workers[2].closed, 0); }
    finally { clearTimeout(idleWatchdog); }
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
    encoding: "utf8", timeout: 16000, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout + result.stderr, "");
});
