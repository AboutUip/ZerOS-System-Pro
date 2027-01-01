import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { applicationInstall, firmwareTargets, guestTargets, kernelZbinArgs } from "./Build/Plan.mjs";
import { FirmwareStages, RequiredBootImages } from "../ZerOS-PRO/Hardware/Nas/Server/provision-images.mjs";
import {
  digest, files, gate, indexed, json, read, relative, requireKeys, runInventoryCli,
  sourcePath, validateSnapshot,
} from "./inventory-support.mjs";

const bin = "ZerOS-PRO/Resource/Bin";
const apps = "ZerOS-PRO/Resource/App";
const libraryRoot = "Compiler/ObrCompiler/lib/obr";
const kernel = "ZerOS-PRO/Kernel";
const formatsFile = "Documents/Protocol/Software/formats.json";
export const corpusFile = "Compiler/Debugger/Tools/ztrace-corpus.json";
const commandContract = "Documents/Protocol/Software/CommandInterface.md";
const optionRejection = ["Toolchain/head-gnu.test.mjs#long-unknown", "Toolchain/dirname-gnu.test.mjs#unknown-long"];
const direct4096 = /\bobr\s*::\s*(?:proc\s*::\s*(?:read|write|readInto|writeFrom)|fd\s*::\s*read)\s*\([^;]*\b4096L\b/u;

// Remove comment and literal tokens before looking for declarations. An example
// in a string, a commented-out declaration, and a prototype aren't entry points.
const nonCode = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/gu;
export const code = (text) => text.replace(nonCode, " ");
export const hasMainDefinition = (text) => /\bdeRfun\s+main\s*\([^;{}]*\)\s*(?::\s*[^;{}]+)?\{/u.test(code(text));

export function optionLiterals(text) {
  return [...new Set([...text.matchAll(nonCode)].flatMap(([token]) => {
    const match = /^(["'])(--?[A-Za-z0-9][A-Za-z0-9_-]*)\1$/u.exec(token);
    return match ? [match[2]] : [];
  }))].sort();
}

// These installed images have consumers but no discovery convention or module
// manifest. Name the actual entry points so mutually deleting a plan row and
// every list derived from that plan still fails. Keep this list with the image
// contract when adding/removing one of these explicitly wired images.
const fixedImages = [
  ["kernel", "kernel", `${kernel}/Init/start.obr`, "kernel/start", "executable"],
  ["drivers/nic-v1", "driver", "Driver/Nic/niczo.obr", "drivers/nic-v1.zo", "driver"],
  ["drivers/inputdev", "driver", "Driver/Input/inputdev.obr", "drivers/inputdev.zo", "driver"],
  ["drivers/kbd", "driver", "Driver/Input/kbd.obr", "drivers/kbd.zo", "driver"],
  ["drivers/mouse", "driver", "Driver/Input/mouse.obr", "drivers/mouse.zo", "driver"],
];
const unmanifestedLibraries = {
  "obr.proc.exit": `${libraryRoot}/proc/exit.obr`,
};

function expectedGuestImages(root, binFiles) {
  const expected = indexed(fixedImages.map(([id, role, source, output = id, format = "executable"]) => ({
    id, role, sources: [source], output, format,
  })), (item) => item.id, "fixed guest image");
  const add = (image) => {
    if (expected.has(image.id)) throw new Error(`duplicate declared guest image ${image.id}`);
    expected.set(image.id, image);
  };
  for (const source of binFiles) {
    if (path.posix.dirname(source) !== bin || !source.endsWith(".obr") || !hasMainDefinition(read(root, source))) continue;
    const id = `bin/${path.posix.basename(source, ".obr")}`;
    add({ id, role: "command", sources: [source], output: id, format: "executable" });
  }
  for (const app of fs.readdirSync(path.join(root, apps), { withFileTypes: true })) {
    if (!app.isDirectory() || !sourcePath(`${apps}/${app.name}`)) continue;
    const sources = files(root, `${apps}/${app.name}`, (file) => file.endsWith(".obr"));
    const checks = sources.filter((file) => file.endsWith("-check.obr"));
    const bodies = sources.filter((file) => !checks.includes(file));
    const mains = bodies.filter((file) => hasMainDefinition(read(root, file)));
    if (mains.length > 1) throw new Error(`app ${app.name} has multiple entry points: ${mains.join(", ")}`);
    const helpers = bodies.filter((file) => !mains.includes(file));
    if (mains.length) {
      const { id, aliases } = applicationInstall(root, app.name);
      add({ id, role: id === "os/sh" ? "shell" : "app", sources: [...mains, ...helpers], output: id,
        format: "executable", aliases: aliases.map(file => relative(root, file)) });
    }
    checks.forEach((file, index) => add({ id: `${app.name}/check/${index}`, role: "check-fixture",
      sources: [file, ...helpers], output: null, outputName: path.posix.basename(file, ".obr"), format: "executable" }));
  }

  const declared = new Set();
  const manifests = [libraryRoot, "Driver/Nic", "Driver/Curl", "Driver/Time"]
    .flatMap(dir => files(root, dir, file => file.endsWith(".manifest")));
  for (const manifest of manifests) {
    const fields = read(root, manifest).split(/\r?\n/u).map((line) => line.trim());
    const values = (name) => fields.filter((line) => new RegExp(`^${name}\\s`, "u").test(line))
      .map((line) => line.slice(name.length).trim());
    const outputs = values("zdll");
    if (!outputs.length) continue;
    const names = values("module");
    // `impl` injects source into every consumer. A shared module publishes only
    // its zdll path; the adjacent .obr belongs to the library build itself.
    const impl = values("impl");
    const [name] = names;
    if (names.length !== 1 || outputs.length !== 1 || !/^(?:[\w.-]+\/)*[\w.-]+\.zdll$/u.test(outputs[0])
        || outputs[0].split("/").includes("..") || outputs[0] !== `${name}.zdll` || impl.length) {
      throw new Error(`invalid installed module manifest ${manifest}`);
    }
    declared.add(name);
    const sources = [manifest === "Driver/Nic/nic.manifest" ? "Driver/Nic/niclib.obr" : manifest.replace(/\.manifest$/u, ".obr")];
    add({ id: `lib/${name}`, role: "shared-library", sources, output: `lib/${name}.zdll`,
      format: "shared", manifest, moduleFlags: ["-module-name", name, "-module-version", values("version")[0] ?? "0.0.0",
        "-module-abi", values("abi")[0] ?? "1"] });
  }
  for (const [name, source] of Object.entries(unmanifestedLibraries)) {
    if (declared.has(name)) continue;
    add({ id: `lib/${name}`, role: "shared-library", sources: [source], output: `lib/${name}.zdll`, format: "shared" });
  }
  return expected;
}

export function buildInventory(root, { guest = guestTargets, firmware = firmwareTargets } = {}) {
  // Planning only. The logical root never needs to exist and is never walked.
  const guestRoot = path.resolve(root, "__inventory_guest_root__");
  const binFiles = files(root, bin, (file) => /\.(?:obr|mr)$/u.test(file));
  const expected = expectedGuestImages(root, binFiles);
  const expectedFirmware = new Map(FirmwareStages.map((stage) => [stage, {
    id: stage, role: "firmware", sources: [`ZerOS-PRO/Boot/${stage}.obr`], format: "executable",
    output: `Toolchain/Zap/${stage}`,
  }]));
  const guestPlan = indexed(guest(root, { root: guestRoot }), (item) => item.id, "guest target");
  const firmwarePlan = indexed(firmware(root), (item) => item.id, "firmware target");
  requireKeys(guestPlan, expected, "guest targets versus entry points, manifests and wired consumers");
  requireKeys(firmwarePlan, expectedFirmware, "ROM targets versus firmware provisioning stages");

  const corpus = json(root, corpusFile);
  if (corpus.schema !== "zeros.ztrace.corpus/1") throw new Error(`invalid ZTrace corpus schema: ${corpus.schema}`);
  const samples = indexed(corpus.commands, (item) => item.name, "ZTrace command");
  const commandNames = new Set([...expected.values()].filter((item) => item.role === "command").map((item) => path.posix.basename(item.id)));
  requireKeys(samples, commandNames, "ZTrace commands versus source entry points");
  const formats = indexed(json(root, formatsFile).formats.filter((entry) => entry.magic === "ZBIN" && entry.status === "current"),
    (entry) => entry.kind, "current ZBIN format");

  const sourceFiles = new Map();
  function source(file) {
    if (!sourcePath(file)) throw new Error(`non-product inventory source: ${file}`);
    if (!sourceFiles.has(file)) {
      const bytes = fs.readFileSync(path.join(root, file));
      sourceFiles.set(file, { path: file, bytes: bytes.length, sha256: digest(bytes), text: bytes.toString("utf8") });
    }
    return sourceFiles.get(file);
  }

  function artifact(target, contract, outputRoot) {
    const { id, role, output } = contract;
    const targetOutput = target.output ? relative(outputRoot, target.output) : null;
    const aliases = (target.aliases ?? []).map((file) => relative(outputRoot, file));
    const sources = target.sources.map((file) => relative(root, file));
    const manifest = target.manifest ? relative(root, target.manifest) : undefined;
    const format = formats.get(contract.format);
    const flags = target.linkFlags ?? [];
    const linkRoleFlags = flags.filter((flag) => ["-shared", "-driver"].includes(flag));
    const roleFlags = role === "shared-library" ? ["-shared"] : role === "driver" ? ["-driver"] : [];
    if (!format || target.kind !== format.kindCode || !isDeepStrictEqual(linkRoleFlags, roleFlags)
        || Boolean(target.driver) !== (role === "driver") || Boolean(target.temporary) !== (output === null)) {
      throw new Error(`${id}: build kind, role flags or install policy do not match ${role} / ZBIN ${contract.format}`);
    }
    if (targetOutput !== output || !isDeepStrictEqual(aliases, contract.aliases ?? [])
        || target.outputName !== contract.outputName || manifest !== contract.manifest) {
      throw new Error(`${id}: output, aliases or manifest do not match the ${role} declaration`);
    }
    if (sources[0] !== contract.sources[0] || contract.sources.some((file) => !sources.includes(file))
        || (manifest && !isDeepStrictEqual(sources, contract.sources))) {
      throw new Error(`${id}: sources do not match the ${role} entry point or module declaration`);
    }
    const buildFlags = role === "firmware" ? [] : id === "kernel" ? kernelZbinArgs : ["-zbin"];
    const commandFlags = [...buildFlags, ...target.flags];
    if (!commandFlags.includes("-zbin") || commandFlags.some((flag) => /^(?:--?legacy|-flat|-slot|-pie)$/u.test(flag))
        || !isDeepStrictEqual(commandFlags.filter((flag) => ["-shared", "-driver"].includes(flag)), roleFlags)
        || (contract.moduleFlags && !isDeepStrictEqual(flags, [...roleFlags, ...contract.moduleFlags]))) {
      throw new Error(`${id}: compiler flags do not match current ZBIN link role`);
    }
    const includes = target.includes.map((dir) => relative(root, dir));
    const excludedInclude = includes.find((dir) => !sourcePath(dir));
    if (excludedInclude !== undefined) throw new Error(`${id}: non-product include directory in build plan: ${excludedInclude}`);
    const actualIncludes = commandFlags.flatMap((flag, index) => flag === "-I" ? [relative(root, commandFlags[index + 1])] : []);
    if (!isDeepStrictEqual(actualIncludes, includes)) throw new Error(`${id}: compiler include flags differ from build plan`);
    if (target.driverMeta && (role !== "driver" || relative(outputRoot, target.driverMetaOutput) !== `${output}.drvmeta`)) {
      throw new Error(`${id}: driver metadata does not match the installed driver image`);
    }
    for (const file of sources) source(file);
    if (manifest) source(manifest);
    const name = path.posix.basename(id);
    const sample = role === "command" ? samples.get(name) : null;
    if (sample && (typeof sample.command !== "string" || !sample.command.trim()
        || !Number.isInteger(sample.exit) || sample.exit < 0 || sample.exit > 255)) {
      throw new Error(`invalid ZTrace case for ${name}`);
    }
    const options = ["command", "app", "shell"].includes(role) ? optionLiterals(source(sources[0]).text) : [];
    return {
      id, role, sources, output, aliases, ...(output === null ? { stagingName: target.outputName } : {}),
      destination: output === null ? "staging-only" : role === "firmware" ? "ROM build directory" : "guest root",
      image: { format: format.magic, kind: format.kind, kindCode: format.kindCode, versions: format.versions },
      // obrc aggregates the source files into an image even for a temporary check;
      // those images are validated in staging, then discarded rather than installed.
      link: { tool: "obrc", mode: "source-to-image", flags,
        compilerFlags: commandFlags.filter((flag, index) => flag !== "-I" && commandFlags[index - 1] !== "-I"),
        debug: Boolean(target.debug) },
      includes,
      ...(manifest ? { manifest } : {}),
      ...(target.driverMeta ? { driverMetadata: { output: `${output}.drvmeta`, index: "drivers/drivers.index", ...target.driverMeta } } : {}),
      options,
      ...(sample ? { example: { file: corpusFile, command: sample.command, expectedExit: sample.exit } } : {}),
    };
  }

  const artifacts = [...[...guestPlan.values()].map((target) => artifact(target, expected.get(target.id), guestRoot)),
    ...[...firmwarePlan.values()].map((target) => artifact(target, expectedFirmware.get(target.id), root))]
    .sort((a, b) => a.id.localeCompare(b.id, "en"));
  const installed = indexed(artifacts.filter((item) => item.destination === "guest root")
    .flatMap((item) => [item.output, ...item.aliases]), (file) => file.toLowerCase(), "installed image path");
  for (const file of RequiredBootImages) {
    if (!installed.has(file.toLowerCase())) throw new Error(`required provisioning image not built: ${file}`);
  }

  const direct4096Hits = binFiles.filter((file) => direct4096.test(code(source(file).text)));
  if (direct4096Hits.length) throw new Error(`direct 4096L I/O requests: ${direct4096Hits.join(", ")}`);
  return {
    schema: "zeros.migration.command-inventory/2",
    inputs: { guestPlan: "Toolchain/Build/Plan.mjs", formats: formatsFile, corpus: corpusFile,
      provisioning: "ZerOS-PRO/Hardware/Nas/Server/provision-images.mjs" },
    verification: { gate, commandContract, optionRejection, blockIo: "Toolchain/command-stream-block.test.mjs",
      imageRejection: "Toolchain/image-contract.test.mjs" },
    summary: { guestTargets: guestPlan.size, romTargets: firmwarePlan.size, commands: commandNames.size,
      installedImages: installed.size, binSources: binFiles.length, sourceFiles: sourceFiles.size },
    blockIo: { scanned: binFiles,
      usesIoOctets: binFiles.filter((file) => /\bioOctets\s*\(/u.test(code(source(file).text))),
      semantic4096Sites: binFiles.filter((file) => /\b4096L\b/u.test(code(source(file).text))) },
    sourceFiles: [...sourceFiles.values()].map(({ path: file, bytes, sha256 }) => ({ path: file, bytes, sha256 }))
      .sort((a, b) => a.path.localeCompare(b.path, "en")),
    artifacts,
  };
}

export function validateCommandInventory(inventory, root) {
  validateSnapshot(inventory, buildInventory(root));
}

export function renderMarkdown(inventory) {
  const { summary, artifacts, verification } = inventory;
  return [
    "# 当前命令与构建制品清单", "",
    "> 机器可读：[CommandInventory.json](./CommandInventory.json)", "",
    `默认计划含 ${summary.guestTargets} 个客机目标、${summary.romTargets} 个 ROM 目标、${summary.commands} 条命令和 ${summary.installedImages} 个客根安装路径（含别名）。`,
    "目标与源码入口、安装模块声明及制备契约交叉核对。此清单描述构建计划；文件头、装载与依赖闭包由验收实际验证。", "",
    "| 目标 | 角色 | ZBIN kind | 链接参数 | 输出 |", "| --- | --- | --- | --- | --- |",
    ...artifacts.map((item) => `| \`${item.id}\` | ${item.role} | ${item.image.kindCode} (${item.image.kind}) | ${item.link.flags.length ? `\`${item.link.flags.join(" ")}\`` : "默认"} | ${item.output ? `\`${item.output}\`` : `\`${item.stagingName}\`（仅暂存）`} |`),
    "", "命令选项是源码字面量，退出状态是 ZTrace 用例的预期值；未知选项及错误状态语义见 [命令接口](../Protocol/Software/CommandInterface.md)。",
    `可单独运行的未知选项回归案例：${verification.optionRejection.map((test) => `\`${test}\``).join("、")}。`,
    `流式 I/O 检查覆盖 ${summary.binSources} 份 Bin 源，固定 4 KiB I/O 请求会拒绝生成；语义常数另记。`,
    "", "完整验收：", "", "```sh", verification.gate, "```", "",
  ].join("\n");
}

runInventoryCli(import.meta.url, "CommandInventory", buildInventory, renderMarkdown);
