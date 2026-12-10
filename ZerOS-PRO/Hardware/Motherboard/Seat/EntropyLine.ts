/**
 * @module ZerOS.Hardware.Motherboard.EntropyLine
 * @description 把 trng0 的电平变化交出去
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只记住座位上这一条线最近一次是高还是低，并通知已经登记的监听。
 * 不持有 ZIRQ1，不登记线，也不决定中断该不该投递给客程序。
 * 主板线程和自检各自监听；CPU 线程上的那一台控制器不在这里创建。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 监听
 *   2. 发布
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      /** 线号和当前电平。高为真。 */
      export type EntropyLineListener = (line: number, high: boolean) => void;

      const listeners: EntropyLineListener[] = [];
      let sent = false;
      let sentLine = 0;
      let sentHigh = false;

      /* ------------------------------------------------------------------ */
      /* 1. 监听                                                             */
      /* ------------------------------------------------------------------ */

      /**
       * 之后每次电平变化都会调用。
       * 若座位已经发布过，立刻补一次当前电平，避免监听装上时错过已经拉高的线。
       */
      export function watchEntropyLine(listener: EntropyLineListener): void {
        listeners.push(listener);
        if (sent) {
          listener(sentLine, sentHigh);
        }
      }

      /* ------------------------------------------------------------------ */
      /* 2. 发布                                                             */
      /* ------------------------------------------------------------------ */

      /**
       * 座位在设备电平变化后调用。
       * 和上次相同就不再通知，避免一条一直为高的线被重复拉高。
       */
      export function publishEntropyLine(line: number, high: boolean): void {
        if (sent && sentLine === line && sentHigh === high) {
          return;
        }
        sent = true;
        sentLine = line;
        sentHigh = high;
        const snapshot = listeners.slice();
        for (const listener of snapshot) {
          listener(line, high);
        }
      }
    }
  }
}
