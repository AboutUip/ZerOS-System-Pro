# obr.proc.job

`import obr.proc.job;`。用 `obr::job::init(&j)` 初始化一个新的 Job；`run` 启动直接子进程并收集输出，`start` 保留 PTY，`exchange` 后续收发，`stop` 关闭主端并终止、限时回收子进程。每个 Job 只由一个调用者操作；仍拥有子进程或主端时不要重新初始化。

- `argv` 包括程序名，环境显式为空；只继承当前工作目录（`cwd` 参数必须为空）。只把分配到的从 PTY 映射到子进程的 0、1、2。
- stdout/stderr 合并为 PTY 输出；每次收集至多 8192 字节。`exchange` 按原样写入输入，不补换行，单次至多 8192 个 UTF‑8 字节。跨读边界的 UTF‑8 前缀保留，畸形字节以 U+FFFD 显示。
- `run` 默认时限 30 秒，`start`/`exchange` 默认 350 毫秒；`now()` 返回单调毫秒。`run` 保留输出的前 8192 字节，超出时设置 `truncated` 并在原截止时间内继续读至 EOF。正常结束保留实际退出码；超时且成功回收时返回 124，管理失败通常返回 125 并填 `error`。
- `protect(&j, paths)` 接受 1–16 个规范绝对路径，先探测受限作业支持并保存限制副本。探测失败后拒绝启动，传空列表不会解除限制。受控启动使用 ZKABI2 101，在首条指令前绑定权限、文件规则与 PTY。`stop` 通过 102 的原作业对象取消并回收整树；若清理未完成，应保留 `Job` 并用原对象重试 `stop`。

在仓库根目录运行 `node Toolchain/kabi-managed-client.test.mjs` 和 `node Toolchain/pi-zbin.test.mjs terminal protection recovery`，验证 PTY、回收、截断及拒绝路径。使用合成输入和默认 ZBIN。
