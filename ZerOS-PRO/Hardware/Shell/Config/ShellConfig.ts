/**
 * @module ZerOS.Hardware.Shell.Config
 * @description shell 桥的固定常量
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只放这一份实现的口编号、服务地址和命令上界。
 * 不执行命令，也不发起交换。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. ShellConfig
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Shell {
      export const ShellConfig = {
        /** 插头标识。扩展口用它和鼠标区分。 */
        Protocol: "ZSB1",
        /** 交换协议。ActiveProtocol 必须是 ZXD1。 */
        ExchangeProtocol: "ZXD1",
        /** 官方实现 Bind 的扩展口。鼠标的标定口也是 3，当前这块板不坐鼠标。 */
        OfficialPort: 3,
        /**
         * 参考服务的地址。
         * 与 Server/serve.mjs 的监听必须相同。只接受 GET。
         */
        ServiceUrl: "http://127.0.0.1:8773/exec",
        /** 命令八位组上界。再长的请求不交给宿主 shell。 */
        CommandMax: 8192,
        /** 应答头：有符号退出码、标准输出长度、标准错误长度，各 4 个八位组。 */
        HeaderOctets: 12,
      } as const;
    }
  }
}
