# 参考指针输入

主板把移动、按键和滚轮编码为 [ZPP2](../../../../Documents/Protocol/PhysicalHardware/Pointer/ZPP2.md) 的 96 B 帧，通过匹配 `input.pointer` 的 DeviceBus 邮箱交给受限驱动。驱动收满一帧后向 InputHub 发布。坐标、滚动量和按键掩码遵守 ZPP2；字节寻址只用于缓冲和布局。

可见终端前端从授权输入端点收帧并解释交互，显示协议不解释按键或滚轮。切换焦点时撤销旧输入句柄，旧帧不拼接到新焦点。流程见[驱动子系统](../../../../Documents/Architecture/Driver-Subsystem.md)。
