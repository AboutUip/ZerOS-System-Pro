/**
 * @module ZerOS.Hardware.Motherboard.SyncMemoryMailbox
 * @description Shared mailbox for synchronous ZCP3 machine-memory bridge calls.
 *
 * The CPU worker runs ZCP3 load/store/block instructions synchronously.  A
 * system ZBIN image can address machine physical memory and MMIO through a
 * bridge mapping; each access is delivered to the board worker and the CPU
 * worker waits on this shared mailbox until the board commits the result.
 * Only one request is in flight on the CPU worker thread at a time.
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      export const SyncMemoryLaneBytes = 1048576;
      export const SyncMemoryControlBytes = 128;

      export const SyncMemoryKind = {
        None: 0,
        WordRead: 1,
        WordWrite: 2,
        BulkRead: 3,
        BulkWrite: 4,
      } as const;

      export type SyncMemoryKindCode = (typeof SyncMemoryKind)[keyof typeof SyncMemoryKind];

      export const SyncMemoryStatus = {
        Idle: 0,
        Busy: 1,
        Ok: 2,
        Failed: 3,
      } as const;

      /** Int32Array slots inside the control region (byte offset 64). */
      export const SyncMemorySlot = {
        Seq: 0,
        Status: 1,
        Wake: 2,
        Kind: 3,
        Opcode: 4,
        Length: 5,
        ErrorLength: 6,
        Reserved: 7,
      } as const;

      /** BigInt64Array slots at byte offset 0. */
      export const SyncMemoryWord = {
        Address: 0,
        Data: 1,
        Result: 2,
      } as const;

      export function syncMemoryControl(buffer: SharedArrayBuffer): Int32Array {
        return new Int32Array(buffer, 64, 8);
      }

      export function syncMemoryWords(buffer: SharedArrayBuffer): BigInt64Array {
        return new BigInt64Array(buffer, 0, 4);
      }
    }
  }
}
