/**
 * @module ZerOS.Hardware.Cpu.CheckedEntry
 * @description CPU 定长状态表的必需条目
 *
 * 文件职责：验证内部表的既定不变量，不解释客机参数，也不补造缺失的寄存器值。
 * 代码组织：1. 非空读取。
 */
export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      /** 索引已通过入口检查。若内部状态仍缺项，立即在实际读点报错，不能把它当成零。 */
      export function checkedEntry<T>(value: T | undefined): T {
        if (value === undefined) {
          throw new Error("[ZerOS.Hardware.Cpu] required state entry is missing");
        }
        return value;
      }
    }
  }
}
