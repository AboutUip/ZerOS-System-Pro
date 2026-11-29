# ZerOS Kernel ABI（ZKABI1）

> 文档路径：`Documents/Protocol/PhysicalHardware/Cpu/ZKABI1.md`
> 规范状态：**规范性（Normative）**
> 协议全名：ZerOS Kernel ABI
> 协议短名：`ZKABI`
> 协议标识：`ZKABI1`
>
> 115/116/117 状态：**draft；ADR-021 pending security review**。S1–S12 阻断未关闭（见 `Sudo-Security-Backlog`），P3-SUDO 不得启动；本文只登记 ABI 形状，不表示冻结或稳定。

## 1. 范围

内核与用户态、内核服务之间的 ABI surface：syscall 号/`nargs`/返回、errno 数值、结构体布局、schema hash、trap frame 与 fd/OFD 快照。115/116/117 为 draft，其余已分配号为当前 ABI。

## 2. 合同

- syscall 号/`nargs`/返回以 ADR-007 §2.2 canonical 表（修订 4，待复评）为唯一来源；`zeros.syscall/2` 的 `abi_tag`/`abi_version` 与 schema hash 输入集也由该节定义。本文和 `ZKABI1.schema.json` 只登记该表，不另立第二套编号。
- 号段：`0` = `null`；`1–100` 已分配；`101–117` 已分配（信号/futex/调度/prctl/随机/auth/sudo）；`118–127` 保留；`128` 为 conformance 构建的 `abi_probe`（生产返回 `-ENOSYS`）；`129–255` 保留。未知号/保留号返回 `-ENOSYS`，已知 syscall 的坏参数/坏 flag 返回 `-EINVAL`。
- `struct stat` 128 B、`off_t`/`ssize_t` s64、`rusage` 144 B、`utimbuf`/`rlimit` 16 B、`dirent` 24 B 头；`sigframe` 328 B。
- syscall 寄存器/栈参数见 ZCP2；`r0` 是唯一结果寄存器，错误 `r0 ∈ [-4095,-1]`；`r1–r6` 为第 1–6 参数，第 7+ 参数从用户栈取。
- ABI 变化必须同轮更新所有消费者、schema hash、`CallingConvention`，不做运行时协商/shim。
- ADR-021 仍是草案、未冻结；本文只登记 ADR-007/019 已写入的 115/116/117 编号、`nargs` 与布局。sudo 策略/票据/审计的实现门禁仍以 ADR-021 独立评审通过为准，本文不把草案提升为冻结合同。
- 实现阶段：115/116/117 原语与测试骨架归 P2，但安全评审 PASS 前不得把 P2/P3 门禁标为通过；`/bin/sudo`、sudoers 解析、票据/限速归 P3（ADR-021 §7 Migration），P3-SUDO 当前被 S1–S12 阻断；P2 不接 `/bin/sudo`。

## 3. Syscall 115/116/117

| 编号 | syscall | nargs | 返回 | 错误集合 | 状态 | 权限/语义摘要 |
|---:|---|---:|---|---|---|---|
| 115 | `sudo_token_mint` | 2 | `token` | `EPERM`/`EIO`/`EINVAL`/`ENOTSUP`/`EFAULT` | **draft** | `sudo_token_mint_req*`（64 B）+ `size`；仅签名 `/bin/sudo` + effective `CAP_AUTH`；v1 仅 `target_uid=0`/`target_gid=0`；token 非 fd；ADR-021（草案） |
| 116 | `sudo_exec` | 5 | `errno only`（成功不返回） | `EPERM`/`EIO`/`EINVAL`/`EFAULT`/`ENOEXEC` | **draft** | `token, cmd_fd, argv, envp, flags`；`flags` 为 u32，v1=0；仅签名 `/bin/sudo` + effective `CAP_AUTH`；原子 commit+exec；ADR-019 §2.4、ADR-021 §2.4（草案） |
| 117 | `auth_read` | 4 | `bytes`（并写 `out_len`） | `EACCES`/`EFAULT`/`EINVAL`/`EIO` | **draft** | `path*, buf, len, out_len*`；仅签名 `{/bin/login, /bin/su, /bin/sudo}` + effective `CAP_AUTH`；只读 `/etc/shadow`、`/etc/sudoers`；ADR-019 §2.4、ADR-021 §2.2（草案） |

