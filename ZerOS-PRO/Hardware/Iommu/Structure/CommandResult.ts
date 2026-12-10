/**
 * @module ZerOS.Hardware.Iommu.CommandResult
 * @description 宿主命令的结果
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 绑定、装映射、分配 IOVA 和释放页表的结果。
 * 这些不是客机系统调用，也不是 MMIO。自检用它们直接操作这一台设备。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 绑定与映射
 *   2. 翻译
 *   3. 释放
 */

import type { ZerOS as FaultRoot } from "../Enum/FaultReason";
import type { ZerOS as ReasonRoot } from "../Enum/HostReason";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Iommu {
      /* ------------------------------------------------------------------ */
      /* 1. 绑定与映射                                                       */
      /* ------------------------------------------------------------------ */

      /** `bind` 的结果。成功时带上分配到的域号。 */
      export type BindResult =
        | { readonly ok: true; readonly domain: number }
        | { readonly ok: false; readonly reason: ReasonRoot.Hardware.Iommu.BindReasonCode };

      /** 装映射或种下一份原始页表项的结果。 */
      export type MapResult =
        | { readonly ok: true }
        | { readonly ok: false; readonly reason: ReasonRoot.Hardware.Iommu.MapReasonCode };

      /** 首适配分配的结果。成功时 IOVA 已按页对齐，后面留了一页保护页。 */
      export type AllocResult =
        | { readonly ok: true; readonly iova: number; readonly bytes: number }
        | { readonly ok: false; readonly reason: ReasonRoot.Hardware.Iommu.MapReasonCode };

      /* ------------------------------------------------------------------ */
      /* 2. 翻译                                                             */
      /* ------------------------------------------------------------------ */

      /**
       * 翻译失败。
       * 前四类是页表故障；`bad-domain` / `unbound` 是域号本身不合法，不会冻住别人的域。
       */
      export type TranslateFault =
        | FaultRoot.Hardware.Iommu.FaultReasonCode
        | "bad-domain"
        | "unbound";

      /** `translate` 的结果。成功时 `pa` 含页内偏移。 */
      export type TranslateResult =
        | { readonly ok: true; readonly pa: number }
        | { readonly ok: false; readonly reason: TranslateFault };

      /* ------------------------------------------------------------------ */
      /* 3. 释放                                                             */
      /* ------------------------------------------------------------------ */

      /** 释放页表、解绑、记下设备复位或重建域的结果。 */
      export type StepResult =
        | { readonly ok: true }
        | { readonly ok: false; readonly reason: ReasonRoot.Hardware.Iommu.StepReasonCode };
    }
  }
}
