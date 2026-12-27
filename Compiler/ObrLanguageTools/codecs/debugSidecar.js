/**
 * 二进制旁边的 .debug 源映射。
 * 旧格式：obr-debug 1（第一列指令编号）与 obr-debug 2（第一列位地址）。
 * 新格式：obr-zbin-debug 1（ZBIN/ZCP3 严格 JSON 侧车，带 codeHash 交叉校验）。
 */

const ZBIN_DEBUG_HEADER = "obr-zbin-debug 1";
const ZBIN_DEBUG_SCHEMA = "zeros.zbin.debug/1";

function decodeText(input, what) {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") {
    if (input.includes("\u0000")) {
      throw new Error(`${what}: NUL byte is not allowed`);
    }
    const encoded = Buffer.from(input, "utf8");
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(encoded);
    if (decoded !== input) throw new Error(`${what}: invalid UTF-8`);
    return input;
  }
  if (input instanceof Uint8Array) {
    const buffer = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    const nul = buffer.indexOf(0);
    if (nul >= 0) throw new Error(`${what}: NUL byte at offset ${nul}`);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch {
      throw new Error(`${what}: invalid UTF-8`);
    }
  }
  throw new Error(`${what}: expected string or bytes`);
}

function validateString(value, what) {
  if (typeof value !== "string") throw new Error(`${what}: expected string`);
  if (value.includes("\u0000")) throw new Error(`${what}: NUL byte is not allowed`);
  const encoded = Buffer.from(value, "utf8");
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(encoded);
  if (decoded !== value) throw new Error(`${what}: invalid UTF-8`);
  return value;
}

function isSafeNonNegativeInt(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function hex16(value) {
  let current = typeof value === "bigint" ? value : BigInt(value);
  if (current < 0n) current = BigInt.asUintN(64, current);
  return `0x${current.toString(16).padStart(16, "0")}`;
}

function zbinCodeHash(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  let hash = 14695981039346656037n;
  for (let index = 0; index < data.length; index += 1) {
    hash ^= BigInt(data[index]);
    hash = BigInt.asUintN(64, hash * 1099511628211n);
  }
  return `fnv1a64:${hash.toString(16).padStart(16, "0")}`;
}

function formatZbinErrorLocation(entry) {
  const parts = [`pc=${hex16(entry.pc)}`, `instruction #${entry.instruction}`];
  if (entry.line !== 0) parts.push(`(line ${entry.line})`);
  if (entry.file) parts.push(`file=${entry.file}`);
  if (entry.function) parts.push(`function=${entry.function}`);
  return parts.join(" ");
}

function parseZbinDebug(input) {
  const decoded = decodeText(input, "ZBIN debug sidecar");
  const text = decoded.replace(/^\uFEFF/, "");
  const newline = text.indexOf("\n");
  if (newline < 0) {
    throw new Error("ZBIN debug sidecar truncated: missing newline after header");
  }
  const header = text.slice(0, newline).replace(/\r$/, "");
  if (header !== ZBIN_DEBUG_HEADER) {
    throw new Error(`ZBIN debug sidecar header mismatch: expected ${ZBIN_DEBUG_HEADER}, got ${JSON.stringify(header)}`);
  }
  const body = text.slice(newline + 1);
  if (body.trim().length === 0) {
    throw new Error("ZBIN debug sidecar truncated: missing JSON body");
  }
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    throw new Error(`ZBIN debug sidecar truncated or invalid JSON: ${error.message}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("ZBIN debug sidecar invalid: JSON root must be an object");
  }
  if (parsed.schema !== ZBIN_DEBUG_SCHEMA) {
    throw new Error(`ZBIN debug sidecar schema mismatch: ${JSON.stringify(parsed.schema)}`);
  }
  if (parsed.format !== "ZBIN") {
    throw new Error(`ZBIN debug sidecar format mismatch: ${JSON.stringify(parsed.format)}`);
  }
  if (parsed.formatVersion !== 1) {
    throw new Error(`ZBIN debug sidecar formatVersion mismatch: ${JSON.stringify(parsed.formatVersion)}`);
  }
  if (!Number.isInteger(parsed.kind) || parsed.kind < 1 || parsed.kind > 5) {
    throw new Error(`ZBIN debug sidecar invalid kind: ${JSON.stringify(parsed.kind)}`);
  }
  if (parsed.kindName !== undefined) validateString(parsed.kindName, "ZBIN debug sidecar kindName");
  if (!isSafeNonNegativeInt(parsed.basePc) || parsed.basePc % 16 !== 0) {
    throw new Error(`ZBIN debug sidecar invalid basePc: ${JSON.stringify(parsed.basePc)}`);
  }
  if (!isSafeNonNegativeInt(parsed.codeBytes) || parsed.codeBytes % 16 !== 0) {
    throw new Error(`ZBIN debug sidecar invalid codeBytes: ${JSON.stringify(parsed.codeBytes)}`);
  }
  const instructionCount = parsed.codeBytes / 16;
  if (parsed.instructionCount !== instructionCount) {
    throw new Error(
      `ZBIN debug sidecar instructionCount mismatch: ${JSON.stringify(parsed.instructionCount)} != ${instructionCount}`,
    );
  }
  if (typeof parsed.codeHash !== "string" || !/^fnv1a64:[0-9a-f]{16}$/.test(parsed.codeHash)) {
    throw new Error(`ZBIN debug sidecar invalid codeHash: ${JSON.stringify(parsed.codeHash)}`);
  }
  if (!Array.isArray(parsed.entries) || parsed.entries.length !== instructionCount) {
    throw new Error(
      `ZBIN debug sidecar entries mismatch: ${Array.isArray(parsed.entries) ? parsed.entries.length : "non-array"} != ${instructionCount}`,
    );
  }
  const entries = parsed.entries.map((raw, index) => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`ZBIN debug sidecar entry #${index} is not an object`);
    }
    if (raw.instruction !== index) {
      throw new Error(`ZBIN debug sidecar entry #${index} instruction mismatch: ${JSON.stringify(raw.instruction)}`);
    }
    if (raw.codeOffset !== index * 16) {
      throw new Error(`ZBIN debug sidecar entry #${index} codeOffset mismatch: ${JSON.stringify(raw.codeOffset)}`);
    }
    const expectedPc = parsed.basePc + index * 16;
    if (raw.pc !== expectedPc) {
      throw new Error(`ZBIN debug sidecar entry #${index} pc mismatch: ${JSON.stringify(raw.pc)} != ${expectedPc}`);
    }
    if (!isSafeNonNegativeInt(raw.line)) {
      throw new Error(`ZBIN debug sidecar entry #${index} invalid line: ${JSON.stringify(raw.line)}`);
    }
    const file = validateString(raw.file, `ZBIN debug sidecar entry #${index} file`);
    const fn = validateString(raw.function, `ZBIN debug sidecar entry #${index} function`);
    const text = validateString(raw.text, `ZBIN debug sidecar entry #${index} text`);
    return {
      instruction: index,
      codeOffset: index * 16,
      pc: expectedPc,
      line: raw.line,
      file,
      function: fn,
      text,
    };
  });
  return {
    version: 1,
    format: "zbin",
    schema: parsed.schema,
    formatVersion: parsed.formatVersion,
    kind: parsed.kind,
    kindName: parsed.kindName ?? "",
    basePc: parsed.basePc,
    codeBytes: parsed.codeBytes,
    codeHash: parsed.codeHash,
    instructionCount,
    entries,
    sites: entries,
  };
}