- 上表 115/116/117 的状态为 **draft**（ADR-021 pending security review）；错误集合是 ADR-019 §2.4 当前矩阵，不是安全评审后的最终集合。Backlog S10/S11 还要求补/裁决 `EBADF`/`ENOMEM`/`EAGAIN`/`ELOOP`/`ESTALE` 等；最终集合以 ADR-007/019 修订和安全评审 PASS 为准。
- 本修订不新增 118 `auth_write`；`118–127` 保持保留。是否采用 `auth_write` 由 S3 安全评审决定。

### 3.1 `sudo_token_mint`（115，draft）

`sudo_token_mint(req*, size)` 的 `size` 必须为 64。`req` 是 64 B、8 B 对齐的 `sudo_token_mint_req`（§4）。v1 只接受 `target_uid=0`、`target_gid=0`；其它目标返回 `EINVAL`/`ENOTSUP`。`flags`、`reserved0..2`、`pad[8]` 必须为 0，否则 `EINVAL`。`cmd_fd` 必须是可执行、root-owned、非 `O_PATH` 的普通文件。

token 绑定 `cmd_fd` 的 inode/mount id/generation/内容 hash、`policy_hash`、`tty_fd`、caller `pid + start_time`、`boot_id`、nonce 与 expiry（≤5 s）；token 是进程私有 u64 句柄，不是 fd/字节串，不能 `SCM_RIGHTS`。预分配 token 表项并审计 `SUDO_TOKEN_MINT`；审计存储不可接受或预分配失败返回 `EIO`，不创建 token。语义和错误矩阵见 ADR-019 §2.4、ADR-021 §2.3（草案）。

### 3.2 `sudo_exec`（116，draft）

`sudo_exec(token, cmd_fd, argv, envp, flags)` 的 `flags` 为 32 位，v1 必须为 0；未知位 `EINVAL`。只允许签名 `/bin/sudo` + effective `CAP_AUTH`。`cmd_fd` 的 inode/mount id/generation/内容 hash 必须与 `sudo_token_mint` 绑定值完全一致；`argv`/`envp` 不得覆盖 target/cap。

**原子模型**：在 `DT_PREPARE` 前完成所有可失败工作（fd/argv/env、cred/mm 预备、审计槽、命令身份复核）；预提交失败返回 errno，旧 cred/mm/fd/session 完全不变，token 不消费，允许重试。只在 `DT_COMMIT` 入口 revalidate 失败前进入 `DT_ABORT_EXIT`；进入 `DT_COMMIT` 后不可失败，fatal signal 只保持 pending，`exit_group` 阻塞在 `exec_lock`，提交完成后按 ADR-004 §2.2.1 处理；token 在通过 `DT_COMMIT` 入口 revalidate 后消费，abort 前不消费。成功后子进程 `target_uid=0`/`target_gid=0`、caps ⊆ `root.default`、无 ambient；v1 不新建 pty，沿用调用者 tty/cwd。语义和错误矩阵见 ADR-019 §2.4、ADR-021 §2.4（草案）。

### 3.3 `auth_read`（117，draft）

`auth_read(path, buf, len, out_len*)` 的 `out_len` 指向 8 B `u64`；成功返回写入字节数并同步 `out_len`。只允许 effective `CAP_AUTH` + 签名 manifest `{/bin/login, /bin/su, /bin/sudo}`；只读精确 allowlist `/etc/shadow`、`/etc/sudoers`，不得读其它路径、不得写、不跟随 symlink、不解析路径别名。失败 `EACCES`/`EFAULT`/`EINVAL`/`EIO`；每次调用审计 `AUTH_READ`。`auth_read` 不授予 `/etc` 写权限；`/etc/shadow`/`/etc/sudoers` 的写/创建/rename/unlink 仍要求 `CAP_FS_ETC`。语义见 ADR-019 §2.4、ADR-021 §2.2（草案）。

## 4. `sudo_token_mint_req`（64 B，8 B 对齐）

