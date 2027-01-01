/**
 * ZerOS-PRO 工具链 · Vite 配置
 *
 * 职责：仅服务编译 / 开发服 / 产物输出。
 * 产品源码在 ../ZerOS-PRO，禁止把依赖与 Dist 写入产品树。
 */
import { firmwareTargets, resolveObrc } from "./Build/Plan.mjs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

const toolchainDir: string = path.dirname(fileURLToPath(import.meta.url));
const repoRoot: string = path.resolve(toolchainDir, "..");
const productRoot: string = path.resolve(repoRoot, "ZerOS-PRO");
const displayRoot: string = path.resolve(productRoot, "Hardware/Display");

/**
 * 主板线程和内存线程之间的共享信箱要求页面跨源隔离。这是宿主头，不是硬件协议。
 */
function isolationHeaders(): Record<string, string> {
  return {
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
  };
}

const boardDispatch = path.resolve(productRoot, "Hardware/Motherboard/Host/BoardDispatch.ts");
const memoryDispatch = path.resolve(productRoot, "Hardware/Memory/Host/MemoryDispatch.ts");
const cpuDispatch = path.resolve(productRoot, "Hardware/Cpu/Host/CpuDispatch.ts");
const coreDispatch = path.resolve(productRoot, "Hardware/Cpu/Host/CoreDispatch.ts");
const gpuDispatch = path.resolve(productRoot, "Hardware/Gpu/Host/GpuDispatch.ts");

/**
 * 构建时把两条线程的入口打成独立脚本，并改写引导里的模块地址。
 * 开发服仍按 TypeScript 源文件地址装载，不在这里改。
 */
function threadEntryPlugin(): Plugin {
  return {
    name: "zeros-thread-entry",
    apply: "build",
    enforce: "pre",
    transform(code: string, id: string): string | null {
      const file = id.split("?")[0] ?? id;
      if (!file.endsWith("QueuedWorker.ts")) {
        return null;
      }
      return code
        .replaceAll('"./BoardDispatch.ts"', '"./BoardDispatch.js"')
        .replaceAll('"../../Memory/Host/MemoryDispatch.ts"', '"./MemoryDispatch.js"')
        .replaceAll('"../../Cpu/Host/CpuDispatch.ts"', '"./CpuDispatch.js"')
        .replaceAll('"../../Cpu/Host/CoreDispatch.ts"', '"./CoreDispatch.js"')
        .replaceAll('"../../Gpu/Host/GpuDispatch.ts"', '"./GpuDispatch.js"');
    },
  };
}

/**
 * 源码正文只有画布。模块脚本由工具链在提供页面时插入，不属于显示器内容。
 */
function displayHostPlugin(): Plugin {
  return {
    name: "zeros-display-host",
    transformIndexHtml: {
      order: "pre",
      handler(html: string): string {
        const script = '<script type="module" src="./Host/PageHost.ts"></script>';
        if (html.includes(script)) {
          return html;
        }
        return html.replace("</body>", `${script}</body>`);
      },
    },
  };
}

const firmwareModule = "zeros-boot-firmware";
const firmwareResolved = "\0zeros-boot-firmware";

