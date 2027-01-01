/* Read-only ZBIN image statistics and verified ZCP3 source mapping. */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { GUEST_ROOT, REPO_ROOT } from "./ztrace-guest.mjs";

export { PROTOCOL_SOURCE_IDENTITY as protocolSourceIdentity } from "./protocol-constants.generated.mjs";
export { GUEST_ROOT, REPO_ROOT };
const require = createRequire(import.meta.url);
export const zbinView = require("../../ObrLanguageTools/codecs/zbinView.js");
export const debugCodec = require("../../ObrLanguageTools/codecs/debugSidecar.js");
export const INSTRUCTION_BYTES = 16n;
const ADDRESS_LIMIT = 1n << 64n;

export function parseImageBuffer(bytes, file = "") {
  const buffer = Buffer.from(bytes);
  const zbin = zbinView.parseZbin(buffer);
  const code = zbin.code?.data;
  const codeBytes = code?.length ?? 0;
  const width = Number(INSTRUCTION_BYTES);
  const opcodes = Object.create(null);
  for (let offset = 0; offset < codeBytes; offset += width) {
    const { name } = zbinView.decodeZcp3Instruction(code, offset);
    opcodes[name] = (opcodes[name] ?? 0) + 1;
  }
  return {
    file, bytes: buffer.length, magic: "ZBIN", kind: "ZBIN", mode: "ZCP3",
    imageKind: zbin.kindName, version: zbin.formatVersion,
    flags: zbin.flags, instructions: codeBytes / width, codeBytes, opcodes,
    exports: zbin.symbols.filter(({ bindingName }) => bindingName === "export").length,
    imports: zbin.symbols.filter(({ bindingName }) => bindingName === "import").length,
    relocations: zbin.relocations.length,
    shared: zbin.kindName === "shared", linked: ["executable", "shared", "driver"].includes(zbin.kindName),
    zbin,
  };
}

export function parseImageFile(file) {
  return parseImageBuffer(fs.readFileSync(file), file);
}

function normalizeGuestPath(input) {
  let guest = String(input ?? "").trim().replace(/\\/g, "/");
  if (!guest) throw new Error("--program 不能为空");
  if (!guest.startsWith("/")) guest = /^(bin|app|os)\//.test(guest) ? `/${guest}` : `/bin/${guest}`;
  const parts = guest.split("/").filter((part) => part && part !== ".");
  if (parts.some((part) => part === ".." || part.includes(":"))) {
    throw new Error(`--program 超出 Guest 根：${guest}`);
  }
  if (parts.length < 2 || !["bin", "app", "os", "lib"].includes(parts[0])) throw new Error("Expected a guest program in /bin, /app, /os or /lib");
  return `/${parts.join("/")}`;
}

export function resolveProgram(input, guestRoot = GUEST_ROOT) {
  const guest = normalizeGuestPath(input);
  const host = path.join(guestRoot, guest.slice(1));
  if (!fs.existsSync(host)) throw new Error(`目标不存在：${guest}（宿主 ${host}）`);
  const real = fs.realpathSync(host);
  const relative = path.relative(fs.realpathSync(guestRoot), real);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`--program 超出 Guest 根：${guest}`);
  }
  if (path.relative(host, real)) throw new Error(`Guest program must not resolve through a link: ${guest}`);
  if (!fs.statSync(real).isFile()) throw new Error(`目标不是文件：${guest}`);
  const image = parseImageFile(real);
  if (image.imageKind !== "executable") throw new Error(`${guest} is ZBIN ${image.imageKind}, expected executable`);
  const targetId = /^\/(bin|app)\//.test(guest) || guest === "/os/sh" ? guest.slice(1) : null;
  const source = guest.startsWith("/bin/")
    ? path.join(REPO_ROOT, "ZerOS-PRO/Resource/Bin", `${guest.slice(5)}.obr`)
    : guest === "/os/sh" || guest.startsWith("/app/")
      ? path.join(REPO_ROOT, "ZerOS-PRO/Resource/App", guest === "/os/sh" ? "sh" : guest.slice(5))
      : null;
  return { guest, host, targetId, image, source: source && fs.existsSync(source) ? source : null };
}

export function parsePc(value) {
  if (typeof value === "number" && !Number.isSafeInteger(value)) throw new Error(`Invalid PC: ${value}`);
  if (!/^(?:0x[\da-f]+|\d+)$/i.test(String(value))) throw new Error(`Invalid PC: ${value}`);
  const pc = BigInt(value);
  if (pc >= ADDRESS_LIMIT) throw new Error(`PC outside u64: ${value}`);
  return pc;
}

export function parseCodeBase(value) {
  const base = parsePc(value);
  if (base % INSTRUCTION_BYTES !== 0n) throw new Error(`CODE base is not ${INSTRUCTION_BYTES}-byte aligned: ${value}`);
  return base;
}

export function parseDebugMap(bytes) {
  return debugCodec.parseZbinDebug(bytes);
}

/* A sidecar PC is basePc+codeOffset; a runtime PC is loaded CODE base+codeOffset. */
export function mapSample(map, pc, codeBase = map?.basePc) {
  if (!map) return null;
  const runtimeBase = parseCodeBase(codeBase);
  if (runtimeBase + BigInt(map.codeBytes) > ADDRESS_LIMIT) throw new Error("Loaded CODE range exceeds u64");
  const offset = parsePc(pc) - runtimeBase;
  if (offset < 0n || offset >= BigInt(map.codeBytes) || offset % INSTRUCTION_BYTES !== 0n) return null;
  return zbinView.findDebugEntryAtPc(map, BigInt(map.basePc) + offset);
}

export function loadDebugMap(file, image) {
  const bytes = fs.readFileSync(file);
  const debug = image ? zbinView.validateZbinDebug(bytes, image.zbin ?? image) : parseDebugMap(bytes);
  return { status: "ok", verified: Boolean(image), path: file, hash: debug.codeHash, debug, debugBytes: bytes.length };
}

/* Retain the caller API; maps now come from the original build's sidecar. */
export async function buildDebugMap(program) {
  const sidecar = `${program.host}.debug`;
  try {
    if (!fs.lstatSync(sidecar).isFile()) throw new Error("Installed debug sidecar must be a regular file");
    return loadDebugMap(sidecar, program.image);
  } catch (error) {
    if (error.code === "ENOENT") return { status: "sidecar-missing" };
    throw error;
  }
}

export function imageBrief({ kind, mode, imageKind, version, bytes, instructions, codeBytes,
  exports, imports, relocations, linked, shared, opcodes }) {
  return { kind, mode, imageKind, version, bytes, instructions, codeBytes, exports, imports,
    relocations, linked, shared, opcodes };
}
