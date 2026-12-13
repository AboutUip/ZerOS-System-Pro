/**
 * @module ZerOS.Hardware.Shell.ReferenceShellProvider
 * @description 官方 shell 桥插头
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 把这一份 shell 桥装成扩展口能 Bind 的插头。
 * Load 与 Boot 不连接 Node。服务没启动时，下一次命令交换返回未就绪。
 * 字交换立刻返回 8 个 0，给仍在询问鼠标口的循环一个空队列，不执行命令。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. ReferenceShellProvider
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import type { ZerOS as ExpansionProviderRoot } from "../../Motherboard/Slot/Expansion/ExpansionProvider";
import { ZerOS as ConfigRoot } from "../Config/ShellConfig";
import { ZerOS as StatusRoot } from "../Enum/ShellStatus";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Shell {
      const Protocol = ConfigRoot.Hardware.Shell.ShellConfig.Protocol;
      const ExchangeProtocol = ConfigRoot.Hardware.Shell.ShellConfig.ExchangeProtocol;
      const NotReady = StatusRoot.Hardware.Shell.ShellStatus.NotReady;

      /**
       * 官方参考 shell 桥。
       * 命令只走 Offer。Exchange 不解释鼠标字，也不访问 Node。
       */
      export const ReferenceShellProvider: ExpansionProviderRoot.Hardware.Motherboard.Slot.ExpansionProvider = {
        ProviderId: "ZerOS-Reference-Shell",
        ProviderVendor: "ZerOS-Team",
        ActiveProtocol: ExchangeProtocol,
        DeviceProtocol: Protocol,
        Load(): void {
          return;
        },
        Boot(): void {
          return;
        },
        Exchange(_direction: number, _payload: Uint8Array): Uint8Array {
          return new Uint8Array(8);
        },
        Offer(_request: Uint8Array, _replyMax: number): Promise<{ readonly status: number; readonly bytes: Uint8Array }> {
          /* 命令从页面进 ZerOS 壳。客程序这边的 offer 不转去宿主 cmd。 */
          return Promise.resolve({ status: NotReady, bytes: new Uint8Array(0) });
        },
      };
    }
  }
}
