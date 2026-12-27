/**
 * @module ZerOS.Hardware.Memory.ChannelServer
 * @description 内存线程上的通道执行
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 主板把地址、字宽、数据放进信箱。真正调用内存端口的是这一文件，因为它和总控在同一条线程。
 * 字宽规则与主板通道一致：1 位走线性位元，8 位走八位组，16/32/64 走线性小端整数。
 * 跨颗粒的一段先按颗切开，再交给存储 Tick 的唯一入口。一颗一条通道。
 * 不创建 Worker，也不决定主板支持哪些协议。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 落点
 *   3. 读 / 写
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as MachineMemoryRoot } from "../Bootstrap/MachineMemory";
import type { ZerOS as MemoryControllerRoot } from "../Controller/MemoryController";
import { ZerOS as Uint32Root } from "../Structure/Uint32";
import { ZerOS as ChannelWidthRoot } from "../../Motherboard/Enum/ChannelWidth";
import { ZerOS as InitStateRoot } from "../Enum/UnitInitState";
import { ZerOS as TickRoot } from "./StorageTick";
import { ZerOS as MovePlanRoot } from "./SpanMovePlan";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Memory {
      type MemoryController = MemoryControllerRoot.Hardware.Memory.MemoryController;
      type Uint32 = Uint32Root.Hardware.Memory.Uint32;
      type ChannelWidth = ChannelWidthRoot.Hardware.Motherboard.ChannelWidth;

      const channelPrefix = "[ZerOS.Hardware.Motherboard.MemoryChannel]";
      const ChannelWidthBit = ChannelWidthRoot.Hardware.Motherboard.ChannelWidthBit;
      const ChannelWidthOctet = ChannelWidthRoot.Hardware.Motherboard.ChannelWidthOctet;
      const InitStateActive = InitStateRoot.Hardware.Memory.UnitInitStateCode.Active;
      const drainStorage = TickRoot.Hardware.Memory.drainStorage;
      const planSpanMove = MovePlanRoot.Hardware.Memory.planSpanMove;
      const SpanMoveChunkBytes = MovePlanRoot.Hardware.Memory.SpanMoveChunkBytes;
      type StorageWork = TickRoot.Hardware.Memory.StorageWork;

      /** 总控只存在于这条内存线程。还没发布时通道不能碰存储体。 */
      function requireController(): MemoryController {
        const controller = MachineMemoryRoot.Hardware.Memory.MachineMemory.MemoryController;
        if (controller === null) {
          throw new Error(`${channelPrefix} the memory channel has no controller`);
        }
        return controller;
      }

      /**
       * 线性字节 u64 地址落在哪一颗的哪一个八位组。
       * 按 UnitOrdinal 从 0 走。失败颗粒的 CellCount 为 0，不占位置。
       */
      function locateOctet(
        controller: MemoryController,
        address: bigint,
      ): { readonly unitOrdinal: Uint32; readonly octetIndex: Uint32 } | null {
        const place = controller.locateLinearOctet(address);
        if (place === null) {
          return null;
        }
        const index: Uint32 | null = Uint32Root.Hardware.Memory.toUint32(place.localOctet);
        if (index === null) {
          return null;
        }
        return {
          unitOrdinal: place.unit.UnitOrdinal,
          octetIndex: index,
        };
      }

      /** 字节地址对不上时用读探测，避免写路径先改掉一个八位组。 */
      function probeMissingOctet(controller: MemoryController, address: bigint): never {
        controller.ReadLinearOctet(address);
        throw new Error(`${channelPrefix} this octet is not on a byte line`);
      }

      /**
       * 执行一次通道读。
       * ChannelWidthBit（1 位）仍用位地址协议；8/16/32/64 位通道的信箱地址是字节 u64。
       * 字宽不在封闭集合里时，由调用方在主板线程上先拒绝，这里仍再查一次。
       */
      export function executeChannelRead(address: bigint, width: number): bigint {
        const accepted: ChannelWidth | null = ChannelWidthRoot.Hardware.Motherboard.toChannelWidth(width);
        if (accepted === null) {
          throw new Error(`${channelPrefix} the channel width was not 1, 8, 16, 32, or 64`);
        }
        const controller = requireController();
        if (accepted === ChannelWidthBit) {
          return BigInt(controller.ReadLinearBit(address));
        }
        if (accepted === ChannelWidthOctet) {
          const place = locateOctet(controller, address);
          if (place === null) {
            probeMissingOctet(controller, address);
          }
          return BigInt(controller.ReadOctet(place.unitOrdinal, place.octetIndex));
        }
        return controller.ReadLinearInteger(address, accepted / 8);
      }

      /** 执行一次通道写。8/16/32/64 位通道使用字节 u64 地址；非法值先拒绝。 */
      export function executeChannelWrite(address: bigint, width: number, data: bigint): void {
        const accepted: ChannelWidth | null = ChannelWidthRoot.Hardware.Motherboard.toChannelWidth(width);
        if (accepted === null) {
          throw new Error(`${channelPrefix} the channel width was not 1, 8, 16, 32, or 64`);
        }
        const controller = requireController();
        if (accepted === ChannelWidthBit) {
          let bit = 2;
          if (data === 0n) {
            bit = 0;
          } else if (data === 1n) {
            bit = 1;
          }
          controller.WriteLinearBit(address, bit);
          return;
        }
        if (accepted === ChannelWidthOctet) {
          const place = locateOctet(controller, address);
          if (place === null) {
            probeMissingOctet(controller, address);
          }
          let octet = 256;
          if (data >= 0n && data <= 255n) {
            octet = Number(data);
          }
          controller.WriteOctet(place.unitOrdinal, place.octetIndex, octet);
          return;
        }
        controller.WriteLinearInteger(address, accepted / 8, data);
      }

      /**
       * 一段八位组按颗粒切开，交给唯一的 Tick 入口。
       * address 是字节 u64 地址（主板搬运信箱的 span/move 操作已经改为字节地址）。
       * 一颗是一条通道。落在不同颗上的几份在同一拍里一起搬，能搬多少搬多少。
       */
      function moveSpan(address: bigint, bytes: Uint8Array, writing: boolean): void {
        const controller = requireController();
        const first = controller.locateLinearOctet(address);
        if (first === null) {
          throw new Error(`${channelPrefix} a transfer left the machine bit line`);
        }
        const units = controller.UnitsByOrdinal;
        const queue: StorageWork[] = [];
        let unitIndex = Number(first.unit.UnitOrdinal);
        let local = first.localOctet;
        let offset = 0;
        while (offset < bytes.length) {
          const unit = units[unitIndex];
          if (unit === undefined) {
            throw new Error(`${channelPrefix} a transfer left the machine bit line`);
          }
          if (unit.InitState !== InitStateActive || unit.SizeBytes <= local) {
            throw new Error(`${channelPrefix} a transfer landed on a unit that is not ready`);
          }
          const run = Math.min(bytes.length - offset, unit.SizeBytes - local);
          const spanOffset = offset;
          const spanLocal = local;
          const spanRun = run;
          const channel = Number(unit.UnitOrdinal);
          /* 只有真正落到这一颗时才提交它的 Cells；8 GiB 启动不预分配。 */
          const work: StorageWork = {
            channel,
            octets: spanRun,
            moved: 0,
            run(): void {
              const done = work.moved;
              const left = spanRun - done;
              if (left < 1) {
                return;
              }
              const from = spanOffset + done;
              if (writing) {
                unit.WriteBytes(spanLocal + done, bytes, from, left);
              } else {
                unit.ReadBytes(spanLocal + done, bytes, from, left);
              }
              work.moved = spanRun;
            },
          };
          queue.push(work);
          offset += run;
          local = 0;
          unitIndex += 1;
        }
        // 一拍搬完能搬的。一份提前结束，下一拍马上开始，中间不睡。
        drainStorage(queue, { now: (): number => performance.now() });
        let pending = 0;
        for (const work of queue) {
          if (work.moved < work.octets) {
            pending += 1;
          }
        }
        if (pending !== 0) {
          throw new Error(`${channelPrefix} a transfer tick left bytes behind`);
        }
      }

      /** 把搬运区里的一段写入线性字节地址。失败时一个八位组都不承诺已经落稳。 */
      export function executeSpanWrite(address: bigint, bytes: Uint8Array): void {
        moveSpan(address, bytes, true);
      }

      /** 从线性字节地址读出一段，写进调用方给的缓冲。 */
      export function executeSpanRead(address: bigint, bytes: Uint8Array): void {
        moveSpan(address, bytes, false);
      }

      /** 在内存线程内部整段搬到另一处线性地址；暂存区最多 1 MiB 并按需增长复用。 */
      let spanMoveScratch = new Uint8Array(0);
      export function executeSpanMove(from: bigint, to: bigint, length: number): void {
        let chunks: ReturnType<typeof planSpanMove>;
        try {
          chunks = planSpanMove(from, to, length);
        } catch {
          throw new Error(`${channelPrefix} span move is outside the memory line`);
        }
        if (chunks.length === 0) {
          return;
        }
        const need = Math.min(SpanMoveChunkBytes, length);
        if (spanMoveScratch.length < need) {
          spanMoveScratch = new Uint8Array(need);
        }
        for (const chunk of chunks) {
          const bytes = spanMoveScratch.subarray(0, chunk.count);
          moveSpan(chunk.from, bytes, false);
          moveSpan(chunk.to, bytes, true);
        }
      }
    }
  }
}