function parseLegacyDebug(text) {
  if (!text) return null;
  const lines = text.replace(/^\uFEFF/, "").split("\n");
  const head = (lines[0] || "").replace(/\r$/, "").trim();
  const match = head.match(/^obr-debug\s+([12])$/);
  if (!match) return null;
  const version = Number(match[1]);
  const sites = [];
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index].replace(/\r$/, "");
    if (!line) continue;
    const parts = line.split("\t");
    const at = Number(parts[0]);
    if (!Number.isFinite(at)) continue;
    sites.push({
      at,
      offset: version === 2 ? Math.trunc(at / 8) : at,
      file: parts[1] || "",
      line: Number(parts[2] || 0) || 0,
      fn: parts[3] || "",
    });
  }
  return { version, format: "legacy", sites };
}

function parseDebug(input) {
  if (input === null || input === undefined) return null;
  if (typeof input !== "string" && !(input instanceof Uint8Array)) {
    throw new Error("debug sidecar: expected string or bytes");
  }
  if (typeof input === "string" && input.length === 0) return null;
  if (input instanceof Uint8Array && input.length === 0) return null;
  const text = decodeText(input, "debug sidecar").replace(/^\uFEFF/, "");
  const firstLine = (text.split("\n", 1)[0] || "").replace(/\r$/, "").trim();
  if (firstLine === ZBIN_DEBUG_HEADER || firstLine.startsWith("obr-zbin-debug")) {
    return parseZbinDebug(input);
  }
  return parseLegacyDebug(text);
}

function siteFor(debug, step) {
  if (!debug || !step) return null;
  if (debug.format === "zbin") {
    let pc = null;
    if (step.pc !== undefined) pc = Number(step.pc);
    else if (step.index !== undefined && Number.isInteger(step.index)) {
      return debug.entries[step.index] || null;
    } else if (step.offset !== undefined) pc = debug.basePc + Number(step.offset);
    if (!Number.isFinite(pc)) return null;
    const relative = pc - debug.basePc;
    if (!Number.isInteger(relative) || relative < 0 || relative % 16 !== 0) return null;
    const index = relative / 16;
    return debug.entries[index] || null;
  }
  if (debug.version === 1) {
    const site = debug.sites[step.index];
    return site || null;
  }
  const sites = debug.sites;
  let lo = 0;
  let hi = sites.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sites[mid].offset <= step.offset) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (found < 0) return null;
  const site = sites[found];
  const next = sites[found + 1];
  if (next && step.offset >= next.offset) return null;
  return site;
}

function formatSite(site) {
  if (!site) return "";
  const fn = site.fn || site.function || "";
  if (!site.file && !site.line && !fn) return "";
  const place = site.file ? `${site.file}:${site.line || 0}` : "";
  return [place, fn].filter(Boolean).join("  ");
}

module.exports = {
  ZBIN_DEBUG_HEADER,
  ZBIN_DEBUG_SCHEMA,
  decodeText,
  validateString,
  hex16,
  zbinCodeHash,
  formatZbinErrorLocation,
  parseZbinDebug,
  parseDebug,
  siteFor,
  formatSite,
};
