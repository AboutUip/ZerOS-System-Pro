# NIC 回归依据

| 原用例 | 现有入口 | 尚未覆盖 |
|---|---|---|
| `f1-multiqueue-e2e` | `channel-e2e.mjs`：参考 provider 到真实 Rust，显式队列、统计、具名段隔离、回环；`Toolchain/nic-stream-channel.test.mjs`：C3 监督态端点；`Toolchain/nic-fault.test.mjs`：RX 队列耗尽/恢复与阻塞收包时链路断开 | 旧驱动 ring 的 2 MiB 用例属于不同接口；端点 6 单事务上限为 65584 B |
| `tcp-window-e2e`、`segment-exchange` | `Toolchain/nic-stream.test.mjs`：C3 TCP 流、零/窄窗口、ACK 超时、单个 6000 B 段 | 独立快重传、窗口扩大和双方同时分段的旧场景尚未完全复现 |
| `nontcp-fault-e2e` | `protocol-fixtures.test.mjs`：DHCP、DNS、HTTP、SSE、MCP、TCP 的原断言；流回归：UDP 乱序分片和设备取消；`channel-e2e.mjs`：无线数据面 MAC、断开会话；`Toolchain/nic-fault.test.mjs`：MCP、SSE、TLS 的绝对截止 | 原工具的全链路故障矩阵、外链实际 HTTP/TLS 交互未全部复现 |
| `link-*`、旧 `wifi` 客机探针 | 隔离 ZNC2 无线夹具及 Rust mock radio 测试验证 station MAC、数据模式和无选网副作用 | 真实无线、现场 ARP/HTTP/POST 演练未运行 |

原原生执行器/真实无线脚本已移出直接执行目录；归档路径与 SHA-256 见 `dev/Debug/ZerOS-Renewal/N/n2-retired/`。保留的 Obr 自检放在 `Fixtures/`，不参与产品链接。独立 `NicSelfCheck.ts` 由 `channel-e2e.mjs` 调用，网卡 Boot 不带入测试代码。

## 截止、中断与 RX 队列回归

安装项目 Node 依赖、准备当前 ZCP3 `obrc` 后，用 `node ZerOS-PRO/Hardware/Nic/Server/build.mjs` 离线构建 Rust `zeros-nic`，再运行 `node Toolchain/nic-fault.test.mjs`，或运行包含同一回归的 `node Toolchain/b2-bus-fault.test.mjs`。可用 `OBRC`、`ZEROS_NIC_TEST_BIN` 指定对应的本地构建，用 `NIC_STREAM_TMP` 指定暂存目录；缺少工具会明确失败。

- ZCP3 执行当前 Obr MCP/SSE/HTTPS 驱动。合成对端各延迟 20 ms 提供 ARP、DNS 应答，然后让 MCP/SSE 的 TCP 建连保持无应答。TLS 场景进一步延迟 20 ms 完成 TCP 建连，收到并 ACK `ClientHello` 后不给 TLS 应答。断言 guest 返回 `-4`，虚拟时钟从调用开始恰好经过 MCP 8000 ms、SSE/TLS 300 ms，包含前置阶段消耗。
- Rust 服务只绑定 `127.0.0.1:0`，使用虚拟网段和内部回环。发送 300 帧验证 RX 积压 256、丢弃 44、剩余帧逐字节有序、读空及再次收包；观察参考 provider 发出 5000 ms 阻塞 RX 后终止本次启动的 Rust 服务，断言截止前返回空答复与状态 `8`。测试不读取历史日志，也不使用物理网卡。
