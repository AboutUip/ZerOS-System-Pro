/**
 * @module ZerOS.Hardware.Memory.Compatibility.Zmp1BitProtocol
 * @description ZMP1 位元/位元线协议的兼容换算隔离层
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只供 ZMP1 的 1 位通道、位元块 API 与线性位元兼容端口使用，把位元下标
 * 分解成字节 u64 地址 + 局部位偏移，或把颗粒内 CellIndex 分解成八位组下标
 * 和位掩码。字节 u64 主路径（SparseByteSpace、LinearMap、MemoryLink 字节
 * span、vm.obr）不依赖本文件。
 * 所有整址折算先走 ByteAddress 的 u64 门闩与局部安全证明，不截断高位。
 */

import { ZerOS as AddressRoot } from "../Structure/ByteAddress";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Memory {
      const byteAddressOfBit = AddressRoot.Hardware.Memory.byteAddressOfBit;

      /** 线性位地址拆分结果：字节 u64 地址与非负局部位偏移 0..7。 */
      export interface LinearBitSite {
        readonly byteAddress: bigint;
        readonly bit: number;
      }

      /** 颗粒内位元下标拆分结果：八位组下标、位偏移与位掩码。 */
      export interface UnitBitSite {
        readonly octetIndex: number;
        readonly bit: number;
        readonly mask: number;
      }

      /** 把线性位地址拆成字节 u64 地址 + 位偏移。不是 u64 时返回 null。 */
      export function splitLinearBitAddress(linearBitIndex: bigint): LinearBitSite | null {
        const byteAddress = byteAddressOfBit(linearBitIndex, false);
        if (byteAddress === null) {
          return null;
        }
        const bit = Number(linearBitIndex % 8n);
        if (!Number.isInteger(bit) || bit < 0 || bit > 7) {
          return null;
        }
        return { byteAddress, bit };
      }

      /** 把颗粒内 CellIndex 拆成八位组下标和位掩码；负数或越界位偏移返回 null。 */
      export function splitUnitBitCell(cellIndex: number): UnitBitSite | null {
        if (!Number.isSafeInteger(cellIndex) || cellIndex < 0) {
          return null;
        }
        const bit = cellIndex % 8;
        const octetIndex = (cellIndex - bit) / 8;
        if (!Number.isInteger(octetIndex) || bit < 0 || bit > 7) {
          return null;
        }
        return { octetIndex, bit, mask: 1 << bit };
      }

      export function readBitFromOctet(octet: number, site: UnitBitSite): 0 | 1 {
        return (octet & site.mask) === 0 ? 0 : 1;
      }

      export function writeBitInOctet(octet: number, site: UnitBitSite, value: 0 | 1): number {
        const cleared = octet & (0xff ^ site.mask);
        return value === 0 ? cleared : cleared | site.mask;
      }
    }
  }
}
