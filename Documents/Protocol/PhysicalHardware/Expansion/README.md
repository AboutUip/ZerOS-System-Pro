# 扩展口协议（ZXP1 / ZXD1）· 文档索引

本目录存放主板扩展口的两份契约：

- **ZerOS Expansion Port Protocol（ZXP1）** — 管口的空满和加载；
- **ZerOS Expansion Data Exchange Protocol（ZXD1）** — 管加载之后的数据交换。

权威冲突时以各正文为准。

| 标识 | 全名 | 文档 | 说明 |
|------|------|------|------|
| `ZXP1` | ZerOS Expansion Port Protocol | [ZXP1.md](./ZXP1.md) | 4 个扩展口。可以为空。非空则 `Load` 再 `Boot` |
| `ZXD1` | ZerOS Expansion Data Exchange Protocol | [ZXD1.md](./ZXD1.md) | 已引导设备的一次数据交换 |

这 4 个口不是 ZVHP1 的 `BusSlot`。`Bus` 仍为预留。
