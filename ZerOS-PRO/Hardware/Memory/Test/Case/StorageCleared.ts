/**
 * @module ZerOS.Hardware.Memory.Test.StorageCleared
 * @description 用例 StorageCleared
 *
 * 临时总控造完之后：不许留下 0x3；正式可用的颗粒必须全 0；
 * 失败颗粒的存储体必须是空的。
 */

import { ZerOS as CellCountRoot } from "../../Structure/CellCount";
import { ZerOS as MemoryConfigRoot } from "../../Config/MemoryConfig";
import { ZerOS as UnitInitStateRoot } from "../../Enum/UnitInitState";
import { ZerOS as ResultRoot } from "../../Structure/MemoryTestCaseResult";
import { ZerOS as TemporaryRoot } from "../TemporaryMemory";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Memory {
      export function runStorageCleared(): ResultRoot.Hardware.Memory.MemoryTestCaseResult {
        const name = "StorageCleared" as const;
        try {
          const controller = TemporaryRoot.Hardware.Memory.openTemporaryController();
          const expected = CellCountRoot.Hardware.Memory.cellCountFromUnitSize(
            MemoryConfigRoot.Hardware.Memory.Config.UnitSizeBytes,
          );
          if (expected === null) {
            return ResultRoot.Hardware.Memory.memoryTestCaseResult(
              name,
              0,
              "标定展开后的 CellCount 不是 Uint32",
            );
          }
          const active = UnitInitStateRoot.Hardware.Memory.UnitInitStateCode.Active;
          const fault = UnitInitStateRoot.Hardware.Memory.UnitInitStateCode.InitFault;
          const unrecoverable =
            UnitInitStateRoot.Hardware.Memory.UnitInitStateCode.Unrecoverable;
          const unitSize = MemoryConfigRoot.Hardware.Memory.Config.UnitSizeBytes;
          if (controller.Units.size < 1) {
            return ResultRoot.Hardware.Memory.memoryTestCaseResult(name, 0, "临时总控没有颗粒");
          }
          const ordered = controller.UnitsByOrdinal;
          const step = Math.max(1, Math.floor(ordered.length / 16));
          for (let ordinal = 0; ordinal < ordered.length; ordinal += 1) {
            const unit = ordered[ordinal];
            if (unit === undefined) {
              return ResultRoot.Hardware.Memory.memoryTestCaseResult(name, 0, "颗粒序号空洞");
            }
            if (unit.InitState === active) {
              if (unit.CellCount !== expected || unit.SizeBytes !== unitSize) {
                return ResultRoot.Hardware.Memory.memoryTestCaseResult(
                  name,
                  0,
                  "正式可用颗粒的容量与标定不一致",
                );
              }
              /* 懒提交后只抽 16 颗和已提交颗粒；走字节页读，不为自检物化整颗。 */
              if (ordinal === 0 || ordinal === ordered.length - 1 || ordinal % step === 0 || unit.IsCommitted) {
                const samples = [0, Math.min(4096, unit.SizeBytes - 1), unit.SizeBytes - 1];
                for (const index of samples) {
                  const probe = new Uint8Array(1);
                  unit.ReadBytes(index, probe, 0, 1);
                  const octet = probe[0];
                  if (octet === undefined || octet !== 0) {
                    return ResultRoot.Hardware.Memory.memoryTestCaseResult(
                      name,
                      0,
                      `八位组 ${String(index)} 不是 0`,
                    );
                  }
                }
              }
            } else if (unit.InitState === fault || unit.InitState === unrecoverable) {
              if (unit.CellCount !== 0 || unit.SizeBytes !== 0) {
                return ResultRoot.Hardware.Memory.memoryTestCaseResult(
                  name,
                  0,
                  "失败颗粒仍保留了存储体",
                );
              }
            } else {
              return ResultRoot.Hardware.Memory.memoryTestCaseResult(
                name,
                0,
                `颗粒停在 ${String(unit.InitState)}，阶段 D 之后不应留下该状态`,
              );
            }
          }
          return ResultRoot.Hardware.Memory.memoryTestCaseResult(name, 1, "");
        } catch (caught: unknown) {
          return ResultRoot.Hardware.Memory.memoryTestCaseResult(
            name,
            0,
            caught instanceof Error ? caught.message : String(caught),
          );
        }
      }
    }
  }
}
