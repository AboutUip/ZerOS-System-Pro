/**
 * ZTrace Perf — target image / debug map 支持。
 *
 * 只读：
 * - 从 Guest 根读取目标二进制，解析 ZPB1/ZNB1 头部；
 * - 可选地用 obrc -debug -zap 在临时目录重建同一目标，校验 SHA-256 后解析 .debug/.zap；
 * - 不写 Root，不修改产品二进制。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
export { PROTOCOL_SOURCE_IDENTITY as protocolSourceIdentity } from "./protocol-constants.generated.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, "../../..");
export const GUEST_ROOT = path.join(REPO_ROOT, "ZerOS-PRO/Hardware/Nas/Root");

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function readU16(buf, at) {
  return at + 2 <= buf.length ? buf.readUInt16LE(at) : null;
}

function readU32(buf, at) {
  return at + 4 <= buf.length ? buf.readUInt32LE(at) : null;
}

/**
 * 解析 ZPB1/ZNB1 头部。只返回能从字节直接确认的字段。
 */
export function parseImageBuffer(bytes, file = "") {
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
  const magic = bytes.length >= 4 ? bytes.subarray(0, 4).toString("latin1") : "";
  const base = { file, bytes: bytes.length, magic };
  if (magic === "ZPB1") {
    const version = readU16(bytes, 4);
    const flags = readU16(bytes, 6);
    const instructions = readU32(bytes, 8);
    let codeBytes = null;
    let footerAt = null;
    if (version === 3) {
      codeBytes = readU32(bytes, 12);
      if (codeBytes !== null) footerAt = 16 + codeBytes;
    } else if (version === 1) {
      codeBytes = Math.max(0, bytes.length - 12);
      footerAt = null;
    }
    let shared = null;
    let exports = null;
    let imports = null;
    let relocations = null;
    if (footerAt !== null && footerAt + 16 <= bytes.length) {
      shared = readU16(bytes, footerAt);
      exports = readU32(bytes, footerAt + 4);
      imports = readU32(bytes, footerAt + 8);
      relocations = readU32(bytes, footerAt + 12);
    }
    return {
      ...base,
      kind: "ZPB1",
      mode: "interpreter",
      version,
      flags,
      instructions,
      codeBytes,
      exports,
      imports,
      relocations,
      shared: shared === 2,
      linked: version === 3,
    };
  }
  if (magic === "ZNB1") {
    const version = readU16(bytes, 4);
    const flags = readU16(bytes, 6);
    const codeBytes = readU32(bytes, 8);
    return {
      ...base,
      kind: "ZNB1",
      mode: "native",
      version,
      flags,
      codeBytes,
      instructions: null,
      exports: null,
      imports: null,
      relocations: null,
      shared: null,
      linked: null,
    };
  }
  return {
    ...base,
    kind: magic || "unknown",
    mode: "unknown",
    version: null,
    flags: null,
    instructions: null,
    codeBytes: null,
    exports: null,
    imports: null,
    relocations: null,
    shared: null,
    linked: null,
  };
}

export function parseImageFile(file) {
  const bytes = fs.readFileSync(file);
  return parseImageBuffer(bytes, file);
}

function normalizeGuestPath(input) {
  let guest = String(input ?? "").trim().replace(/\\/g, "/");
  if (guest.length === 0) throw new Error("--program 不能为空");
  if (!guest.startsWith("/")) {
    if (guest.startsWith("bin/") || guest.startsWith("app/") || guest.startsWith("os/")) {
      guest = `/${guest}`;
    } else {
      guest = `/bin/${guest}`;
    }
  }
  const parts = [];
  for (const part of guest.split("/")) {
    if (part.length === 0 || part === ".") continue;
    if (part === "..") throw new Error(`--program 不能包含 ..：${guest}`);
    parts.push(part);
  }
  return `/${parts.join("/")}`;
}

function guestToHost(guest) {
  const host = path.join(GUEST_ROOT, ...guest.replace(/^\/+/, "").split("/"));
  const rel = path.relative(GUEST_ROOT, host);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`--program 超出 Guest 根：${guest}`);
  }
  return host;
}

function targetIdOf(guest) {
  if (guest === "/os/sh") return "os/sh";
  if (guest.startsWith("/bin/")) return `bin/${guest.slice(5)}`;
  if (guest.startsWith("/app/")) return `app/${guest.slice(5)}`;
  return null;
}

/**
 * 解析程序路径并读取静态信息。resolveProgram 不编译，不写文件。
 */
export function resolveProgram(input) {
  const guest = normalizeGuestPath(input);
  const host = guestToHost(guest);
  if (!fs.existsSync(host)) {
    throw new Error(`目标不存在：${guest}（宿主 ${host}）`);
  }
  const stat = fs.statSync(host);
  if (!stat.isFile()) throw new Error(`目标不是文件：${guest}`);
  const image = parseImageFile(host);
  return {
    guest,
    host,
    targetId: targetIdOf(guest),
    image,
    source: guessSource(guest),
  };
}

function guessSource(guest) {
  if (guest.startsWith("/bin/")) {
    const file = path.join(REPO_ROOT, "ZerOS-PRO/Resource/Bin", `${guest.slice(5)}.obr`);
    return fs.existsSync(file) ? file : null;
  }
  if (guest === "/os/sh") return path.join(REPO_ROOT, "ZerOS-PRO/Resource/App/sh");
  if (guest.startsWith("/app/")) return path.join(REPO_ROOT, "ZerOS-PRO/Resource/App", guest.slice(5));
  return null;
}

/**
 * 解析 .debug 对照表。type 由表头决定：obr-debug 1 / 2。
 * 返回按 key 排序的 entries 和按 function 聚合的静态规模。
 */
