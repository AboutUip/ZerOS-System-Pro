# 当前协议与能力清单

> 机器可读：[OperationInventory.json](./OperationInventory.json)

21 份活动协议、349 条非配置表记录、19 个跨层能力接点、1 个平台设备。
配置、操作码及状态来自登记的 schema；消费者符号是已核对的声明接点，源码中的协议 ID 只是字面引用。两者均不等于运行时验收。

| 协议 | 规范范围 | 非配置记录 |
| --- | --- | ---: |
| [ZMP2](../Protocol/PhysicalHardware/Memory/ZMP2.md) | 64 位字节寻址、稀疏映射与可见性 | 9 |
| [ZVHP2](../Protocol/PhysicalHardware/PluggableVirtualHardware/ZVHP2.md) | 整机拓扑、能力发现与引导交接 | 5 |
| [ZCP3](../Protocol/PhysicalHardware/Cpu/ZCP3.md) | ZAP 统一指令、上下文与异步执行 | 63 |
| [ZGP2](../Protocol/PhysicalHardware/Gpu/ZGP2.md) | 驻留图形资源、批绘制、计算与时间线 | 18 |
| [ZDP2](../Protocol/PhysicalHardware/Display/ZDP2.md) | 多输出、损伤区域与呈现反馈 | 4 |
| [ZKP2](../Protocol/PhysicalHardware/Keyboard/ZKP2.md) | 键盘、组合输入与失步恢复 | 2 |
| [ZPP2](../Protocol/PhysicalHardware/Pointer/ZPP2.md) | 指针采样、相对位移与滚轮 | 2 |
| [ZXP2](../Protocol/PhysicalHardware/Expansion/ZXP2.md) | 逻辑端口、多队列绑定与热拔插 | 4 |
| [ZXD2](../Protocol/PhysicalHardware/Expansion/ZXD2.md) | 统一二进制提交、完成与流控 | 38 |
| [ZSP2](../Protocol/PhysicalHardware/Sandbox/ZSP2.md) | 隔离程序运行与资源结算 | 4 |
| [ZNP2](../Protocol/PhysicalHardware/Nas/ZNP2.md) | 二进制文件、目录快照与持久化 | 32 |
| [ZNC2](../Protocol/PhysicalHardware/Nic/ZNC2.md) | 内链批传、外链帧与收发队列 | 8 |
| [ZBAR2](../Protocol/PhysicalHardware/Bus/ZBAR2.md) | 资源窗口、寄存器与门铃 | 4 |
| [ZIRQ2](../Protocol/PhysicalHardware/Bus/ZIRQ2.md) | 向量路由、合并与无丢失唤醒 | 5 |
| [ZDMA2](../Protocol/PhysicalHardware/Bus/ZDMA2.md) | 批量 DMA、散聚与完成 | 3 |
| [ZIOMMU2](../Protocol/PhysicalHardware/Bus/ZIOMMU2.md) | 设备地址域与区间租约 | 6 |
| [ZRNG2](../Protocol/PhysicalHardware/Entropy/ZRNG2.md) | 随机字节流与健康状态 | 2 |
| [ZKABI2](../Protocol/PhysicalHardware/Cpu/ZKABI2.md) | 内核服务、进程、文件与异步事件 | 111 |
| [ZPMM2](../Protocol/PhysicalHardware/Memory/ZPMM2.md) | 按需提交、分区分配与资源回收 | 7 |
| [ZCLK2](../Protocol/PhysicalHardware/Clock/ZCLK2.md) | 绝对期限、事件计时与记账 | 5 |
| [ZCR1](../Protocol/PhysicalHardware/Expansion/ZCR1.md) | 密钥协商、认证加解密、消息认证与验签 | 17 |

## 跨层能力接点

- `cpu.platform`：`Toolchain/w47-c1intrinsic.test.mjs`
- `filesystem.checked-removal`：`Toolchain/kabi-remove-checked.test.mjs`
- `hardware.public-info`：`Toolchain/kabi-hardware.test.mjs`
- `process.resource-stats`：`Toolchain/kabi-resource.test.mjs`
- `memory.digest`：`Toolchain/kabi-hardware.test.mjs`
- `image.private-cache`：`Toolchain/nas-private.test.mjs`
- `boot.rom`：`Toolchain/firmware-boot.test.mjs`
- `boot.init`：`Toolchain/firmware-boot.test.mjs`
- `boot.ap`：`Toolchain/core-topology.test.mjs`
- `image.load-and-bind`：`Toolchain/dynamic-module-load.test.mjs`
- `fault.trap`：`Toolchain/zcp3-exec.test.mjs`
- `fault.crashlog`：`Toolchain/diagnostics.test.mjs`
- `kabi.dispatch-and-cancel`：`Toolchain/kabi-kernel.test.mjs`
- `process.session-and-jobs`：`Toolchain/d2-jobs-signals.test.mjs`
- `filesystem.metadata`：`Toolchain/metadata-foundation.test.mjs`
- `terminal.input`：`Toolchain/input-host-bridge.test.mjs`
- `fault.sandbox`：`Toolchain/sandbox-capacity.test.mjs`
- `device.lifecycle`：`Toolchain/zxd2-transport.test.mjs`
- `network.nic`：`Toolchain/nic-stream.test.mjs`

## 有规范依据的退役

- `ZMP1` → `ZMP2`：字节寻址与批量执行断代
- `ZVHP1` → `ZVHP2`：字节寻址与批量执行断代
- `ZCP1` → `ZCP3`：字节寻址与批量执行断代
- `ZGP1` → `ZGP2`：字节寻址与批量执行断代
- `ZDP1` → `ZDP2`：字节寻址与批量执行断代
- `ZKP1` → `ZKP2`：字节寻址与批量执行断代
- `ZPP1` → `ZPP2`：字节寻址与批量执行断代
- `ZXP1` → `ZXP2`：字节寻址与批量执行断代
- `ZXD1` → `ZXD2`：字节寻址与批量执行断代
- `ZSP1` → `ZSP2`：字节寻址与批量执行断代
- `ZNP1` → `ZNP2`：字节寻址与批量执行断代
- `ZNC1` → `ZNC2`：字节寻址与批量执行断代
- `ZBAR1` → `ZBAR2`：字节寻址与批量执行断代
- `ZIRQ1` → `ZIRQ2`：字节寻址与批量执行断代
- `ZDMA1` → `ZDMA2`：字节寻址与批量执行断代
- `ZIOMMU1` → `ZIOMMU2`：字节寻址与批量执行断代
- `ZRNG1` → `ZRNG2`：字节寻址与批量执行断代
- `ZCP2` → `ZCP3`：字节寻址与批量执行断代
- `ZKABI1` → `ZKABI2`：字节寻址与批量执行断代
- `ZPMM1` → `ZPMM2`：字节寻址与批量执行断代
- `ZCLK1` → `ZCLK2`：字节寻址与批量执行断代
- ZKABI2 §3：未登记的服务返回 `UNSUPPORTED`；内核接收端有单独的拒绝与取消用例。

完整验收：

```sh
node Toolchain/gate.mjs
```
