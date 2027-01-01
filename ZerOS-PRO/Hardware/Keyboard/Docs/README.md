# 参考键盘输入

主板把宿主键盘事件编码为 [ZKP2](../../../../Documents/Protocol/PhysicalHardware/Keyboard/ZKP2.md) 帧，通过匹配 `input.keyboard` 的 DeviceBus 邮箱交给受限键盘驱动。驱动只读获准物理流，将验证过的一整帧发布到 InputHub；字节长度和协议的 HID 用法号、修饰键掩码各自保留原单位。

获得输入端点的终端前端按焦点代次接收帧，解释组合键、预编辑及文字，然后经获准的 PTY 主端提交终端字节。固件在早期引导可处理设置键；用户进程不会取得固件输入环或物理邮箱地址。授权、撤权与失步处理见[驱动子系统](../../../../Documents/Architecture/Driver-Subsystem.md)。