export function parseDebugMap(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const header = lines[0] ?? "";
  const type = header.includes("obr-debug 2") ? 2 : (header.includes("obr-debug 1") ? 1 : 0);
  const entries = [];
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.length === 0) continue;
    const parts = line.split("\t");
    if (parts.length < 4) continue;
    const key = Number(parts[0]);
    if (!Number.isSafeInteger(key)) continue;
    entries.push({
      key,
      file: parts[1] || "",
      line: Number(parts[2]) || 0,
      function: parts[3] || "",
    });
  }
  entries.sort((left, right) => left.key - right.key);
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  const functions = new Map();
  for (const entry of entries) {
    const name = entry.function || entry.file || "(unknown)";
    const current = functions.get(name) ?? { name, instructions: 0, files: new Set() };
    current.instructions += 1;
    if (entry.file) current.files.add(entry.file);
    functions.set(name, current);
  }
  return { type, entries, byKey, functions };
}

/**
 * 解析 .zap 文本，统计助记符。标签行不算指令。
 */
export function parseZap(text) {
  const opcodes = new Map();
  let instructions = 0;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.endsWith(":")) continue;
    const token = line.split(/\s+/)[0];
    if (!token || !/^[A-Za-z_][A-Za-z0-9_.]*$/.test(token)) continue;
    opcodes.set(token, (opcodes.get(token) ?? 0) + 1);
    instructions += 1;
  }
  return { instructions, opcodes };
}

function lookupEntry(map, key, kind) {
  if (map.byKey.has(key)) return map.byKey.get(key);
  if (map.entries.length === 0) return null;
  /* ZAP 的 key 是指令号；原生是位地址。缺一条时取不大于 key 的最近一条，
     只用于采样归属，报告会标注这是区间近似。 */
  let low = 0;
  let high = map.entries.length - 1;
  let found = null;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const entry = map.entries[middle];
    if (entry.key <= key) {
      found = entry;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

/**
 * 把 Insn.A0 映射到函数/源行。
 * ZPB1 是指令号；ZNB1 的 A0 是相对装入基址的八位组偏移，先试 *8。
 */
export function mapSample(map, pc, mode) {
  if (!map) return null;
  if (mode === "native") {
    return lookupEntry(map, pc * 8, "native") ?? lookupEntry(map, pc, "native");
  }
  return lookupEntry(map, pc, "zap");
}

function compilerPath() {
  const name = process.platform === "win32" ? "obrc.exe" : "obrc";
  return path.join(REPO_ROOT, "Compiler/ObrCompiler", name);
}

async function loadTargets() {
  const module = await import(pathToFileURL(path.join(REPO_ROOT, "Toolchain/Build/Plan.mjs")).href);
  return module.guestTargets(REPO_ROOT, { debugMaps: false });
}

/**
 * 用 build-guest 的同一组 sources/flags 在临时目录重建目标，校验哈希，
 * 然后读取 .debug/.zap。失败时返回 status，不抛出，让报告可以降级。
 */
export async function buildDebugMap(program, { timeoutMs = 120000 } = {}) {
  if (!program?.targetId) return { status: "no-target-id" };
  const compiler = compilerPath();
  if (!fs.existsSync(compiler)) return { status: "compiler-missing", compiler };
  let targets;
  try {
    targets = await loadTargets();
  } catch (error) {
    return { status: "build-plan-error", message: String(error?.message ?? error) };
  }
  const target = targets.find((item) => item.id === program.targetId);
  if (!target) return { status: "target-missing", targetId: program.targetId };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-ztrace-perf-map-"));
  const output = path.join(dir, "image");
  try {
    const args = [...target.sources, ...target.flags, "-debug", "-zap", "-o", output];
    const result = spawnSync(compiler, args, {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    if (result.error) {
      return { status: "compile-error", message: String(result.error.message ?? result.error) };
    }
    if (result.status !== 0) {
      return {
        status: "compile-failed",
        exitCode: result.status,
        stderr: String(result.stderr ?? "").slice(-4000),
      };
    }
    if (!fs.existsSync(output)) return { status: "compile-no-output" };
    const built = fs.readFileSync(output);
    const actual = fs.readFileSync(program.host);
    const builtHash = sha256(built);
    const actualHash = sha256(actual);
    if (builtHash !== actualHash) {
      return {
        status: "hash-mismatch",
        builtHash,
        actualHash,
        builtBytes: built.length,
        actualBytes: actual.length,
      };
    }
    const debugPath = `${output}.debug`;
    const zapPath = `${output}.zap`;
    const debugText = fs.existsSync(debugPath) ? fs.readFileSync(debugPath, "utf8") : null;
    const zapText = fs.existsSync(zapPath) ? fs.readFileSync(zapPath, "utf8") : null;
    return {
      status: "ok",
      verified: true,
      compiler,
      targetId: target.id,
      hash: actualHash,
      debug: debugText === null ? null : parseDebugMap(debugText),
      zap: zapText === null ? null : parseZap(zapText),
      debugBytes: debugText === null ? 0 : Buffer.byteLength(debugText),
      zapBytes: zapText === null ? 0 : Buffer.byteLength(zapText),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 读取显式 --map；没有二进制哈希校验，报告必须标注 verified:false。
 */
export function loadDebugMap(file) {
  if (!fs.existsSync(file)) throw new Error(`--map 不存在：${file}`);
  return {
    status: "ok",
    verified: false,
    path: file,
    debug: parseDebugMap(fs.readFileSync(file, "utf8")),
  };
}

export function imageBrief(image) {
  return {
    kind: image.kind,
    mode: image.mode,
    bytes: image.bytes,
    instructions: image.instructions,
    codeBytes: image.codeBytes,
    exports: image.exports,
    imports: image.imports,
    relocations: image.relocations,
    linked: image.linked,
    shared: image.shared,
  };
}
