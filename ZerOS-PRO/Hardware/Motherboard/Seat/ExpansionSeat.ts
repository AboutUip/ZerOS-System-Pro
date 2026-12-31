/**
 * @module ZerOS.Hardware.Motherboard.ExpansionSeat
 * @description 引导时加载已经坐下的扩展设备
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 按 0 到 3 查看 4 个口。空口跳过。非空口先 Load 再 Boot。
 * 某一个口失败时，编号更大的口不再处理。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. bootExpansionPorts
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as CryptoRoot } from "../../Crypto/ActiveProvider/Provider";
import { ZerOS as CryptoConfigRoot } from "../../Crypto/Config/CryptoConfig";
import { ZerOS as NasRoot } from "../../Nas/ActiveProvider/Provider";
import { ZerOS as NasConfigRoot } from "../../Nas/Config/NasConfig";
import { ZerOS as NicRoot } from "../../Nic/ActiveProvider/Provider";
import { ZerOS as NicConfigRoot } from "../../Nic/Config/NicConfig";
import { ZerOS as ShellRoot } from "../../Shell/ActiveProvider/Provider";
import { ZerOS as ShellConfigRoot } from "../../Shell/Config/ShellConfig";
import { ZerOS as ConfigRoot } from "../Config/ExpansionConfig";
import { ZerOS as PortRoot } from "../Slot/Expansion/ExpansionPort";
import { ZerOS as DeviceBusSeatRoot } from "./DeviceBusSeat";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      const PortStateEmpty = ConfigRoot.Hardware.Motherboard.ExpansionConfig.PortStateEmpty;
      const Capacity = PortRoot.Hardware.Motherboard.Slot.Capacity;
      const Get = PortRoot.Hardware.Motherboard.Slot.Get;
      const State = PortRoot.Hardware.Motherboard.Slot.State;
      const Bind = PortRoot.Hardware.Motherboard.Slot.Bind;
      const Load = PortRoot.Hardware.Motherboard.Slot.Load;
      const Boot = PortRoot.Hardware.Motherboard.Slot.Boot;
      const NicPort = NicConfigRoot.Hardware.Nic.NicConfig.OfficialPort;
      const ActiveNicProvider = NicRoot.Hardware.Nic.ActiveNicProvider;
      const NasPort = NasConfigRoot.Hardware.Nas.NasConfig.OfficialPort;
      const ActiveNasProvider = NasRoot.Hardware.Nas.ActiveNasProvider;
      const ShellPort = ShellConfigRoot.Hardware.Shell.ShellConfig.OfficialPort;
      const ActiveShellProvider = ShellRoot.Hardware.Shell.ActiveShellProvider;
      const bootDeviceBus = DeviceBusSeatRoot.Hardware.Motherboard.bootDeviceBus;
      const seatPrefix = "[ZerOS.Hardware.Motherboard.ExpansionSeat]";

      /**
       * 引导扩展口。
       * 没有 Bind 的口保持为空，不视为失败。
       */
      export function bootExpansionPorts(): void {
        /* 动态设备总线独立于旧 provider 目录；默认虚拟键盘/指针坐通用 DeviceBus slot。 */
        bootDeviceBus();
        /* 键盘/指针走共享输入环。0 号口可选，已有设备优先。 */
        const cryptoPort = CryptoConfigRoot.Hardware.Crypto.CryptoConfig.OfficialPort;
        const hasCrypto = typeof globalThis.crypto !== "undefined";
        if (Get(cryptoPort) === null && hasCrypto && typeof globalThis.crypto.subtle !== "undefined") {
          Bind(cryptoPort, CryptoRoot.Hardware.Crypto.ActiveCryptoProvider);
        }
        /*
         * 沙盒（口 1，ZSP2）暂时不绑定，口 1 让给网卡（ZNC2）。
         * 恢复沙盒时重新引入 Sandbox/ActiveProvider/Provider 和
         * Sandbox/Config/SandboxConfig，并把这里的 Bind 换回 SandboxPort。
         */
        if (Get(NicPort) === null) {
          Bind(NicPort, ActiveNicProvider);
        }
        if (Get(NasPort) === null) {
          Bind(NasPort, ActiveNasProvider);
        }
        /* 口 3 留给 shell 桥。鼠标插头仍在，这块板不再把它坐上去。 */
        if (Get(ShellPort) === null) {
          Bind(ShellPort, ActiveShellProvider);
        }
        /* The loader needs the NAS port booted before the firmware countdown
           reaches it. Boot NAS explicitly first; a later port failure must not
           leave port 2 merely bound (state 0) and make /kernel/start unreadable. */
        if (Get(NasPort) !== null && State(NasPort) === PortStateEmpty) {
          Load(NasPort);
          Boot(NasPort);
        }
        for (let index = 0; index < Capacity(); index += 1) {
          if (Get(index) === null || State(index) !== PortStateEmpty) {
            continue;
          }
          try {
            Load(index);
            Boot(index);
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : `${seatPrefix} 扩展口引导失败`;
            throw new Error(message);
          }
        }
      }
    }
  }
}
