# 官方虚拟内存 · API 文档

本目录只描述 **ZerOS-PRO 自带的这一份虚拟内存实现** 的调用表面。

## 两份文档，两种读者

| | 内存协议 | 本目录 |
|--|----------|--------|
| 份数 | 只有一份 | 每个虚拟内存实现各自一份；这里是官方实现 |
| 路径 | [`Documents/Protocol/PhysicalHardware/Memory/`](../../../../Documents/Protocol/PhysicalHardware/Memory/README.md) | `ZerOS-PRO/Hardware/Memory/Docs/` |
| 回答的问题 | 怎样才算符合 ZMP2 | 官方实现导出了什么以及地址单位是什么 |
| 对其它实现 | 必须遵守 | 不必同名、不必同标定、不必带这份文档 |

协议正文不因本目录而增加条款。本目录也不裁决兼容性。两边冲突时，以 ZMP2 及其登记表 / 索引为准。

## 这份实现是什么

- 命名空间：`ZerOS.Hardware.Memory`
- 源码：`ZerOS-PRO/Hardware/Memory/`（本目录除外，本目录没有可执行代码）
- 插头：`ActiveMemoryProvider`，默认转发 `ReferenceMemoryProvider`
- 领域协议：`ZMP2`

换一套虚拟内存：整体替换 [`ActiveProvider/`](../ActiveProvider/README.md)。主板导入路径不变；模块满足 ZMP2 和 ZVHP2 的接入要求。

尺寸和时序标定以 `Config/MemoryConfig.ts` 和机器生成物为准。物理位通道只留在硬件适配层；线性八位组、整数端口及 Obr 的 `memory` 接口使用字节地址。

## 文档

| 文档 | 内容 |
|------|------|
| [OfficialApi.md](./OfficialApi.md) | 参考内存端口的地址单位，以及 Obr 函数头 |
