import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

export async function withRustWire(repo, work, exercise) {
  const nic = path.join(repo, 'ZerOS-PRO/Hardware/Nic');
  const exe = process.platform === 'win32' ? 'zeros-nic.exe' : 'zeros-nic';
  const binary = process.env.ZEROS_NIC_TEST_BIN ?? ['x86_64-pc-windows-gnu/release', 'x86_64-unknown-linux-gnu/release', 'release']
    .map(dir => path.join(nic, 'Server/target', dir, exe)).find(file => fs.existsSync(file));
  assert.ok(binary, 'Build zeros-nic or set ZEROS_NIC_TEST_BIN to the local test binary');
  const { outputFiles } = await build({ stdin: { contents: 'export { ZerOS } from "./Bootstrap/NicWireSession";', resolveDir: nic },
    bundle: true, write: false, format: 'esm', platform: 'node' });
  const bundle = path.join(work, 'rust-wire.mjs');
  fs.writeFileSync(bundle, outputFiles[0].contents);
  const { ZerOS } = await import(pathToFileURL(bundle));
  const { NicWireSession } = ZerOS.Hardware.Nic;
  const child = spawn(path.resolve(binary), ['--addr', '127.0.0.1:0', '--wire', 'virtual'], {
    cwd: work, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  // Consume rejection even if spawn fails before startup installs its listeners.
  closed.catch(() => {});
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  };
  const sessions = new Set();
  let startup;
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  try {
    const address = await new Promise((resolve, reject) => {
      startup = setTimeout(() => reject(new Error(`zeros-nic startup timed out: ${stdout}${stderr}`)), 10000);
      child.stdout.on('data', chunk => {
        stdout += chunk;
        const match = /ZNC2 NIC (ws:\/\/127\.0\.0\.1:[1-9]\d*\/nic2)(?=\r?\n)/.exec(stdout);
        if (match) resolve(match[1]);
      });
      child.once('error', reject);
      child.once('exit', status => reject(new Error(`zeros-nic exited ${status}: ${stderr}`)));
    });
    clearTimeout(startup);
    await exercise(async (endpoint, wire = 'virtual') => {
      assert.ok(wire === 'virtual' || wire === 'loopback');
      const session = new NicWireSession(`${address}?wire=${wire}`, {
        endpoint, generation: 1n, frameBytes: 1048576n, batchBytes: 16777216n, packets: 1024n, rxQueues: 1n, txQueues: 1n,
      }, { timeoutMs: 10000 });
      sessions.add(session);
      try { await session.open(); }
      catch (error) { throw new Error(`Rust endpoint ${endpoint} at ${address}: ${stdout}${stderr}`, { cause: error }); }
      return session;
    }, Number(new URL(address).port), { address, stop });
  } finally {
    clearTimeout(startup);
    for (const session of sessions) session.close();
    await Promise.race([stop().catch(() => {}), delay(2000, undefined, { ref: false })]);
  }
}
