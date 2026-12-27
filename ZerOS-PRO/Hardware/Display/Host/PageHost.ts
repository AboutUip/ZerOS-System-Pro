/**
 * @file PageHost.ts
 * @desc 这一页的启动顺序：先接上显示器并封印页面，再动态加载主板上电入口。
 *       静态导入会把主板加电提前到画布出现之前。
 */

import { ZerOS as DisplayRoot } from "../Bootstrap/Display";
import { ZerOS as FollowRoot } from "./FollowWindow";
import { ZerOS as SealRoot } from "./DomSeal";
import { ZerOS as DisplaySelfCheckRoot } from "../Test/DisplaySelfCheck";
import { ZerOS as AcceptGpuFrameRoot } from "./AcceptGpuFrame";
import { ZerOS as PublishKeyboardRoot } from "./PublishKeyboard";
import { ZerOS as ShellSessionRoot } from "../../Shell/Host/ShellSession";
import { ZerOS as PublishPointerRoot } from "./PublishPointer";
import { ZerOS as MotherboardRoot } from "../../Motherboard/Bootstrap/Motherboard";
import { ZerOS as NasRuntimeRoot } from "../../Nas/Bootstrap/NasRuntime";
import { ZerOS as PageCoreStopRoot } from "../../Cpu/Host/PageCoreStop";
import { ZerOS as FlagRoot } from "../../Debug/Config/DebugFlag";
import { ZerOS as SurfaceRoot } from "../../Debug/Host/DebugSurface";
import { type ZerOS as FaultRoot } from "../../Cpu/Structure/FaultRecord";
import { type ZerOS as StopRoot } from "../../Cpu/Structure/CoreStop";
import { ZerOS as BootTraceRoot } from "../../Debug/Host/BootTrace";
import { ZerOS as DebugMapRoot } from "../../Debug/Host/DebugMap";
import { ZerOS as TracePageRoot } from "../../Diagnostics/Host/TracePage";
import { ZerOS as TraceReportRoot } from "../../Diagnostics/Host/TraceReport";
import { ZerOS as PerfProbeRoot } from "../../Diagnostics/Host/PerfProbePage";
import { type ZerOS as PerfProbeEntryRoot } from "../../Diagnostics/Structure/PerfProbeEntry";
import { type ZerOS as EntryRoot } from "../../Diagnostics/Structure/TraceEntry";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Display {
      type DebugSiteRun = DebugMapRoot.Hardware.Debug.DebugSiteRun;
      type PerfProbeSnapshot = PerfProbeEntryRoot.Hardware.Diagnostics.PerfProbeSnapshot;
      const parseDebugText = DebugMapRoot.Hardware.Debug.parseDebugText;
      const readTraceText = NasRuntimeRoot.Hardware.Nas.readNasText;

      interface DebugMapWindow {
        __zerosDebugMaps?: ReadonlyMap<number, readonly DebugSiteRun[]>;
        __zerosDebugMapsStatus?: string;
      }

      /** 读两份对照表：core 2 是原生内核，core 6 是壳。失败时保持空表。 */
      async function loadTraceMaps(): Promise<void> {
        const state = globalThis as DebugMapWindow;
        state.__zerosDebugMapsStatus = "loading";
        const [kernel, shell] = await Promise.all([
          readTraceText("/kernel/start.debug"),
          readTraceText("/os/sh.debug"),
        ]);
        const maps = new Map<number, readonly DebugSiteRun[]>();
        let kernelRuns = 0;
        let shellRuns = 0;
        if (kernel !== null) {
          const runs = parseDebugText(kernel);
          kernelRuns = runs.length;
          if (runs.length > 0) {
            maps.set(2, runs);
          }
        }
        if (shell !== null) {
          const runs = parseDebugText(shell);
          shellRuns = runs.length;
          if (runs.length > 0) {
            maps.set(6, runs);
          }
        }
        state.__zerosDebugMaps = maps;
        state.__zerosDebugMapsStatus = `kernel=${kernel === null ? "null" : String(kernel.length)}/${String(kernelRuns)} shell=${shell === null ? "null" : String(shell.length)}/${String(shellRuns)}`;
      }

      /** 找到唯一画布，启动显示器，然后才允许机器加电。 */
      function openDisplayPage(): void {
        BootTraceRoot.Hardware.Debug.markBoot("page");
        const canvas = document.querySelector("canvas");
        if (!(canvas instanceof HTMLCanvasElement)) {
          throw new Error("[ZerOS.Hardware.Display.PageHost] 页面没有画布");
        }
        DisplayRoot.Hardware.Display.Display.Attach(canvas);
        const display = DisplayRoot.Hardware.Display.Display;
        /* 5952 表示装入完成，6336 才是最后一帧固件画面已经交付。
           在终端第一笔之前归还画布，不能等到壳报告 prompt 才归还：
           黑色终端和加载帧角上的颜色相同，依赖颜色会丢掉第一幅终端帧。 */
        let handedOff = false;
        BootTraceRoot.Hardware.Debug.onBootMark((name): void => {
          if (handedOff) {
            return;
          }
          if (name === "boot-loading" || name === "flag-done") {
            display.BeginLoading();
            return;
          }
          if (name === "flag-ack" || name === "pen-ack" || name === "prompt") {
            handedOff = true;
            display.EndLoading();
          }
        });
        MotherboardRoot.Hardware.Motherboard.Motherboard.PublishPanel(display.Width, display.Height, display.Hertz);
        /* 键盘先接上，封印才不会先于 insertText 监听把 beforeinput 丢掉。 */
        PublishKeyboardRoot.Hardware.Display.publishKeyboard();
        ShellSessionRoot.Hardware.Shell.startShellSession();
        SealRoot.Hardware.Display.sealHostPage(canvas);
        PublishPointerRoot.Hardware.Display.publishPointer();
        const runDisplaySelfCheck = DisplaySelfCheckRoot.Hardware.Display.runDisplaySelfCheck;
        const acceptGpuFrame = AcceptGpuFrameRoot.Hardware.Display.acceptGpuFrame;
        const acceptGpuBitmap = AcceptGpuFrameRoot.Hardware.Display.acceptGpuBitmap;
        const page = MotherboardRoot.Hardware.Motherboard.Motherboard;
        const saveDisplaySize = NasRuntimeRoot.Hardware.Nas.saveDisplaySize;
        const installWindowFollow = FollowRoot.Hardware.Display.installWindowFollow;
        /** 固定档按物理像素一比一显示；auto 由 FollowWindow 用 100% CSS 铺满视口。 */
        function showFixedCanvas(target: HTMLCanvasElement, width: number, height: number): void {
          const ratio = Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
            ? window.devicePixelRatio
            : 1;
          target.style.display = "block";
          target.style.width = `${String(width / ratio)}px`;
          target.style.height = `${String(height / ratio)}px`;
        }
        showFixedCanvas(canvas, display.Width, display.Height);
        /* auto 跟窗口；固定档仍走原来的换帧。监听在 install 里，这里只把结果交给显示器。 */
        const windowFollow = installWindowFollow(canvas, {
          current: (): { readonly width: number; readonly height: number } => ({
            width: display.Width,
            height: display.Height,
          }),
          submit: (width, height, ticket): void => {
            page.ResizeFrame(width, height, ticket);
          },
          persist: (width, height, followWindow): void => {
            void saveDisplaySize(width, height, followWindow);
          },
          apply: (width, height, followWindow): void => {
            display.SetResolution(width, height);
            page.PublishPanel(width, height, display.Hertz);
            if (!followWindow) {
              showFixedCanvas(canvas, width, height);
            }
            void saveDisplaySize(width, height, followWindow);
          },
        });
        page.WhenPanel((width, height, follow, ticket): void => {
          try {
            windowFollow.onPanelSize(width, height, follow, ticket);
          } catch {
            return;
          }
        });
        page.WhenPanelArm((): void => {
          windowFollow.onPanelArm();
        });
        page.WhenFrame((frameWidth, frameHeight, pixels, bitmap, originX, originY, scroll): void => {
          try {
            if (scroll !== undefined && scroll.length >= 4) {
              display.ShiftBands(scroll);
            }
            if (bitmap !== null) {
              acceptGpuBitmap(frameWidth, frameHeight, bitmap, originX ?? 0, originY ?? 0);
              return;
            }
            if (pixels !== null) {
              acceptGpuFrame(frameWidth, frameHeight, pixels);
            }
          } catch {
            return;
          }
        });
        try {
          runDisplaySelfCheck();
        } catch {
          return;
        }
        const readCoreStop = PageCoreStopRoot.Hardware.Cpu.readCoreStop;
        const setDebugEnabled = FlagRoot.Hardware.Debug.setDebugEnabled;
        const readBootOctet = NasRuntimeRoot.Hardware.Nas.readBootOctet;
        const saveBootOctet = NasRuntimeRoot.Hardware.Nas.saveBootOctet;
        type FaultRecord = FaultRoot.Hardware.Cpu.FaultRecord;
        type CoreStop = StopRoot.Hardware.Cpu.CoreStop;
        type TraceEntry = EntryRoot.Hardware.Diagnostics.TraceEntry;
        const hooks = {
          faults: (): readonly FaultRecord[] => page.Faults(),
          last: (): FaultRecord | null => page.LastFault(),
          stop: (ordinal: number): CoreStop | null => readCoreStop(ordinal),
          exchange: (index: number, direction: number, word: bigint): Promise<bigint> => page.Exchange(index, direction, word),
          kernelRead: (address: number, length: number): Promise<Uint8Array> => page.ReadKernel(address, length),
          irqTest: (command: unknown): Promise<unknown> => page.IrqTest(command),
          run: (lines: readonly string[]): Promise<string> => page.DebugRun(lines),
          report: (): string => TraceReportRoot.Hardware.Diagnostics.reportTrace(),
          dump: (): readonly TraceEntry[] => TracePageRoot.Hardware.Diagnostics.readTrace(),
          clear: (): void => {
            TracePageRoot.Hardware.Diagnostics.clearTrace();
          },
          status: (): ReturnType<typeof TracePageRoot.Hardware.Diagnostics.traceStatus> => TracePageRoot.Hardware.Diagnostics.traceStatus(),
          perfSnapshot: (limit = 8192): PerfProbeSnapshot => PerfProbeRoot.Hardware.Diagnostics.perfProbeSnapshot(limit),
          perfMark: (kind: number, id: number | bigint | string = 0, a: number | bigint | string = 0, b: number | bigint | string = 0, c: number | bigint | string = 0, request: number | bigint | string = 0): void => {
            PerfProbeRoot.Hardware.Diagnostics.perfMark(kind, id, a, b, c, -1, request);
          },
          perfClear: (): void => {
            PerfProbeRoot.Hardware.Diagnostics.clearPerfProbe();
          },
        };
        /**
         * 已经挂上的那一档。null 表示还没按文件或固件摆过。
         * 同一档再来一次就不再改全局对象，免得把控制台里已经拿住的入口换掉。
         */
        let applied: boolean | null = null;
        /** 固件已经写过开关。之后到达的启动读取不再把新的一档盖回旧文件。 */
        let sawFirmware = false;
        function applyDebugSwitch(on: boolean): void {
          setDebugEnabled(on);
          if (applied === on) {
            return;
          }
          applied = on;
          if (on) {
            page.Trace(TracePageRoot.Hardware.Diagnostics.openTracePage());
            const perfSetting = new URLSearchParams(location.search).get("perf");
            if (perfSetting === "off") {
              page.PerfProbe(null);
              PerfProbeRoot.Hardware.Diagnostics.closePerfProbePage();
            } else {
              const perfMode = perfSetting === "counter" ? 1 : 0;
              page.PerfProbe(PerfProbeRoot.Hardware.Diagnostics.openPerfProbePage(perfMode));
            }
            void loadTraceMaps();
          } else {
            /* 调试关闭时仍保留一张只记提示符计数和退出码的页；shell 桥靠它判断命令完成。 */
            page.Trace(TracePageRoot.Hardware.Diagnostics.openTracePage(true));
            (globalThis as DebugMapWindow).__zerosDebugMaps = new Map();
            page.PerfProbe(null);
            PerfProbeRoot.Hardware.Diagnostics.closePerfProbePage();
          }
          /* 关闭时摘掉入口。打开时全局和被封住的控制台各有一份。 */
          SurfaceRoot.Hardware.Debug.installDebugSurface(globalThis, on, hooks);
          try {
            SurfaceRoot.Hardware.Debug.installDebugSurface(console, on, hooks);
          } catch {
            /* 控制台对象不允许再挂属性时，全局入口仍然在。 */
          }
        }
        applyDebugSwitch(false);
        page.WhenDebugSwitch((on): void => {
          sawFirmware = true;
          applyDebugSwitch(on);
          /* 固件不占客机会话。这一位由页面写进 /boot/debug。 */
          void saveBootOctet("/boot/debug", on ? 1 : 0);
        });
        void readBootOctet("/boot/debug").then((byte): void => {
          if (sawFirmware || byte === null) {
            return;
          }
          applyDebugSwitch(byte === 1);
        });
        /* G3-R 压测可见性验收只在显式带 ?g3r=1 时挂诊断钩子；平时页面不暴露。 */
        if (new URLSearchParams(location.search).get("g3r") === "1") {
          const host = globalThis as {
            __zerosG3R?: {
              readonly diagnostics: () => Promise<Record<string, unknown> | null>;
              readonly loseDevice: () => Promise<Record<string, unknown> | null>;
              readonly display: () => { readonly width: number; readonly height: number; readonly hertz: number };
              readonly status: () => ReturnType<typeof TracePageRoot.Hardware.Diagnostics.traceStatus>;
              readonly faultCount: () => number;
            };
          };
          host.__zerosG3R = {
            diagnostics: (): Promise<Record<string, unknown> | null> => page.G3rDiagnostics(),
            loseDevice: (): Promise<Record<string, unknown> | null> => page.G3rLoseDevice(),
            display: (): { readonly width: number; readonly height: number; readonly hertz: number } => ({
              width: display.Width,
              height: display.Height,
              hertz: display.Hertz,
            }),
            status: (): ReturnType<typeof TracePageRoot.Hardware.Diagnostics.traceStatus> =>
              TracePageRoot.Hardware.Diagnostics.traceStatus(),
            faultCount: (): number => page.Faults().length,
          };
        }
        void import("../../Motherboard/Bootstrap/FirmwarePower");
      }

      openDisplayPage();
    }
  }
}
