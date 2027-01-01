/* Command behavior on the shared ZCP3 executor; no host network. */
import assert from 'node:assert/strict';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { compileCommand, compileLibrary, compileNetlib, compileSources, includeDirs, makeScratch, removeScratch, repo, resultFile,
  runGuestScenario } from './curl-harness.mjs';
import { newProbeMemory, probeBase } from './fixtures/netlib-probe.mjs';

const work = makeScratch('network-tools-');
const binary = Buffer.from([0, 255, 1, 128, 42]);
const response = "HTTP/1.1 200 OK\r\n";
const url = "http://peer.test:8080/file?q=1#anchor";
const cli = ["-qO-", url];
const cases = {
  wget: [
    {args: cli, wire: Buffer.concat([Buffer.from(response+"Content-Length: 5\r\n\r\n"), binary]), out: binary, step: 1, port:8080, request: "GET /file?q=1", host:"peer.test:8080"},
    {args: cli, wire: response+"transfer-encoding: Chunked\r\n\r\n3;x=y\r\nabc\r\n2\r\nde\r\n0\r\nX: ok\r\n\r\n", step:2, out:"abcde"},
    {args: [url], wire: response+"\r\nabcdef", out:"abcdef", file:"file.1", existing:true},
    {args: ["-O","data","-T2","http://10.0.0.1/"], wire: response+"Content-Length: 3\r\n\r\nabcde", out:"abc", file:"data"},
    {args: ["-T2","-t1",...cli], wire:response+"Content-Length: 0\r\n\r\n", delayMs:2500, status:4, timeout:2000},
    {args: ["--spider",url], wire:response+"Content-Length: 25\r\n\r\n", request:"HEAD /file?q=1"},
    {args: ["-O","data",url], wire:"HTTP/1.1 404 Missing\r\n\r\n", status:8},
    {args: cli, wire:response+"Content-Length: 9\r\n\r\nabc", out:"abc", status:4},
    {args: cli, wire:response+"Content-Length: 3\r\nTransfer-Encoding: chunked\r\n\r\n", status:7},
    {args: cli, wire:response+"Transfer-Encoding: chunked\r\n\r\nZ\r\n", status:7},
    {args: cli, wire:response+"\r\nabc", writeFail:true, status:3},
    {args: ["https://server.test/x"], tlsIdentity:"wronghost", status:5, port:0},
    {args: ["http://test.local/\r\nBad"], status:2, port:0},
    {args: ["http://test.local:65536/"], status:2, port:0},
    {args: ["--timeout=0",url], status:2, port:0},
  ],
  nc: [
    {args:["-nw2","127.0.0.1","80"], wire:binary, out:binary, sent:[0,255], port:80, timeout:2000},
    {args:["-d","test.local","1234"], wire:binary, out:binary, port:1234},
    {args:["-ld","3210"], wire:"abc", out:"abc", port:-3210},
    {args:["--send-only","test.local","3210"], sent:[0,255], port:3210},
    {args:["-n","test.local","80"], status:1, port:0},
    {args:["test.local","0"], status:1, port:0},
    {args:["-d","test.local","80"], status:1, port:80, timedOut:true},
  ],
};

async function checkDownloads(tests) {
  const print = compileLibrary('obr.sys.print', [path.join(repo, 'Compiler/ObrCompiler/lib/obr/sys/print.obr')], work);
  const image = compileCommand('wget', work, { libraries: [print, compileNetlib(work)] });
  for (const [i, t] of tests.entries()) {
    const label = `wget ${i} ${t.args.join(" ")}`;
    const r = await runGuestScenario(image, {
      name: label, argv: ["wget", ...t.args], maxFileWrite: 3, maxStdoutWrite: t.writeFail ? 0 : 3,
      files: t.existing ? {"/file":"original"} : {},
      peer: { maxSegmentBytes:t.step ?? 1460, tlsIdentity:t.tlsIdentity ?? "valid",
        responder:()=>({raw:t.wire ?? "", delayMs:t.delayMs ?? 0}) },
    });
    assert.equal(r.status, t.status ?? 0, `${label}: ${r.stderrText}`);
    assert.deepEqual(t.file ? resultFile(r,"/"+t.file) : r.stdout, Buffer.from(t.out ?? ""), label);
    if (t.existing) assert.equal(resultFile(r,"/file").toString(),"original",label);
    if (t.port === 0) assert.equal(r.requests.length,0,label);
    if (t.port > 0) assert.equal(r.requests[0].port,t.port,label);
    if (t.host) assert.equal(r.requests[0].headers.host,t.host,label);
    if (t.request) assert.equal(`${r.requests[0].method} ${r.requests[0].target}`,t.request,label);
    if (t.timeout) assert.ok(r.elapsed >= t.timeout && r.elapsed < t.delayMs,label);
    assert.equal(r.guest.fds.size,3,label);
    assert.ok(![...r.files.keys()].some(file=>file.includes("/.wget-")),label);
  }
  console.log(`wget: ${tests.length} ZCP3 netlib cases passed`);
}

async function checkNc(tests) {
  copyFileSync(path.join(repo, 'Toolchain/fixtures/network-tools.obr'), path.join(work, 'network-tools.obr'));
  for (const module of ['net', 'tcp', 'netlib']) {
    copyFileSync(path.join(repo, `Driver/Nic/${module}.mr`), path.join(work, `${module}.mr`));
    writeFileSync(path.join(work, `${module}.manifest`), `module ${module}\nimpl network-tools.obr\n`);
  }
  const bytes = readFileSync(compileSources([path.join(repo, 'ZerOS-PRO/Resource/Bin/nc.obr')], path.join(work, 'nc.zbin'),
    { includeDirs: [work, ...includeDirs.filter(dir => dir !== path.join(repo, 'Driver/Nic'))] }));
  const print = compileLibrary('obr.sys.print', [path.join(repo, 'Compiler/ObrCompiler/lib/obr/sys/print.obr')], work);
  const image = { bytes, libraries: [print] };
  for (const [i, test] of tests.entries()) {
    const memory = newProbeMemory();
    const input = Buffer.from(test.wire ?? '');
    input.copy(memory, 1024);
    memory.writeBigInt64LE(BigInt(input.length), 8);
    memory.writeBigInt64LE(test.timedOut ? 1n : 0n, 112);
    const label = `nc ${i} ${test.args.join(' ')}`;
    const result = await runGuestScenario(image, { name: label, argv: ['nc', ...test.args],
      stdin: Buffer.from(test.sent ?? []), maxStdoutWrite: 3,
      mappings: [{ start: probeBase, memory, readable: true, writable: true, executable: false }],
    });
    const word = index => Number(memory.readBigInt64LE(index * 8));
    assert.equal(result.status, test.status ?? 0, label);
    assert.deepEqual(result.stdout, Buffer.from(test.out ?? ''), label);
    assert.deepEqual(memory.subarray(2048, 2048 + word(6)), Buffer.from(test.sent ?? []), label);
    assert.equal(word(5), test.port, label);
    assert.equal(word(7), test.port === 0 ? 0 : 1, label);
    if (test.timeout) assert.equal(word(11), test.timeout, label);
  }
  console.log(`nc: ${tests.length} ZCP3 CLI/TCP-boundary cases passed`);
}

try {
  await checkNc(cases.nc);
  await checkDownloads(cases.wget);
} finally {
  removeScratch(work);
}