| 偏移 | 字段 | 宽度 | 类型 | 约束 |
|---:|---|---:|---|---|
| 0 | `size` | 4 | `u32` | 必须 = 64 |
| 4 | `flags` | 4 | `u32` | v1 必须 = 0；未知位 `EINVAL` |
| 8 | `target_uid` | 4 | `u32` | v1 仅接受 0；其它 `EINVAL`/`ENOTSUP` |
| 12 | `target_gid` | 4 | `u32` | v1 仅接受 0；其它 `EINVAL`/`ENOTSUP` |
| 16 | `tty_fd` | 4 | `u32` | 调用者认证 tty |
| 20 | `cmd_fd` | 4 | `u32` | 可执行、root-owned、非 `O_PATH` 普通文件 |
| 24 | `policy_hash` | 8 | `u64` | sudoers per-command 策略摘要 |
| 32 | `reserved0` | 8 | `u64` | 必须 = 0 |
| 40 | `reserved1` | 8 | `u64` | 必须 = 0 |
| 48 | `reserved2` | 8 | `u64` | 必须 = 0 |
| 56 | `pad[8]` | 8 | `u8[8]` | 必须 = 0 |

- `sizeof(sudo_token_mint_req) == 64`、`alignof == 8`。该结构进 `zeros.syscall/2` schema hash；布局变化按 ABI 变更处理。
- 该结构只用于 115；`auth_token_mint`（98）的 4 参数形态保持原样，SUDO 不走 98。

## 5. Schema hash 与消费者

- `ABI_TAG = "zeros.syscall/2"`，`ABI_VERSION = 2`；`schemaHash = SHA-256(canonical JSON)`。canonical JSON = 键排序、UTF-8、无空白。
- 输入必须显式包含：`abi_tag`/`abi_version`、endianness（小端）、pointer width（64）；每个 syscall 条目 `{number,name,nargs,return}`；每个 errno `{name,number}`；每个结构布局 `{name,size,align,fields[{name,offset,width}]}`（至少含 `stat`、`rusage`、`utimbuf`、`rlimit`、`pollfd`、`timespec`、`timeval`、`sigset_t`、`siginfo`、`sigval`、`stack_t`、`itimerval`、`sched_param`、`sigaction`、`login_commit_flags`、`sudo_token_mint_req`、`fd`、`file`）；以及 `RUSAGE_*`/`O_*`/`FMODE_*`/`FD_*` 常量。
- 映像头存 SHA-256 前 16 B 的 `abi_schema_hash[16]`；完整摘要按 ADR-007 §2.2 约定应登记在 `Documents/Protocol/protocols.json`，当前 registry schema 尚无独立字段（见下条）。`Toolchain/protocol-check.mjs` 重算 `ZKABI1.schema.json` 文件摘要与 registry 的 `schema.sha256` 比对；机器表的 `fieldTableSha256` 按 `tables` 的紧凑 JSON 计算（本次已按该约定重算，工具当前只校验其为 64 位十六进制）。
- 机器可读副本：`Documents/Protocol/PhysicalHardware/Cpu/ZKABI1.schema.json` 的 `tables` 登记号段、115/116/117、`sudo_token_mint_req` 64 B 字段表和 schema hash 输入项。`documentSha256` 是本文摘要，`fieldTableSha256` 是全部 `tables` 的摘要；两者都不替代 `zeros.syscall/2` 的完整 ABI 摘要。
- 消费者：`ZerOS-PRO/Kernel2/Sys/syscall.mr`（`syscallDispatch`）与 `ZerOS-PRO/Resource/User/obr.sys.mr`（`invoke`）是当前 ABI 门；`Documents/Protocol/protocols.json` 的 ZKABI1 条目登记它们。两文件当前只声明通用 syscall 入口/枚举，尚未加入 115/116/117 分支；实现落地时必须按本表同步。`consumerPhase` 暂为 `P4`，不是 P2/P3 已完成的门禁；`protocol:check:consumers` 只验证路径与符号声明，不验证 115/116/117 实现或安全评审。映像加载器/`execve` 在映射或进入用户态前校验 `abi_schema_hash[16]`；不匹配返回 `-ENOEXEC`，不做运行时协商或 per-image 覆盖。
- 当前 `protocols.json` 的 registry schema 只有 schema 文件摘要 `schema.sha256` 和表摘要 `fieldTableSha256`，没有单独的 `zeros.syscall/2` canonical 摘要字段；该字段的 registry 扩展仍是开放项，不得把 `schema.sha256` 误读为 ABI 结构摘要。

## 6. 规范来源

`ADR-007` §2.2（编号/`nargs`/64 B 布局/schema hash）、`ADR-019` §2.4（语义/错误矩阵）、`ADR-021`（sudo 草案，未冻结；S1–S12 见 `Sudo-Security-Backlog`）、`ADR-002`、`Sync-Contract.md` §5。
