import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createWirePeer, defaultCaBundle, makeScratch, obrc, removeScratch, repo } from '../curl-harness.mjs';
import { assertIsolated, configureConsoles, withBrowser } from '../terminal-browser.mjs';
import { withRustWire } from './netlib-rust-wire.mjs';
import { wgetBrowserShell } from './wget-browser-shell.mjs';
import { helloCommand, linkDiagnostics } from './wget-browser-link.mjs';
import { checkGuestConfig, compileConfigProbe } from './wget-browser-config.mjs';

const pattern = length => Buffer.from(Array.from({ length }, (_, index) => index & 255));
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

function assertLocalPath(root, relative) {
  let current = root;
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    if (!fs.lstatSync(current, { throwIfNoEntry: false })) break;
    assert.equal(fs.realpathSync(current), current, `refusing a linked browser fixture path: ${current}`);
  }
}

export async function runWgetBrowser(flags) {
  const prepared = flags.includes('--prepared') || flags.includes('--installed');
  assert.ok(!prepared || process.env.CURL_BROWSER_WORKDIR, 'set CURL_BROWSER_WORKDIR to an isolated prepared image');
  const work = prepared ? fs.realpathSync(process.env.CURL_BROWSER_WORKDIR) : makeScratch('wget-browser-');
  const root = path.join(work, 'Root');
  try {
    if (!prepared) {
      fs.mkdirSync(root);
      fs.writeFileSync(path.join(work, '.isolated-terminal-root'), root, { flag: 'wx' });
      assertIsolated(work);
      execFileSync(process.execPath, [path.join(repo, 'ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs'),
        '--root', root, '--incremental', '--cache-dir', path.join(work, 'build-cache')], {
        cwd: work, stdio: 'inherit', windowsHide: true, env: { ...process.env, OBRC: obrc, ZEROS_ZBIN_OBRC: obrc },
      });
    }
    assertIsolated(work);
    for (const name of ['etc/init.conf', 'etc/network.conf', 'etc/ssl/certs/ca-bundle.pem', 'temp/test']) assertLocalPath(root, name);
    configureConsoles(false, work);
    fs.writeFileSync(path.join(root, 'etc/network.conf'), 'wire=virtual\nmac=02:00:00:00:00:01\nip=dhcp\n');
    const ca = path.join(root, 'etc/ssl/certs/ca-bundle.pem');
    fs.mkdirSync(path.dirname(ca), { recursive: true });
    fs.writeFileSync(ca, defaultCaBundle());
    const parent = path.join(root, 'temp/test');
    fs.mkdirSync(parent, { recursive: true });
    const folder = fs.mkdtempSync(path.join(parent, 'wget-'));
    const guestDir = `/temp/test/${path.basename(folder)}`;
    compileConfigProbe(folder);

    await withRustWire(repo, work, async (open, port) => {
      const remote = await open(2n);
      const peer = createWirePeer();
      let active = true;
      const debug = flags.includes('--debug-link');
      const diagnostics = linkDiagnostics(peer, debug);
      let peerError;
      let config;
      let pump;
      const pumpPeer = async () => {
        while (active) {
          const frames = peer.drain();
          diagnostics.events();
          if (frames.length) {
            const sent = await remote.sendFramesQueue(1n, frames);
            assert.equal(sent.status, 0);
            assert.equal(sent.sent, BigInt(frames.length));
            diagnostics.sent(frames.length, frames);
          }
          const incoming = await remote.receiveQueue(1n, 8192, 2);
          diagnostics.receive(incoming);
          if (incoming.status === 0) for (const frame of incoming.frames ?? []) peer.accept(frame);
          else assert.equal(incoming.status, 7);
        }
      };
      try {
        await withBrowser(async browser => {
          const { wait, key } = browser;
          const timeout = flags.includes('--throughput') ? 480000 : 120000;
          const shell = wgetBrowserShell(browser, folder, guestDir, timeout, diagnostics);
          const { run, start } = shell;
          const capture = { capture: true };
          const bytes = name => fs.readFileSync(path.join(folder, name));
          const http = 'http://peer.test';
          const https = 'https://server.test';
          assert.match(await run('wget --version', 0, capture), /HTTPS/u);
          // The version check is a shell/process control, not a network probe.
          // Start the unchanged receive pump before the first network command.
          pump = pumpPeer().catch(() => {
            if (active) { diagnostics.pumpFailed(); peerError = diagnostics.failure(); }
          });
          try {
            if (flags.includes('--throughput')) {
              for (const [origin, name, length] of [[http, 'large', 1048577], [https, 'secure', 524289]]) {
                const transfer = await start(`wget -t1 -O ${guestDir}/${name} ${quote(`${origin}/big?size=${length}`)}`, { observe: true });
                await transfer.visible(output => /\d+ \/ \d+ bytes/u.test(output));
                await transfer.finish();
                assert.deepEqual(bytes(name), pattern(length));
              }
            }
            assert.equal(await run(helloCommand(debug), 0, capture), 'hello world');
          } catch (error) {
            config = await checkGuestConfig(shell, guestDir);
            throw error;
          }
          config = await checkGuestConfig(shell, guestDir);
          assert.equal(config.catExit, 0, 'guest cat must read the isolated configuration');
          assert.equal(config.stage, 0, 'guest ZBIN must load the expected configuration');
          assert.ok(peer.events.some(event => event.peer === 'dhcp-ack'));
          assert.ok(peer.events.some(event => event.peer === 'dns'));
          await run(`wget -t1 -P ${guestDir} ${http}/echo/saved`);
          assert.equal(bytes('saved').toString(), 'GET /echo/saved\n');
          await run(`wget -nv -t1 -P ${guestDir} 'http://peer.test:8080/echo/saved?second'`);
          assert.equal(bytes('saved.1').toString(), 'GET /echo/saved?second\n');
          assert.equal(peer.requests.at(-1).headers.host, 'peer.test:8080');
          await run(`wget --spider ${http}/hello`);
          assert.equal(peer.requests.at(-1).method, 'HEAD');
          await run(`wget -t1 -O ${guestDir}/data ${quote(`${http}/redirect/302?to=/chunked`)}`);
          assert.equal(bytes('data').toString(), 'hello chunked world\n');
          const longTarget = `/echo/${'segment/'.repeat(175)}file?x=one&y=two`;
          assert.equal(await run(`wget -qO- -t1 ${quote(`${http}${longTarget}`)}`, 0, capture), `GET ${longTarget}`);
          const longRedirect = `${http}/redirect/302?to=${encodeURIComponent(longTarget)}`;
          assert.equal(await run(`wget -qO- -t1 ${quote(longRedirect)}`, 0, capture), `GET ${longTarget}`);
          assert.equal(await run(`wget -qO- -t1 ${quote(`${http}/echo/中 a`)}`, 0, capture), 'GET /echo/%E4%B8%AD%20a');
          await run(`wget -t1 -O ${guestDir}/data ${http}/status/404`, 8);
          assert.equal(bytes('data').toString(), 'hello chunked world\n');
          await run(`wget -t1 -P ${guestDir}/sub '${http}/big?size=65537'`);
          assert.deepEqual(bytes('sub/big'), pattern(65537));
          const range = Buffer.from(Array.from({ length: 1024 }, (_, i) => 65 + i % 26));
          fs.writeFileSync(path.join(folder, 'range'), range.subarray(0, 75));
          await run(`wget -ct1 -P ${guestDir} ${http}/range`);
          assert.deepEqual(bytes('range'), range);
          assert.equal(peer.requests.at(-1).headers.range, 'bytes=75-');
          await run(`wget -t1 -O ${guestDir}/data ${https}/hello`);
          assert.equal(bytes('data').toString(), 'hello world\n');
          assert.equal(peer.requests.at(-1).tls, true);
          await run(`wget -t1 -O ${guestDir}/data https://wrong.test/hello`, 5);
          assert.equal(bytes('data').toString(), 'hello world\n');

          if (flags.includes('--large')) {
            const parts = () => fs.readdirSync(folder).filter(name => name.startsWith('.wget-'));
            const clean = () => {
              assert.deepEqual(parts(), []);
              assert.equal(bytes('data').toString(), 'hello world\n');
            };
            const backgroundUrl = `${http}/slow?ms=20000&case=background`;
            await run(`wget -qt1 -O /dev/null ${quote(backgroundUrl)}`, 0, { background: true });
            await wait(() => peer.requests.some(request => request.target === '/slow?ms=20000&case=background'), 15000);
            assert.equal(await run('echo other-task-alive', 0, capture), 'other-task-alive');
            const foreground = await start('fg', { observe: true });
            // The shell prints the job only after transferring the foreground terminal.
            await foreground.visible(output => output.replaceAll('\n', '').includes('wget -qt1 -O /dev/null'));
            await key('c', 'KeyC', 2);
            await foreground.finish(130, 5000);
            for (const [url, minimum] of [[`${http}/big?size=4194304`, 65536],
              [`${https}/big?size=4194304`, 32768], [`${http}/slow-body?ms=8000`, 0]]) {
              const transfer = await start(`wget -t1 -O ${guestDir}/data ${quote(url)}`);
              await wait(() => parts().some(name => fs.statSync(path.join(folder, name), { throwIfNoEntry: false })?.size >= minimum), 120000);
              if (minimum === 0) await delay(350);
              await key('c', 'KeyC', 2);
              await transfer.finish(130, 5000);
              clean();
            }
            await run(`wget -t1 -O ${guestDir}/slow '${http}/slow-body?ms=1500'`);
            assert.equal(bytes('slow').toString(), 'hello\n');
            await run(`wget -t1 -O ${guestDir}/data --read-timeout=1 '${http}/slow-body?ms=5000'`, 4);
            clean();
          }
          assert.ok(!fs.readdirSync(folder, { recursive: true }).some(name => name.includes('.wget-')));
        }, { workspace: work, software: true, isolatedPorts: true, nicPort: port, sensitive: true });
        if (peerError) throw peerError;
      } catch {
        throw peerError ?? diagnostics.failure(config);
      } finally {
        active = false;
        remote.close();
        await pump;
      }
    });
    console.log('wget-guest: real guest / NAS / Rust virtual NIC checks passed');
  } finally {
    if (!prepared) removeScratch(work);
  }
}
