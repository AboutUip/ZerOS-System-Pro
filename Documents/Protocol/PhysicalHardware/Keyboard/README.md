# ZerOS Keyboard Protocol（ZKP1）· 文档索引

**全名**：ZerOS Keyboard Protocol  
**短名**：`ZKP`  
**标识**：`ZKP1`

| 标识 | 全名 | 文档 | 状态 |
|------|------|------|------|
| `ZKP1` | ZerOS Keyboard Protocol | [ZKP1.md](./ZKP1.md) | 规范性；开发期原位更新为 7 字 + 关联号 |

键盘设备坐在 ZXP1 扩展口上，用 ZXD1 交换八位组。口的空、加载、引导仍是 ZXP1。字节怎么搬仍是 ZXD1。本目录只规定这些字节对键盘意味着什么。

主板不按 `DeviceProtocol` 分支。识别键盘是 CPU 上一段指令的事。
