/**
 * @module ZerOS.Hardware.Motherboard.Zxd2Line
 * @description 把 ZXD2 每条队列完成线的电平变化交给 CPU 线程上的 ZIRQ2
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      export type Zxd2LineListener = (line: number, high: boolean) => void;

      const listeners: Zxd2LineListener[] = [];
      const sent = new Map<number, boolean>();

      export function watchZxd2Line(listener: Zxd2LineListener): void {
        listeners.push(listener);
        for (const [line, high] of sent) {
          listener(line, high);
        }
      }

      export function publishZxd2Line(line: number, high: boolean): void {
        if (sent.get(line) === high) {
          return;
        }
        sent.set(line, high);
        for (const listener of listeners.slice()) {
          listener(line, high);
        }
      }
    }
  }
}
