// A private Rust ZNC2 segment for browser integration tests. The responder
// receives actual HTTP requests decoded from guest Ethernet frames.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { build } from 'esbuild';
import { createWirePeer, defaultCaBundle, repo } from './curl-harness.mjs';
import { assertIsolated, root } from './terminal-browser.mjs';

export async function withGuestWire(responder, test) {
  assertIsolated();
  const nic = path.join(repo, 'ZerOS-PRO/Hardware/Nic');
  const exe = process.platform === 'win32' ? 'zeros-nic.exe' : 'zeros-nic';
  const server = ['x86_64-pc-windows-gnu/release', 'release', 'x86_64-unknown-linux-gnu/release']
    .map(dir => path.join(nic, 'Server/target', dir, exe)).find(f => fs.existsSync(f));
  assert.ok(server, 'Build zeros-nic first');
  const { outputFiles } = await build({
    stdin: { contents: 'export { ZerOS } from "./Bootstrap/NicWireSession";', resolveDir: nic },
    bundle: true, write: false, platform: 'node', format: 'esm',
  });
  const { ZerOS } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
  const socket = net.createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const network = path.join(root, 'etc/network.conf');
  const ca = path.join(root, 'etc/ssl/certs/ca-bundle.pem');
  const prev = fs.readFileSync(network);
  const trust = fs.existsSync(ca) ? fs.readFileSync(ca) : null;
  const peer = createWirePeer(responder ? { responder } : {});
  const proc = spawn(server, ['--addr', `127.0.0.1:${port}`, '--wire', 'virtual'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let link, pump, failure, stopped = false;
  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('virtual NIC startup timeout')), 10000);
      function ready(chunk) {
        if (chunk.toString().includes('ZNC2 NIC')) { clearTimeout(timeout); resolve(); }
      }
      proc.stdout.on('data', ready);
      proc.stderr.on('data', ready);
      proc.once('error', reject);
      proc.once('exit', code => { clearTimeout(timeout); reject(new Error(`virtual NIC exited: ${code}`)); });
    });
    link = new ZerOS.Hardware.Nic.NicWireSession(`ws://127.0.0.1:${port}/nic2?wire=virtual`, {
      endpoint: 2n, generation: 1n, frameBytes: 1048576n, batchBytes: 16777216n, packets: 1024n, rxQueues: 8n, txQueues: 8n,
    }, { timeoutMs: 10000 });
    await link.open();
    pump = (async () => {
      while (!stopped) {
        const frames = peer.drain();
        if (frames.length) assert.equal((await link.sendFrames(frames)).status, 0);
        const incoming = await link.receive(8192, 2);
        if (incoming.status === 0) for (const frame of incoming.frames ?? []) peer.accept(frame);
        else assert.equal(incoming.status, 7);
      }
    })().catch(error => { if (!stopped) failure = error; });
    fs.writeFileSync(network, 'wire=virtual\nmac=02:00:00:00:00:01\nip=dhcp\n');
    fs.mkdirSync(path.dirname(ca), { recursive: true });
    // Exercise trust lookup after the shipped root store, not just a lone CA.
    fs.writeFileSync(ca, Buffer.concat([fs.readFileSync(path.join(root,'etc/ssl/ca-bundle.pem')), Buffer.from('\n'), defaultCaBundle()]));
    await test(port, peer);
    if (failure) throw failure;
  } finally {
    stopped = true;
    link?.close();
    if (proc.exitCode === null) proc.kill();
    await pump;
    fs.writeFileSync(network, prev);
    if (trust) fs.writeFileSync(ca, trust);
    else fs.rmSync(ca, { force: true });
  }
}
