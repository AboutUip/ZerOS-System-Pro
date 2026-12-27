#!/usr/bin/env node
/**
 * ZBIN/ZCP3 调试侧车映射工具（PC / 行 / 错误映射视图）。
 * 与 Obr Language Tools codecs/zbinView 共用同一严格解析器；带 --image 时
 * 交叉校验 codeBytes/kind/formatVersion/codeHash，拒绝错配或截断侧车。
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const zbinView = require(path.resolve(here, "../../ObrLanguageTools/codecs/zbinView.js"));
const debugCodec = require(path.resolve(here, "../../ObrLanguageTools/codecs/debugSidecar.js"));

function parseAddress(token, what) {
  if (typeof token !== "string" || !/^0x[0-9a-fA-F]+$|^[0-9]+$/.test(token)) {
    throw new Error(`${what} must be an unsigned address, got ${JSON.stringify(token)}`);
  }
  return BigInt(token);
}

function parsePositiveInt(token, what) {
  if (typeof token !== "string" || !/^[0-9]+$/.test(token)) {
    throw new Error(`${what} must be a positive integer, got ${JSON.stringify(token)}`);
  }
  return Number(token);
}

function parseArgs(argv) {
  const args = { positional: [], debug: null, image: null, pc: null, line: null, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--debug" && index + 1 < argv.length) args.debug = argv[++index];
    else if (arg === "--image" && index + 1 < argv.length) args.image = argv[++index];
    else if (arg === "--pc" && index + 1 < argv.length) args.pc = parseAddress(argv[++index], "--pc");
    else if (arg === "--line" && index + 1 < argv.length) args.line = parsePositiveInt(argv[++index], "--line");
    else if (arg === "--json") args.json = true;
    else if (arg.startsWith("-")) throw new Error(`unknown argument: ${arg}`);
    else args.positional.push(arg);
  }
  return args;
}

function loadDebug(args) {
  if (!args.debug) throw new Error("--debug <sidecar> is required");
  const debugText = fs.readFileSync(args.debug);
  if (args.image) {
    const imageBytes = fs.readFileSync(args.image);
    const { image, debug } = zbinView.parseZbinWithDebug(imageBytes, debugText);
    return { debug, image };
  }
  return { debug: debugCodec.parseZbinDebug(debugText), image: null };
}

function entryJson(entry) {
  return {
    pc: entry.pc,
    instruction: entry.instruction,
    codeOffset: entry.codeOffset,
    line: entry.line,
    file: entry.file,
    function: entry.function,
    text: entry.text,
    location: debugCodec.formatZbinErrorLocation(entry),
  };
}

function usage() {
  process.stderr.write(
    "usage:\n" +
      "  ztrace-zbin-map.mjs view <image.zbin> [--debug <sidecar>]\n" +
      "  ztrace-zbin-map.mjs map --debug <sidecar> [--image <image.zbin>] --pc <addr> [--json]\n" +
      "  ztrace-zbin-map.mjs line --debug <sidecar> [--image <image.zbin>] --line <n> [--json]\n" +
      "  ztrace-zbin-map.mjs errors --debug <sidecar> [--image <image.zbin>] [--json]\n",
  );
}

function main(argv) {
  const args = parseArgs(argv);
  const command = args.positional[0];
  if (!command || command === "-h" || command === "--help") {
    usage();
    return command ? 0 : 2;
  }
  if (command === "view") {
    const imagePath = args.positional[1];
    if (!imagePath) throw new Error("view requires <image.zbin>");
    const bytes = fs.readFileSync(imagePath);
    const debugText = args.debug ? fs.readFileSync(args.debug) : null;
    process.stdout.write(zbinView.formatZbinText(bytes, debugText));
    return 0;
  }
  if (command === "map") {
    const { debug, image } = loadDebug(args);
    if (args.pc === null) throw new Error("map requires --pc <addr>");
    if (image) zbinView.validateZbinDebug(debug, image);
    const entry = zbinView.debugEntryAtPc(debug, args.pc);
    if (args.json) process.stdout.write(`${JSON.stringify(entryJson(entry))}\n`);
    else process.stdout.write(`${debugCodec.formatZbinErrorLocation(entry)}: ${entry.text}\n`);
    return 0;
  }
  if (command === "line") {
    const { debug, image } = loadDebug(args);
    if (args.line === null) throw new Error("line requires --line <n>");
    if (image) zbinView.validateZbinDebug(debug, image);
    const entry = zbinView.debugEntryForLine(debug, args.line);
    if (args.json) process.stdout.write(`${JSON.stringify(entryJson(entry))}\n`);
    else process.stdout.write(`line=${args.line} ${debugCodec.formatZbinErrorLocation(entry)}: ${entry.text}\n`);
    return 0;
  }
  if (command === "errors") {
    const { debug, image } = loadDebug(args);
    if (image) zbinView.validateZbinDebug(debug, image);
    if (args.json) {
      process.stdout.write(`${JSON.stringify(debug.entries.map((entry) => entryJson(entry)))}\n`);
    } else {
      process.stdout.write(zbinView.formatZbinErrorMap(debug));
    }
    return 0;
  }
  usage();
  throw new Error(`unknown command: ${command}`);
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`ztrace-zbin-map: ${error?.message ?? error}\n`);
  process.exitCode = 1;
}
