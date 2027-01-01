# 参考隔离沙盒

参考主板在逻辑扩展口 4 装入 `ActiveSandboxProvider`。该插头使用
[ZSP2](../../../../Documents/Protocol/PhysicalHardware/Sandbox/ZSP2.md) 经 ZXD2 交换；
监督侧的远端帧按 [Wire](../../../../Documents/Protocol/PhysicalHardware/Expansion/Wire.md) 编码，输入长度、输出容量及帧长均为字节。本地 SQ 指针不传给沙盒。

隔离执行使用 ZBIN，单次运行以全机单调纳秒的绝对截止时间为界。每个作业只能访问自身的二进制 stdin、stdout 与退出接口，没有宿主句柄和默认设备；输出容量不足返回错误，不重新执行。

ZSP2 沙盒作业和内核的 ZKABI2 `launchJob` 属于不同边界：后者在当前会话内启动受管进程组、传递句柄并按需移交 PTY 前台。
