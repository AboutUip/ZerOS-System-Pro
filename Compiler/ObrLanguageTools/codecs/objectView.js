/**
 * `.zlo` / `.zla` 结构化预览。只读头部和 section 表，不反汇编、不改文件。
 * 这两个扩展是构建中间产物，不是 Obr 源语言，因此不注册语法高亮。
 */

const protocolConstants = require("../src/protocolConstants.generated.js");
const zbinView = require("./zbinView");

const OBJECT_MAGIC = [0x5a, 0x4c, 0x4f, 0x31];
const ARCHIVE_MAGIC = [0x5a, 0x4c, 0x41, 0x31];

const SECTION_NAME = {
  1: "CODE",
  2: "DATA",
  3: "BSS",
  4: "RODATA",
  5: "SYMBOLS",
  6: "RELOCS",
  7: "DEBUG",
  8: "EXTRA",
  9: "META",
  10: "STRINGS"
};

function hasMagic(bytes, magic) {
  return bytes.length >= 4 && magic.every((value, index) => bytes[index] === value);
}

function u32(bytes, at) {
  return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
}

function u64(bytes, at) {
  return u32(bytes, at) + u32(bytes, at + 4) * 0x100000000;
}

function hex64(value) {
  return `0x${value.toString(16).padStart(16, "0")}`;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
}

function textAt(bytes, at, length) {
  return Buffer.from(bytes.slice(at, at + length)).toString("utf8");
}

function isObject(bytes) {
  return hasMagic(bytes, OBJECT_MAGIC);
}

function isArchive(bytes) {
  return hasMagic(bytes, ARCHIVE_MAGIC);
}

function isZbin(bytes) {
  return zbinView.isZbin(bytes);
}

function isLinkProduct(bytes) {
  return isObject(bytes) || isArchive(bytes) || isZbin(bytes);
}

function parseObject(bytes) {
  if (bytes.length < 128) return { error: "ZLO1 头部不足 128 字节" };
  const headerSize = u32(bytes, 8);
  const buildIdLength = u32(bytes, 56);
  const sourcePathLength = u32(bytes, 60);
  const buildId = textAt(bytes, 128, buildIdLength);
  const sourcePath = textAt(bytes, 128 + buildIdLength, sourcePathLength);
  const sections = [];
  const count = u64(bytes, 16);
  for (let index = 0; index < count; index += 1) {
    const at = headerSize + index * 48;
    if (at + 48 > bytes.length) break;
    sections.push({
      type: u32(bytes, at),
      flags: u32(bytes, at + 4),
      offset: u64(bytes, at + 8),
      size: u64(bytes, at + 16),
      align: u64(bytes, at + 24),
      link: u32(bytes, at + 32),
      info: u32(bytes, at + 36)
    });
  }
  return {
    formatVersion: u32(bytes, 4),
    headerSize,
    languageVersion: u32(bytes, 48),
    abiVersion: u32(bytes, 52),
    symbolCount: u64(bytes, 24),
    relocCount: u64(bytes, 32),
    stringBytes: u64(bytes, 40),
    sourceHash: u64(bytes, 64),
    sourceSize: u64(bytes, 72),
    debugCount: u32(bytes, 80),
    buildId,
    sourcePath,
    sections
  };
}

function parseArchive(bytes) {
  if (bytes.length < 64) return { error: "ZLA1 头部不足 64 字节" };
  const count = u64(bytes, 8);
  const table = u64(bytes, 16);
  const members = [];
  for (let index = 0; index < count; index += 1) {
    const at = table + index * 32;
    if (at + 32 > bytes.length) break;
    const nameOffset = u32(bytes, at);
    const nameLength = u32(bytes, at + 4);
    members.push({
      name: textAt(bytes, nameOffset, nameLength),
      offset: u64(bytes, at + 8),
      size: u64(bytes, at + 16)
    });
  }
  return { formatVersion: u32(bytes, 4), members };
}

