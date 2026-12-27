/**
 * @module ZerOS.Hardware.Cpu.CompatOwners
 * @description 共享兼容尾区的任务所有者集合
 *
 * 兼容任务不再全机单份：多个已停止核心可以各自进入兼容模式，并共享由
 * MachineSpec.compat.spaceBytes 配置的尾区地址范围。这里只跟踪所有者，
 * 不取指、不分配内存；释放最后一个所有者时才允许清空整段尾区。
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      export class CompatOwners {
        private readonly owners: number[] = [];

        has(ordinal: number): boolean {
          return this.owners.includes(ordinal);
        }

        add(ordinal: number): void {
          if (!this.owners.includes(ordinal)) {
            this.owners.push(ordinal);
          }
        }

        /** 返回 true 表示移除的是最后一个所有者。 */
        remove(ordinal: number): boolean {
          const at = this.owners.indexOf(ordinal);
          if (at < 0) {
            return false;
          }
          this.owners.splice(at, 1);
          return this.owners.length === 0;
        }

        count(): number {
          return this.owners.length;
        }

        list(): readonly number[] {
          return this.owners;
        }

        clear(): void {
          this.owners.length = 0;
        }
      }
    }
  }
}
