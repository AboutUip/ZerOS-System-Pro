/**
 * @module ZerOS.Hardware.Memory.Test.BlockPortAgrees
 * @description 用例 BlockPortAgrees
 *
 * 第 0 块有位元时，块内偏移 0 的写入必须出现在线性落点那一颗上。
 * 第 0 块长度为 0 时，偏移 0 必须记成 BlockBitOffsetOutOfRange。
 */

import { ZerOS as Uint32Root } from "../../Structure/Uint32";
import { ZerOS as ExceptionCodeRoot } from "../../Enum/ExceptionCode";
import { ZerOS as ResultRoot } from "../../Structure/MemoryTestCaseResult";
import { ZerOS as TemporaryRoot } from "../TemporaryMemory";
import { ZerOS as ExpectRoot } from "../TestExpect";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Memory {
      export function runBlockPortAgrees(): ResultRoot.Hardware.Memory.MemoryTestCaseResult {
        const name = "BlockPortAgrees" as const;
        try {
          const controller = TemporaryRoot.Hardware.Memory.openTemporaryController();
          const block = controller.Blocks[0];
          if (block?.BlockIndex !== 0) {
            return ResultRoot.Hardware.Memory.memoryTestCaseResult(name, 0, "没有第 0 块");
          }
          const zero = Uint32Root.Hardware.Memory.uint32OrThrow(0, name);
          if (block.BitLength === 0) {
            const before = controller.Exceptions.length;
            let threw = false;
            try {
              block.ReadBit(zero);
            } catch {
              threw = true;
            }
            if (
              !threw ||
              controller.Exceptions.length !== before + 1 ||
              !ExpectRoot.Hardware.Memory.lastIsAbort(
                controller.Exceptions,
                ExceptionCodeRoot.Hardware.Memory.ExceptionCodeValue.BlockBitOffsetOutOfRange,
              )
            ) {
              return ResultRoot.Hardware.Memory.memoryTestCaseResult(
                name,
                0,
                "空块没有拒绝偏移 0",
              );
            }
            return ResultRoot.Hardware.Memory.memoryTestCaseResult(name, 1, "");
          }

          // 第一个非空颗粒的第 0 位是整机第 0 位，不借用被测的线性定位。
          const unit = controller.UnitsByOrdinal.find(candidate => candidate.CellCount > 0);
          if (unit === undefined) {
            return ResultRoot.Hardware.Memory.memoryTestCaseResult(name, 0, "线性下标 0 没有落点");
          }
          block.WriteBit(zero, 1);
          const seen = unit.ReadBit(zero);
          block.WriteBit(zero, 0);
          if (seen !== 1 || unit.ReadBit(zero) !== 0) {
            return ResultRoot.Hardware.Memory.memoryTestCaseResult(
              name,
              0,
              "块内偏移 0 没有写到线性落点",
            );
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