function formatObjectText(bytes, debugText = null) {
  if (isZbin(bytes)) return zbinView.formatZbinText(bytes, debugText);
  if (!isLinkProduct(bytes)) return "; 不是 ZLO1/ZLA1/ZBIN 对象或归档\n";
  if (isArchive(bytes)) {
    const archive = parseArchive(bytes);
    if (archive.error) return `; ${archive.error}\n`;
    const lines = [`; ZLA1 format=${archive.formatVersion} members=${archive.members.length}`];
    for (const member of archive.members) lines.push(`${member.name} ${member.size}`);
    return `${lines.join("\n")}\n`;
  }
  const object = parseObject(bytes);
  if (object.error) return `; ${object.error}\n`;
  const lines = [
    `; ZLO1 format=${object.formatVersion} abi=${object.abiVersion} language=${object.languageVersion}`,
    `; build=${object.buildId}`,
    `; source=${object.sourcePath} bytes=${object.sourceSize} hash=${hex64(object.sourceHash)}`,
    `; sections=${object.sections.length} symbols=${object.symbolCount} relocs=${object.relocCount} debug=${object.debugCount}`,
    "; type flags offset size align"
  ];
  for (const section of object.sections) {
    lines.push(`${(SECTION_NAME[section.type] || `type${section.type}`).padEnd(8)} ${section.flags} ${section.offset} ${section.size} ${section.align}`);
  }
  return `${lines.join("\n")}\n`;
}

function renderObjectHtml(bytes, debugText) {
  if (!isLinkProduct(bytes)) {
    return `<!DOCTYPE html><html><body><p>这不是 ZLO1 对象、ZLA1 归档或 ZBIN 容器。</p></body></html>`;
  }
  const body = isZbin(bytes)
    ? `<pre>${escapeHtml(zbinView.formatZbinText(bytes, debugText))}</pre>`
    : isArchive(bytes) ? archiveHtml(bytes) : objectHtml(bytes);
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    body{font-family:var(--vscode-font-family);padding:16px;color:var(--vscode-foreground)}
    table{border-collapse:collapse;margin:12px 0}th,td{border:1px solid var(--vscode-panel-border);padding:3px 8px;text-align:left}
    code{font-family:var(--vscode-editor-font-family)}
  </style></head><body>${body}</body></html>`;
}

function objectHtml(bytes) {
  const object = parseObject(bytes);
  if (object.error) return `<p>${escapeHtml(object.error)}</p>`;
  const rows = object.sections
    .map((section) => `<tr><td>${escapeHtml(SECTION_NAME[section.type] || `type${section.type}`)}</td><td>${section.flags}</td><td>${section.offset}</td><td>${section.size}</td><td>${section.align}</td><td>${section.link}</td><td>${section.info}</td></tr>`)
    .join("");
  return `<h2>ZLO1 可链接对象</h2>
    <p>format <code>${object.formatVersion}</code>，ABI <code>${object.abiVersion}</code>，语言 <code>${object.languageVersion}</code></p>
    <p>build <code>${escapeHtml(object.buildId)}</code><br>source <code>${escapeHtml(object.sourcePath)}</code><br>
    bytes <code>${object.sourceSize}</code>，hash <code>${hex64(object.sourceHash)}</code></p>
    <p>sections <code>${object.sections.length}</code>，symbols <code>${object.symbolCount}</code>，relocs <code>${object.relocCount}</code>，debug <code>${object.debugCount}</code></p>
    <table><thead><tr><th>类型</th><th>flags</th><th>offset</th><th>size</th><th>align</th><th>link</th><th>info</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function archiveHtml(bytes) {
  const archive = parseArchive(bytes);
  if (archive.error) return `<p>${escapeHtml(archive.error)}</p>`;
  const rows = archive.members.map((member) => `<tr><td>${escapeHtml(member.name)}</td><td>${member.offset}</td><td>${member.size}</td></tr>`).join("");
  return `<h2>ZLA1 静态归档</h2><p>format <code>${archive.formatVersion}</code>，成员 <code>${archive.members.length}</code></p>
    <table><thead><tr><th>成员</th><th>offset</th><th>size</th></tr></thead><tbody>${rows}</tbody></table>`;
}

module.exports = {
  isObject,
  isArchive,
  isZbin,
  isLinkProduct,
  formatObjectText,
  renderObjectHtml,
  protocolSourceIdentity: protocolConstants.PROTOCOL_SOURCE_IDENTITY
};
