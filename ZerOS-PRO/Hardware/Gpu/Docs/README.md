# 官方 GPU

GPU 的呈现路径由主板把 `Present` 帧交给显示器。另一路是独立的
[ZGP2 离屏队列](../../../../Documents/Protocol/PhysicalHardware/Gpu/ZGP2.md)，不借用
显示流、原始帧缓冲、输入权限或屏幕租约。

持有 `CapDevGpu`（16）的普通进程通过 ZKABI2 `device(9,3)` 打开离屏队列。
`devicebus` 和 `gpuqueue` 核对进程代次、能力与会话；监督核经 OS 50 `gpuQueue`
把字节缓冲交给 CPU 与主板的私有传输，由设备接收请求快照并异步应答。读写各不超过
65536 B；一次提交一条完整请求，响应可分段读取，排空前不能提交下一条。

退出、成功 exec 和撤权回收队列；失败的 exec 保留旧进程资源。设备丢失会唤醒等待者，
设备错误不会转交显示流。端点 8 是会话通知。准入和隔离验证范围见
[驱动子系统](../../../../Documents/Architecture/Driver-Subsystem.md)。
