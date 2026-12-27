/**
 * @module ZerOS.Hardware.Motherboard.Mailbox
 * @description 主板和内存线程之间的共享信箱
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只定义信箱布局和文本读写。不创建 Worker，也不调用内存端口。
 * 这是官方宿主的线程传输，不是一份新的硬件协议。ZMP2 和通道字宽都不在这里改。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 槽位、操作、状态
 *   2. 分配与视图
 *   3. 文本
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      /* ------------------------------------------------------------------ */
      /* 1. 槽位                                                             */
      /* ------------------------------------------------------------------ */

      /** 整块信箱的字节数。前 32 字节是控制字，接着三个 64 位整数，后面是文本。 */
      export const MailboxBytes = 320;

      /**
       * 没有前台任务时，一次消息的默认上限。
       * 这是上限，不是必须长度。要送 100 个八位组就送 100 个，不会补齐到这个数。
       */
      export const SpanDefaultBytes = 16777216;

      /**
       * 一次消息的绝对上限。
       * 内核允许时，当前上限从默认值每次加一倍，到这里为止。再长的访问仍拆开，但单段不再卡在旧的 256KB。
       */
      export const SpanCeilBytes = 268435456;

      /**
       * 搬运区一开始只占这么多。
       * 本次要送的长度超过它时再加大，不会按绝对上限先占满 256MB。
       */
      export const SpanLaneBytes = 262144;

      /**
       * 一次消息允许的最大八位组数，等于绝对上限。
       * 短于它的访问按实际长度送。当前这一轮允许多大，由内核写在监督核窗口里，宿主再按满段加倍。
       */
      export const MailboxSpanBytes = SpanCeilBytes;

      /** 文本区起点。必须 8 字节对齐，好让前面的 bigint 视图合法。 */
      export const MailboxTextOffset = 64;

      /** 文本区长度。错误句子写在这里，通知对方之前必须先写完。 */
      export const MailboxTextBytes = 256;

      /**
       * Int32 控制字下标。
       * Seq 最后写。对方看见新的 Seq 时，操作码和参数已经写好。
       */
      export const MailSlot = {
        Wake: 0,
        Seq: 1,
        Op: 2,
        Status: 3,
        Width: 4,
        Count: 8,
      } as const;

      /** 信箱操作。数值只在两条硬件线程之间使用。 */
      export const MailOp = {
        None: 0,
        Power: 1,
        Read: 2,
        Write: 3,
        Hertz: 4,
        Metric: 5,
        /** 把搬运区里的一段八位组写入线性地址。Width 槽是个数，不是通道字宽。 */
        WriteSpan: 6,
        /** 从线性地址读出一段八位组，放进搬运区。Width 槽是个数。 */
        ReadSpan: 7,
        /** ?????????????????????Width ???????? */
        WriteSpans: 8,
        /** 主机线性内存内搬运：Words[0] 源位地址，Words[1] 目地位地址，Width 为八位组个数。 */
        MoveSpan: 9,
      } as const;

      /**
       * 信箱状态。
       * Bound 只表示内存线程已经拿住这块共享内存。
       * Ok / Failed 才是一次操作的结果。
       */
      export const MailStatus = {
        Idle: 0,
        Busy: 1,
        Ok: 2,
        Failed: 3,
        Bound: 4,
      } as const;

      /** 线程消息的 kind。页面、主板线程、内存线程都认这些字符串。 */
      export const MailMessage = {
        Power: "power",
        Fault: "fault",
        Bind: "bind",
        Go: "go",
        Ready: "ready",
        Checked: "checked",
        Present: "present",
        Frame: "frame",
        Run: "run",
        Trace: "trace",
        TracePage: "trace-page",
        PerfProbe: "perf-probe",
        /** ZKP2 键盘单事件线格式帧（56 B 头 + UTF-8 文本）。 */
        KeyboardWire: "keyboard-wire",
        /** ZPP2 指针单事件线格式帧（固定 96 B）。 */
        PointerWire: "pointer-wire",
        Panel: "panel",
        PanelSize: "panel-size",
        /** 固件选了 auto，还没给出像素。页面量客户区后再发 HostResize。不是协议字段。 */
        PanelFollow: "panel-follow",
        /** 页面把客户区宽高交给显卡。只在 auto 时发送。不是协议字段。 */
        HostResize: "host-resize",
        /**
         * 主板把指标页交给页面。缓冲是共享的，不是拷贝。
         * 页面上的显示器把已经走完的拍写进座位 4 的字段 3。客程序看不见这条消息。
         */
        Metrics: "metrics",
        Exchange: "exchange",
        ExchangeResult: "exchange-result",
        /** 一颗核心最近一次停机。页面留下它，不写进客程序能读的内存。 */
        CoreStop: "core-stop",
        /**
         * 客核心任务失败。页面只留记录，不换错误帧，也不停监督核。
         * 和 Fault 分开，避免自检或页面把它当成整机失败。
         */
        FaultLog: "fault-log",
        /** 调试开关打开时，页面请求在已经停止的 0 号核心上跑一段短 ZAP。enabled 是页面当时的那一档。 */
        DebugRun: "debug-run",
        /** 固件把调试开关写成 0 或 1。页面据此挂上或摘掉入口，并写入 /boot/debug。不是协议字段。 */
        DebugSwitch: "debug-switch",
        /**
         * 引导阶段打点。name 是阶段名，at 是宿主绝对毫秒。
         * 只在主板线程和页面之间走，客程序看不见。不是协议字段。
         */
        BootMark: "boot-mark",
        /** 上一次调试运行的结果。开关关闭时不会出现。 */
        DebugResult: "debug-run-result",
        /**
         * 搬运区换了一块更大的共享缓冲。
         * 这是主板线程和内存线程之间的宿主消息，不是客程序能看见的协议字段。
         * 必须先于同一次搬运的 Go 被内存线程收下，否则字节会写进旧缓冲。
         */
        SpanBind: "span-bind",
        /** 调试：从主板读客机内核窗口的一段字节。只在页面和主板之间走，不是协议字段。 */
        KernelRead: "kernel-read",
        /** 调试：KernelRead 的答复，bytes 是 Uint8Array。 */
        KernelBytes: "kernel-bytes",
        /** M2a host-only 测试：ZIRQ2/IRQ 注入命令。只由调试入口使用，不是协议字段。 */
        IrqTest: "irq-test",
        /**
         * 主板把 trng0 的电平交给 CPU 线程上已有的 ZIRQ2。
         * 不是客程序 ABI，也不另开一台控制器。
         */
        EntropyLine: "entropy-line",
        /**
         * 主板把时钟比较器的电平交给 CPU 线程上已有的那一台 ZIRQ2。
         * 不是客程序 ABI。协议向量仍留在时钟寄存器里，这里不另开一台控制器。
         */
        ClockLine: "clock-line",
        /** 主板把 ZXD2 完成线的电平交给 CPU 线程上已有的 ZIRQ2。 */
        Zxd2Line: "zxd2-line",
        /** M2a host-only 测试：IrqTest 的答复。 */
        IrqTestResult: "irq-test-result",
        /** G3-R 验收：页面经主板线程向显卡线程取一次只读诊断快照，不是客程序协议。 */
        G3rDiagnostics: "g3r-diagnostics",
        G3rDiagnosticsResult: "g3r-diagnostics-result",
        /** G3-R 验收：仅 ?g3r=1 时触发的设备丢失重建探针，不是客程序协议。 */
        G3rLoseDevice: "g3r-lose-device",
        G3rLoseDeviceResult: "g3r-lose-device-result",
      } as const;

      /* ------------------------------------------------------------------ */
      /* 2. 视图                                                             */
      /* ------------------------------------------------------------------ */

      /** 一块新的信箱。调用方必须已经处在跨源隔离的线程里。 */
      export function createMailbox(): SharedArrayBuffer {
        return new SharedArrayBuffer(MailboxBytes);
      }

      /** 控制字视图。Atomics.wait 只用这一块。 */
      export function mailboxControl(buffer: SharedArrayBuffer): Int32Array {
        return new Int32Array(buffer, 0, MailSlot.Count);
      }

      /**
       * 三个 64 位整数：地址、数据、结果。
       * 下标 0 是地址，1 是写入数据，2 是读出的结果。
       */
      export function mailboxWords(buffer: SharedArrayBuffer): BigInt64Array {
        return new BigInt64Array(buffer, 32, 3);
      }

      /* ------------------------------------------------------------------ */
      /* 3. 文本                                                             */
      /* ------------------------------------------------------------------ */

      /** 把一句宿主错误写进文本区。超长部分丢掉，避免盖住后面的内存。 */
      export function writeMailboxText(buffer: SharedArrayBuffer, text: string): void {
        const bytes = new Uint8Array(buffer, MailboxTextOffset, MailboxTextBytes);
        bytes.fill(0);
        const encoded = new TextEncoder().encode(text);
        const length = encoded.length < 255 ? encoded.length : 255;
        bytes.set(encoded.subarray(0, length));
      }

      /** 读出文本区。空串表示这次操作没有宿主错误句。 */
      export function readMailboxText(buffer: SharedArrayBuffer): string {
        const bytes = new Uint8Array(buffer, MailboxTextOffset, MailboxTextBytes);
        let end = bytes.indexOf(0);
        if (end < 0) {
          end = bytes.length;
        }
        /* TextDecoder 拒绝共享内存上的视图，先抄到普通数组再解码。 */
        const copy = new Uint8Array(end);
        copy.set(bytes.subarray(0, end));
        return new TextDecoder().decode(copy);
      }
    }
  }
}
