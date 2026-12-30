/**
 * @module ZerOS.Hardware.Nic.NicConfig
 * @description ZNC2 固定边界与官方参考实现标定
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只放协议常量、官方参考实现的口编号和服务地址。
 * 不保存会话，不发起交换，也不解释以太网帧。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. NicConfig
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Nic {
      export const NicConfig = {
        /** 设备协议标识。扩展插头的 DeviceProtocol 必须逐字是这个字符串。 */
        Protocol: "ZNC2",
        /** 交换协议。ActiveProtocol 必须是 ZXD2。 */
        ExchangeProtocol: "ZXD2",
        /** 官方参考实现 Bind 的扩展口。协议不强制这个编号。 */
        OfficialPort: 1,
        /** 一个控制字的八位组数。 */
        WordOctets: 8,
        /**
         * 一帧原始以太网报文的上界，八位组（1 MiB）。
         * 这是参考实现的能力上限，不是协议上限；驱动仍然决定怎么用。
         * 内链帧/批次不继承外链 TCP 1460 B 或以太 MTU 1500 B 分段上限。
         */
        FrameMax: 1048576,
        /** 参考实现每个接收队列的深度。超过时 Rust 丢最旧的一帧并计数。 */
        QueueDepth: 256,
        /**
         * 参考服务的地址。
         * 与 Server/src/main.rs 的监听必须相同。协议不规定这个 URL。
         * 一条长连接，一条二进制帧是一笔请求，一条二进制帧是一笔答复。
         */
        ServiceUrl: "ws://127.0.0.1:8766/nic",
        /** ZNC2 二进制端点；旧 /nic 只保留给旧抓取脚本。 */
        ServiceUrlZNC2: "ws://127.0.0.1:8766/nic2",
        /** ZNC2 配置报文字段，满足 Conformance 下限并留出余量。 */
        ZNC2FrameBytes: 1048576,
        ZNC2BatchBytes: 16777216,
        ZNC2Packets: 1024,
        ZNC2Queues: 8,
        /** 客机驱动经控制字选择的默认发送队列/模式标志（内部接口）。 */
        ControlSelect: 2,
        ControlQueues: 3,
        /** 客机批量接收在 carry handle 中的标志位，避免与 waitMs 冲突。 */
        CarryBatchFlag: 1073741824,
        /** 一次服务询问的等待上限，毫秒。超时视为未就绪。 */
        ServiceTimeoutMs: 3000,
        /** 射频扫描/加入主机可能要等系统通知；只对 radio 未连接会话放宽。 */
        RadioTimeoutMs: 25000,
        /** 控制字操作：读取能力。 */
        ControlInfo: 0,
        /** 控制字操作：配置线。 */
        ControlConfig: 1,
        /** 线：回环。发出的帧回到接收队列。 */
        WireLoopback: 0,
        /** 线：UDP 数据报。一帧放进一个数据报。 */
        WireUdp: 1,
        /** 线：独立虚拟交换机。显式测试/诊断用；不打开宿主 UdpSocket。 */
        WireVirtual: 2,
        /** 线：宿主当前已关联的 WiFi（station→radio:link）；产品默认。 */
        WireRadio: 3,
      } as const;
    }
  }
}
