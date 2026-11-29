import crypto from "node:crypto";

export const ZAP_MAGIC = "ZZAP";
export const ZAP_VERSION = 1;
export const ZAP_HEADER_BYTES = 64;

const LABEL = /^([A-Za-z_][A-Za-z0-9_.]*):$/;

/**
 * 把编译器 -zap 文本收成解释器可装的指令行。
 * 编译器为跳转写标号；解释器只收数字目标。rsp.bias/rsp.restore 是本地
 * ABI 对齐伪指令，解释器用自己的调用栈，不需要它们。
 * fnaddr/fncall 是函数指针伪指令，解释器不认识，先按 Write.cpp 的 zapForm
 * 规则展开（fnaddr → place，fncall → place r7 + jmp），标签下标再按展开后的
 * 输出行计算。
 */
export function resolveZapText(text) {
  const lines = String(text).split(/\r?\n/);
  const labels = new Map();
  const expanded = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed === "rsp.bias" || trimmed === "rsp.restore") continue;
    const label = LABEL.exec(trimmed);
    if (label !== null) {
      labels.set(label[1], expanded.length);
      continue;
    }
    const parts = trimmed.split(/[\s,]+/u).filter((part) => part.length > 0);
    if (parts[0] === "fnaddr" && parts.length === 3) {
      expanded.push({ op: "place", args: [parts[1], parts[2]], labelAt: 1 });
    } else if (parts[0] === "fncall" && (parts.length === 2 || parts.length === 3)) {
      if (parts.length === 3) expanded.push({ op: "place", args: ["r7", parts[2]], labelAt: 1 });
      expanded.push({ op: "jmp", args: [parts[1]], labelAt: -1 });
    } else {
      expanded.push({ op: parts[0], args: parts.slice(1), labelAt: -1 });
    }
  }
  const resolve = (token) => {
    const target = labels.get(token);
    return target === undefined ? token : String(target);
  };
  const output = [];
  for (const instruction of expanded) {
    let parts = [instruction.op, ...instruction.args];
    if (instruction.labelAt >= 0) {
      const at = 1 + instruction.labelAt;
      parts[at] = resolve(parts[at]);
    } else if ((parts[0] === "jz" || parts[0] === "jnz") && parts.length === 3) {
      parts[2] = resolve(parts[2]);
    } else if ((parts[0] === "call" || parts[0] === "link") && parts.length === 2) {
      parts = [parts[0], "r7", resolve(parts[1])];
    } else if ((parts[0] === "call" || parts[0] === "link") && parts.length === 3) {
      parts[2] = resolve(parts[2]);
    } else if (parts[0] === "ret" && parts.length === 1) {
      parts.push("r7");
    }
    output.push(parts.join(" "));
  }
  return output.join("\n");
}

/**
 * zeros.zap/1：64 B 头 + UTF-8 ZAP 文本负载。
 * 头：magic[4]、formatVersion u16、headerBytes u16、flags u32、
 * payloadBytes u32、entryLine u32、reserved[12]、abiHash[16]、payloadSha256[16]。
 */
export function buildZapImage(payloadText, options = {}) {
  const payload = Buffer.from(resolveZapText(payloadText), "utf8");
  const abiHash = Buffer.from(options.abiHash ?? Buffer.alloc(16));
  if (abiHash.length !== 16) throw new Error("abiHash 必须是 16 B");
  const header = Buffer.alloc(ZAP_HEADER_BYTES);
  header.write(ZAP_MAGIC, 0, "ascii");
  header.writeUInt16LE(ZAP_VERSION, 4);
  header.writeUInt16LE(ZAP_HEADER_BYTES, 6);
  header.writeUInt32LE(options.flags ?? 1, 8);
  header.writeUInt32LE(payload.length, 12);
  header.writeUInt32LE(options.entryLine ?? 0, 16);
  abiHash.copy(header, 32, 0, 16);
  crypto.createHash("sha256").update(payload).digest().copy(header, 48, 0, 16);
  return Buffer.concat([header, payload]);
}

export function parseZapImage(bytes) {
  const buffer = Buffer.from(bytes);
  if (buffer.length < ZAP_HEADER_BYTES || buffer.toString("ascii", 0, 4) !== ZAP_MAGIC) {
    throw new Error("不是 zeros.zap/1 映像（magic 不符）");
  }
  const version = buffer.readUInt16LE(4);
  if (version !== ZAP_VERSION) throw new Error(`不支持的 ZZAP 版本 ${version}`);
  const headerBytes = buffer.readUInt16LE(6);
  if (headerBytes !== ZAP_HEADER_BYTES) throw new Error(`头长度不是 ${ZAP_HEADER_BYTES}`);
  const payloadBytes = buffer.readUInt32LE(12);
  if (buffer.length !== ZAP_HEADER_BYTES + payloadBytes) throw new Error("负载长度不符");
  const payload = buffer.subarray(ZAP_HEADER_BYTES);
  const digest = crypto.createHash("sha256").update(payload).digest();
  if (!digest.subarray(0, 16).equals(buffer.subarray(48, 64))) throw new Error("负载 SHA-256 不符");
  return {
    version,
    flags: buffer.readUInt32LE(8),
    entryLine: buffer.readUInt32LE(16),
    abiHash: buffer.subarray(32, 48),
    payload,
    lines: payload.toString("utf8").split(/\r?\n/).filter((line) => line.length > 0),
  };
}
