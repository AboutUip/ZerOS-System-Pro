"use strict";

// 只读语料，不调用 obrc、不启动虚拟机。冷启动和热查询分开，往返计时包含线程消息复制。
const path = require("node:path");
const fs = require("node:fs");
const { performance } = require("node:perf_hooks");
const { Worker } = require("node:worker_threads");
const { once } = require("node:events");
const { Source } = require("../src/scan");
const { analyze } = require("../src/model");
const root = path.resolve(__dirname, "../../..");
const files = [];
function visit(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (/^(?:node_modules|build|build-lib|Root|target|out|work|\.cache|\.git)$/.test(entry.name)) continue;
    const name = path.join(dir, entry.name);
    if (entry.isDirectory()) visit(name);
    else if (entry.isFile() && /\.(obr|mr)$/i.test(name) && !/^bad-/.test(entry.name)) files.push(name);
  }
}
for (const dir of ["Compiler/ObrCompiler", "ZerOS-PRO", "Driver"]) visit(path.join(root, dir));
const headers = files.filter(f => /\.mr$/i.test(f));
let issues = 0, bytes = 0;
const begin = performance.now();
for (const file of files) {
  const text = fs.readFileSync(file, "utf8");
  const model = analyze(new Source(file, text));
  bytes += Buffer.byteLength(text);
  if (model.issues.length) {
    if (issues < 10) console.log(path.relative(root, file), model.issues[0]);
    issues++;
  }
}
console.log({ files: files.length, headers: headers.length, bytes, filesWithStructuralIssues: issues, sweepMs: Math.round(performance.now() - begin) });
async function run() {
  const worker = new Worker(path.resolve(__dirname, "../src/worker.js"));
  try {
    await once(worker, "online");
    const file = path.join(root, "ZerOS-PRO/Resource/App/sh/Run/run.obr");
    const text = fs.readFileSync(file, "utf8");
    const lines = text.split(/\r?\n/);
    const line = lines.findIndex(s => /obr::proc::\w+\(/.test(s));
    if (line < 0) throw new Error("benchmark needs a real proc call");
    const col = lines[line].indexOf("obr::proc::") + "obr::proc::".length;
    let version = 1, id = 0;
    const send = (action, args) => worker.postMessage({ action, file, root, version, ...args });
    async function timed(action, args) {
      const start = performance.now();
      send(action, { id: ++id, line, col, ...args });
      const [response] = await once(worker, "message");
      if (response.error || !response.data || (action !== "diagnostics" && !response.data.length)) {
        throw new Error(`${action}: ${response.error || "empty response"}`);
      }
      return performance.now() - start;
    }
    const start = performance.now();
    send("configure", { files: headers, includes: [] });
    send("open", { text });
    await timed("complete");
    console.log({ file: path.relative(root, file), lines: lines.length, coldMs: +(performance.now() - start).toFixed(2) });
    for (const action of ["complete", "hover", "tokens", "diagnostics"]) {
      const times = [];
      for (let i = 0; i < 110; i++) {
        const t = performance.now();
        if (action === "diagnostics") {
          version++;
          const character = lines[line].length;
          send("edit", { changes: [{ start: { line, character }, end: { line, character: character + (i % 2) }, text: i % 2 ? "" : " " }] });
        }
        await timed(action, { col: action === "hover" ? col + 1 : col, end: line + 49 });
        if (i >= 10) times.push(performance.now() - t);
      }
      times.sort((a, b) => a - b);
      console.log(`${action}: n=${times.length} p50=${times[49].toFixed(2)}ms p95=${times[94].toFixed(2)}ms`);
    }
  } finally { await worker.terminate(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
