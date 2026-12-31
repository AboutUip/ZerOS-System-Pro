/* Execute both guest entry points against fragmented TCP deliveries and short writes. */
import process from "node:process";
import { Buffer } from "node:buffer";
import console from "node:console";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { guestTargets } from "./Build/Plan.mjs";
import { compileSources, resultFile, runGuestScenario } from "./curl-harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const lib = path.join(repo, "Compiler/ObrCompiler/lib/obr");
const compiler = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const memoryDir = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const work = path.join(repo, "dev/tmp", `network-tools-native-${String(process.pid)}`);
fs.mkdirSync(work, { recursive: true });

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const nativeFaultDetail = Run.Hardware.Cpu.nativeFaultDetail;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "network-tools-native-entry.ts",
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
const compile = (name, source) => {
  const input = path.join(work, `${name}.obr`);
  const output = path.join(work, name);
  fs.writeFileSync(input, source, "utf8");
  const result = spawnSync(compiler, [
    input, "--legacy", "-zap", "-slot", "0", "-I", memoryDir, "-o", output,
  ], { encoding: "utf8", timeout: 120000, windowsHide: true });
  assert.equal(result.status, 0, `${name}: ${result.stderr || result.stdout}`);
  const image = fs.readFileSync(output);
  assert.equal(image.subarray(0, 4).toString("ascii"), "ZNB1", `${name} uses the native executor`);
  return image;
};
const command = (name) => read(path.join(repo, "ZerOS-PRO/Resource/Bin", name + ".obr"));
const library = (name) => read(path.join(lib, name));
const getBody = s => s.replace(/^(?:#VERSION 2|#DYN|import [^;]+;).*$/gmu, "");
const bin = path.join(repo, "ZerOS-PRO/Resource/Bin");
const nic = path.join(repo, "Driver/Nic");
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

// wget now imports netlib dynamically. Exercise the real HTTP/TLS parser
// with the same short writes and segmented input as the original TCP fixture.
async function checkDownloads(tests) {
  const targets = guestTargets(repo);
  const wget = targets.find(t=>t.id === "bin/wget");
  const netlib = targets.find(t=>t.id === "lib/netlib");
  const input = path.join(work, "wget.obr");
  fs.writeFileSync(input, command("wget").replace(/^#DYN$/mu, ""));
  const sources = [...new Set([input, ...wget.sources.slice(1), ...netlib.sources])];
  const image = fs.readFileSync(compileSources(sources, path.join(work, "wget")));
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
  console.log(`wget: ${tests.length} native netlib cases passed`);
}

try {
  const headers = ["proc/proc", "proc/exit", "text/text"].map(n=>library(n+".mr"));
  for (const name of ["net","tcp","dns"]) headers.push(getBody(read(path.join(nic,name+".mr"))));
  fs.writeFileSync(path.join(work,"fixture.mr"), headers.join("\n"));
  for (const [name, tests] of Object.entries(cases)) {
    if (name === "wget") { await checkDownloads(tests); continue; }
    const calls = tests.map(({args}, i) => {
      const items = [name,...args];
      return [`if (get(0L) == ${i}L) {`, `array[string] args${i} = new array[string](${items.length});`,
        ...items.map((arg,j)=>`args${i}[${j}] = ${JSON.stringify(arg)};`), `return runCommand(args${i}); }`].join("\n");
    });
    const image = compile(name, ["#VERSION 2\nimport memory;\nimport fixture;",
      getBody(library("text/text.obr")), read(path.join(here,"fixtures/network-tools.obr")),
      getBody(read(path.join(bin,"lib/netcli.obr"))), getBody(command(name)).replace("deRfun main(", "deRfun runCommand("),
      "deRfun main(): int {",...calls,"return 99; }"].join("\n"));
    for (const [i,t] of tests.entries()) {
      const ram = Buffer.alloc(32*1024*1024);
      const header = (1<<24)+128;
      const word = n=>Number(ram.readBigInt64LE(header+n*8));
      const put = (n,v)=>ram.writeBigInt64LE(BigInt(v),header+n*8);
      ram.set(image);
      const wire = Buffer.from(t.wire ?? "");
      ram.set(wire,17<<20);
      put(0,i); put(1,wire.length); put(2,t.step ?? 8192); put(12,!!t.existing); put(13,!!t.writeFail); put(14,!!t.timedOut);
      const result = runNative(fresh(96n),{
        limitBit:BigInt(ram.length)*8n,
        load: bit=>ram[Number(bit/8n)] ?? 0,
        store:(bit,v)=>{ram[Number(bit/8n)] = v & 255;},
      },50_000_000);
      const label = name+" "+i+" "+t.args.join(" ");
      assert.equal(result.kind,"halt",label+" "+nativeFaultDetail?.());
      assert.equal(Number(result.state.reg[0]),t.status ?? 0,label);
      assert.deepEqual(ram.subarray(18<<20,(18<<20)+word(4)),Buffer.from(t.out ?? ""),label);
      const sent = ram.subarray(19<<20,(19<<20)+word(6));
      if(t.request) assert.ok(sent.toString().startsWith(t.request),label);
      if(t.port !== undefined) assert.equal(word(5),t.port,label);
      if(t.timeout) assert.equal(word(11),t.timeout,label);
      assert.equal(word(7),word(5)===0?0:1,label);
      assert.equal(ram.toString("utf8",(1<<24)+8192,(1<<24)+8192+word(8)),t.file ?? "",label);
      assert.equal(word(9),t.file?4:0,label);
      if(name==="nc"){
        assert.deepEqual(sent,Buffer.from(t.sent ?? []),label);
        assert.equal(word(10),t.sent?1:0,label);
      }
    }
    console.log(name+": "+tests.length+" native cases passed");
  }
} finally {
  fs.rmSync(work,{recursive:true,force:true});
}
