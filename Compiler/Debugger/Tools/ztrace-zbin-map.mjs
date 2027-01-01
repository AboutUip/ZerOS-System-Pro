#!/usr/bin/env node
/**
 * ZBIN/ZCP3 调试侧车映射工具（PC / 行 / 错误映射视图）。
 * 与 Obr Language Tools codecs/zbinView 共用同一严格解析器；带 --image 时
 * 交叉校验 codeBytes/kind/formatVersion/codeHash，拒绝错配或截断侧车。
 */
import fs from "node:fs";
import { debugCodec, mapSample, parseCodeBase, parsePc, zbinView } from "./ztrace-perf-image.mjs";

function parsePositiveInt(token, what) {
  if (typeof token !== "string" || !/^[0-9]+$/.test(token)) {
    throw new Error(`${what} must be a positive integer, got ${JSON.stringify(token)}`);
  }
  return Number(token);
}

function parseArgs(argv) {
  const args = { positional: [], debug: null, image: null, pcs: [], codeBase: null, line: null, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--debug" && index + 1 < argv.length) args.debug = argv[++index];
    else if (arg === "--image" && index + 1 < argv.length) args.image = argv[++index];
    else if (arg === "--pc" && index + 1 < argv.length) args.pcs.push(parsePc(argv[++index]));
    else if (arg === "--code-base" && index + 1 < argv.length) args.codeBase = parseCodeBase(argv[++index]);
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
    return zbinView.parseZbinWithDebug(imageBytes, debugText).debug;
  }
  return debugCodec.parseZbinDebug(debugText);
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
      "  ztrace-zbin-map.mjs map --debug <sidecar> [--image <image.zbin>] --pc <addr> [--code-base <addr>] [--json]\n" +
      "  ztrace-zbin-map.mjs line --debug <sidecar> [--image <image.zbin>] --line <n> [--json]\n" +
      "  ztrace-zbin-map.mjs errors --debug <sidecar> [--image <image.zbin>] [--json]\n" +
      "  ztrace-zbin-map.mjs stack --debug <sidecar> --image <image.zbin> --code-base <addr> --pc <addr> [--pc <addr> ...] [--json]\n",
  );
}

function main(argv) {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    usage();
    return argv.length > 0 ? 0 : 2;
  }
  const args = parseArgs(argv);
  const [command, imagePath] = args.positional;
  if (command === "view") {
    if (!imagePath || args.positional.length !== 2) throw new Error("view requires one <image.zbin>");
    if (args.image || args.pcs.length || args.line !== null || args.codeBase !== null || args.json) {
      throw new Error("view accepts only <image.zbin> and optional --debug <sidecar>");
    }
    const bytes = fs.readFileSync(imagePath);
    const debugText = args.debug ? fs.readFileSync(args.debug) : null;
    if (debugText?.length === 0) throw new Error("ZBIN debug sidecar is empty");
    process.stdout.write(zbinView.formatZbinText(bytes, debugText));
    return 0;
  }
  if (!new Set(["map", "line", "errors", "stack"]).has(command) || imagePath) {
    throw new Error(`invalid command or positional arguments: ${args.positional.join(" ")}`);
  }
  if (args.codeBase !== null && (!args.image || !["map", "stack"].includes(command))) {
    throw new Error("--code-base requires map or stack with --image");
  }
  if (args.pcs.length && !["map", "stack"].includes(command)) throw new Error("--pc requires map or stack");
  if (args.line !== null && command !== "line") throw new Error("--line requires line");
  const debug = loadDebug(args);
  if (command === "stack") {
    if (args.codeBase === null || args.pcs.length === 0) throw new Error("stack requires --code-base and at least one --pc");
    const frames = args.pcs.map((pc) => {
      const site = mapSample(debug, pc, args.codeBase);
      return { runtimePc: `0x${pc.toString(16)}`, site: site === null ? null : entryJson(site) };
    });
    if (args.json) process.stdout.write(`${JSON.stringify(frames)}\n`);
    else frames.forEach(({ runtimePc, site }, index) => {
      process.stdout.write(`#${index} ${runtimePc} ${site === null ? "unmapped" : `${site.location}: ${site.text}`}\n`);
    });
    return 0;
  }
  if (command === "map") {
    if (args.pcs.length !== 1) throw new Error("map requires one --pc <addr>");
    const [pc] = args.pcs;
    const entry = args.codeBase === null ? zbinView.debugEntryAtPc(debug, pc) : mapSample(debug, pc, args.codeBase);
    if (entry === null) throw new Error(`ZCP3 pc=0x${pc.toString(16)} is not an instruction in loaded CODE`);
    const result = entryJson(entry);
    if (args.codeBase !== null) result.runtimePc = `0x${pc.toString(16)}`;
    if (args.json) process.stdout.write(`${JSON.stringify(result)}\n`);
    else process.stdout.write(`${debugCodec.formatZbinErrorLocation(entry)}: ${entry.text}\n`);
    return 0;
  }
  if (command === "line") {
    if (args.line === null) throw new Error("line requires --line <n>");
    const entry = zbinView.debugEntryForLine(debug, args.line);
    if (args.json) process.stdout.write(`${JSON.stringify(entryJson(entry))}\n`);
    else process.stdout.write(`line=${args.line} ${debugCodec.formatZbinErrorLocation(entry)}: ${entry.text}\n`);
    return 0;
  }
  if (args.json) {
    process.stdout.write(`${JSON.stringify(debug.entries.map(entryJson))}\n`);
  } else {
    process.stdout.write(zbinView.formatZbinErrorMap(debug));
  }
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`ztrace-zbin-map: ${error?.message ?? error}\n`);
  process.exitCode = 1;
}