/** 从共享构建计划生成三份 ZBIN ROM。测试可将产物定向到独立目录。 */
function obrFirmwarePlugin(): Plugin {
  const directory = process.env["ZEROS_FIRMWARE_DIR"];
  const prebuilt = process.env["ZEROS_FIRMWARE_PREBUILT"] === "1";
  if (prebuilt && !directory) throw new Error("ZEROS_FIRMWARE_PREBUILT requires ZEROS_FIRMWARE_DIR");
  const outputDir = path.resolve(directory || path.join(toolchainDir, "Zap"));
  const jobs = firmwareTargets(repoRoot).map((job) => ({ ...job, output: path.join(outputDir, job.name) }));

  const compile = (): void => {
    const compiler = resolveObrc(repoRoot);
    if (!existsSync(compiler)) {
      throw new Error(`找不到宿主编译器 ${compiler}。请在当前系统用 C++20 编译 Compiler/ObrCompiler。`);
    }
    mkdirSync(outputDir, { recursive: true });
    for (const job of jobs) {
      const result = spawnSync(
        compiler,
        [...job.sources, ...job.flags,
          "-I", path.join(repoRoot, "Compiler/ObrCompiler/lib"), "-o", job.output],
        { encoding: "utf8" },
      );
      if (result.status !== 0) {
        const detail = (result.stderr || result.stdout || result.error?.message || "obrc 失败").trim();
        throw new Error(detail);
      }
      const bytes = readFileSync(job.output);
      if (bytes.length < 64 || bytes.toString("latin1", 0, 4) !== "ZBIN" || bytes.readUInt16LE(4) !== 1 || bytes.readUInt16LE(6) !== 1
        || bytes.readBigUInt64LE(8) !== BigInt(bytes.length)) {
        throw new Error(`Invalid firmware executable: ${job.name}`);
      }
    }
  };

  type Site = [number, number, string, number, string];
  function compactSites(binaryPath: string): Site[] {
    const debug = readFileSync(`${binaryPath}.debug`, "utf8");
    const start = debug.indexOf("\n");
    if (debug.slice(0, start).trim() !== "obr-zbin-debug 1") throw new Error("Invalid firmware debug map");
    const map = JSON.parse(debug.slice(start + 1)) as {
      entries: { instruction: number; file: string; line: number; function: string }[];
    };
    const sites: Site[] = [];
    for (const item of map.entries) {
      if (!item.file || !item.function || item.line < 1) continue;
      const file = path.win32.basename(item.file);
      const last = sites.at(-1);
      if (last && last[1] === item.instruction && last[2] === file && last[3] === item.line && last[4] === item.function) {
        last[1]++;
      } else {
        sites.push([item.instruction, item.instruction + 1, file, item.line, item.function]);
      }
    }
    return sites;
  }

  return {
    name: "zeros-obr-firmware",
    buildStart(): void {
      if (!prebuilt) compile();
    },
    configureServer(server): void {
      if (prebuilt) return;
      const watched = jobs.flatMap((job) => [...job.sources, ...job.includes]);
      watched.push(path.join(productRoot, "Boot"), path.join(repoRoot, "Compiler/ObrCompiler/lib/obr"), path.join(repoRoot, "Driver/Display"));
      server.watcher.add(watched);
    },
    resolveId(id: string): string | null {
      if (id === firmwareModule) {
        return firmwareResolved;
      }
      return null;
    },
    load(id: string): string | null {
      if (id !== firmwareResolved) {
        return null;
      }
      return jobs
        .map((job): string => {
          const bytes = `export const ${job.exportName} = ${JSON.stringify(Array.from(readFileSync(job.output)))};`;
          const sites = `export const ${job.exportName}Sites = ${JSON.stringify(prebuilt ? [] : compactSites(job.output))};`;
          return `${bytes}\n${sites}`;
        })
        .join("\n");
    },
    handleHotUpdate(context) {
      if (prebuilt) return undefined;
      const file = context.file.split("?")[0] ?? context.file;
      if (!file.endsWith(".obr") && !file.endsWith(".mr")) {
        return undefined;
      }
      compile();
      const firmware = context.server.moduleGraph.getModuleById(firmwareResolved);
      if (firmware) {
        context.server.moduleGraph.invalidateModule(firmware);
      }
      context.server.ws.send({ type: "full-reload" });
      return [];
    },
  };
}

export default defineConfig({
  root: displayRoot,
  publicDir: false,
  plugins: [obrFirmwarePlugin(), threadEntryPlugin(), displayHostPlugin()],
  resolve: {
    alias: {
      "@ZerOS-PRO": productRoot,
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    headers: isolationHeaders(),
    fs: {
      allow: [repoRoot, productRoot, toolchainDir, displayRoot],
    },
  },
  preview: {
    headers: isolationHeaders(),
  },
  build: {
    outDir: path.resolve(toolchainDir, "Dist"),
    emptyOutDir: true,
    modulePreload: false,
    rollupOptions: {
      preserveEntrySignatures: "strict",
      input: {
        index: path.resolve(displayRoot, "index.html"),
        BoardDispatch: boardDispatch,
        MemoryDispatch: memoryDispatch,
        CpuDispatch: cpuDispatch,
        CoreDispatch: coreDispatch,
        GpuDispatch: gpuDispatch,
      },
      output: {
        entryFileNames(chunkInfo): string {
          if (
            chunkInfo.name === "BoardDispatch"
            || chunkInfo.name === "MemoryDispatch"
            || chunkInfo.name === "CpuDispatch"
            || chunkInfo.name === "CoreDispatch"
            || chunkInfo.name === "GpuDispatch"
          ) {
            return "assets/[name].js";
          }
          return "assets/[name]-[hash].js";
        },
        chunkFileNames: "assets/[name]-[hash].js",
      },
    },
  },
});
