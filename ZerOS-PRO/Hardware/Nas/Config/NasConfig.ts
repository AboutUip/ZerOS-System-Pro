/**
 * @module ZerOS.Hardware.Nas.Config
 * @description ZNP2 固定常量
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只放协议写死的上界，以及官方参考实现的口编号和服务地址。
 * 不保存会话，也不发起交换。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. NasConfig
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Nas {
      export const NasConfig = {
        /** 协议标识。扩展插头的 DeviceProtocol 必须逐字是这个字符串。 */
        Protocol: "ZNP2",
        /** 交换协议。ActiveProtocol 必须是 ZXD2。 */
        ExchangeProtocol: "ZXD2",
        /** 一个字的八位组数。 */
        WordOctets: 8,
        /** 路径八位组上界。与内核 VfsPathMax、sysconf PATH_MAX、obr::path::norm 一致。 */
        PathMax: 8192,
        /**
         * 一次批量搬运的下界，八位组。
         * 连续读取从这里开始。上一笔搬满，下一笔加倍，但不超过 TransferCeil。
         * 对象比下界短时，一次取完剩余，这一笔可以更短。
         */
        TransferFloor: 262144,
        /**
         * 一次读取，以及多次写入合在一起的八位组上界。
         * 超过则状态 7。8 个八位组的控制字不放大；大于 65535 的读取走按句柄一次读取。
         */
        TransferCeil: 536870912,
        /**
         * 旧字会话兼容入口一次执行能写下的阶段上界。
         * 二进制 OFFER write64 与 CARRY 不走这个阶段，单次可到 TransferCeil。
         */
        StageMax: 65535,
        /** 同时打开的句柄上界。句柄从 1 起。 */
        HandleMax: 4096,
        HandleIdMax: 65535,
        /** 官方参考实现 Bind 的扩展口。协议不强制这个编号。 */
        OfficialPort: 2,
        /**
         * 参考服务的地址。
         * 与 Server/serve.mjs 的监听必须相同。协议不规定这个 URL。
         * 一条长连接，只传 ZNP2 二进制帧；文本帧按 1003 关闭。
         */
        ServiceUrl: "ws://127.0.0.1:8765/fs",
        /** 一次服务询问的等待上限，毫秒。超时视为未就绪。 */
        ServiceTimeoutMs: 3000,
        /** 只读。 */
        ModeRead: 0,
        /** 只写，截断或创建。 */
        ModeWrite: 1,
        /** 读写，缺少时创建。 */
        ModeReadWrite: 2,
        /** 追加，缺少时创建。 */
        ModeAppend: 3,
      } as const;
    }
  }
}
