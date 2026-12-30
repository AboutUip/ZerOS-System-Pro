# 输入驱动（Driver/Input）

本目录是真正绑定 DeviceBus 的 `.zo` 驱动，不再依赖旧输入状态服务 58/59/62/64/72/83：

- `kbd.obr`：匹配 `class=input.keyboard protocol=ZKP2`（输入枢纽 kind=1）。
- `mouse.obr`：匹配 `class=input.pointer protocol=ZPP2`（输入枢纽 kind=2）。
- `inputdev.obr`：合成虚拟设备测试驱动，匹配 `class=input.synthetic protocol=TEST`，把 mailbox H2G 数据原样回写 G2H，并保留 24 字节 handover（frame/x/y）。

三个驱动都只通过 `obr.drv` 调用服务 170（DeviceBus）与 171（inputHub），窗口偏移为 `+64 op`、`+128/+192/+256/+320` 参数，字节区起点 `home + 131072`（位地址，每字节隔 8 位）。驱动启动先查 `currentBinding`，当前任务还没有绑定/认领时按驱动清单的 class/protocol 调用 `findSlot` 发现槽（兼容驱动管理器尚未登记绑定的启动窗口），随后 `claim` mailbox、`inputAttach` 输入端点。

## 流式组帧

DeviceBus 邮箱是原始字节流环，单次 `recv` 最多 4096 字节，不能假设一帧在一次 `recv` 内到达：

- ZKP2 键盘帧：固定头 56 字节，`textLength` 在头内字节偏移 48（位偏移 +384），帧长 `56 + textLength`，上限 `56 + 65536 = 65592` 字节。驱动先收齐 56 字节头解析长度，再等正文到齐后校验严格 UTF-8 与字段范围，最后整帧 `inputSubmit`。
- ZPP2 指针帧：固定 96 字节，先收齐 96 字节并校验字段范围后整帧 `inputSubmit`。
- 小于 4 KiB 的默认帧在到达后立即提交，不等待额外数据；大于 4 KiB 的键盘帧按 4096 字节分片累积后一次提交。

设备移除、代次变化或链路断开时，`recv`/`inputSubmit`/`send` 返回 `-2`/`-13` 或头/代次不再匹配，驱动关闭输入端点、释放 mailbox 句柄并等待重新绑定。SIGTERM 时通过服务 57 导出 handover 状态后以服务 28 退出。

## 清单与打包

`Toolchain/Build/Plan.mjs` 的 driver 目标携带 `driverMeta`（module/version/abi/matches/provides）；构建向镜像根输出：

- `/drivers/kbd.zo.drvmeta`
- `/drivers/mouse.zo.drvmeta`
- `/drivers/inputdev.zo.drvmeta`
- `/drivers/drivers.index`（每行一个相对 `/drivers` 的 `.drvmeta` 文件名，去重排序，LF-only 结尾）

`drvmeta` 首行固定 `obr-driver-meta 1`，每个 `match` 行按 token `key=value` 匹配（支持 `*` 通配），多行 OR。`build-guest` 的 ZBIN `--full`/增量、legacy 全量/增量以及 `--serial` 路径都会写出这些文件；`.zo.drvmeta` 也作为 ZBIN 缓存 artifact sidecar 保存并受严格 schema 校验（重复/缺失/未知 sidecar 拒绝），缓存 key 覆盖 `driverMeta`、源码/头摘要与相关编译选项。清单生成只读取当前非临时 driver 目标，校验 sidecar 与目标元数据一致并清理旧 `.drvmeta`；临时 `*-check` 输出不写 sidecar、不进索引；构建只写目标 Root/输出目录，不改 `Resource/Bin`。完整架构见 [`Documents/Architecture/Driver-Subsystem.md`](../../Documents/Architecture/Driver-Subsystem.md)。

## 性能约定

驱动主循环不调用 100 ms 级 dwell，也不做纯忙等，也不依赖定时器轮询：有数据时立即处理；空闲时调用 `yield` 停驻核心，由宿主输入/DeviceBus 活动通知（CPU 查询字段 21 的主机注意力序号）唤醒内核重新调度。启动绑定窗口的重试仍使用 `dwell(1L)`（`obr.drv::window` 的窗口查询重试也是 1 ms）。`Toolchain/driver-package.test.mjs` 包含与 DeviceBus mailbox 布局一致的延迟模型与静态空闲约束检查，用于毫秒级预算回归；`Toolchain/driver-host-bus.test.mjs` 覆盖主机侧 p50/p95/p99/max 阈值（数据路径 p99 ≤ 1 ms，热插拔/回退/重启控制面 p99 ≤ 5 ms），端到端口径见架构文档。
