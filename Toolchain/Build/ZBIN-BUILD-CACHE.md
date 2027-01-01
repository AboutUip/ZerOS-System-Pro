# ZCP3/ZBIN 客根构建与缓存

整卷、内核和交互入口共用 `Toolchain/Build/Plan.mjs` 的目标和 `ZbinSupport.mjs` 的编译、校验与缓存。内核独立构建与整卷中的 `kernel` 目标可互相命中缓存。用户态程序 kind=1、共享库 kind=2、受限驱动 kind=3；对象与归档 kind=4/5 不进入运行客根。固件和监督内核使用 `--freestanding`，与用户进程一样按字节寻址。分离编译监督入口对象也须采用同一入口 ABI。

## 隔离客根

下列入口均接受 `--root <绝对路径>` 或绝对路径环境变量 `ZEROS_GUEST_ROOT`，CLI 优先；均未设置时使用 `ZerOS-PRO/Hardware/Nas/Root`。JS 调用 `paths(repo, { root })`、`kernelTarget(repo, { root })` 或 `guestTargets(repo, { root })` 可接入同一卷。相互并行的测试分别使用自己的客根与缓存。

可用 `ZEROS_ZBIN_OBRC=<obrc 绝对路径>` 指定隔离编译器；其文件内容参与缓存键。

使用同一份源码的工具、头文件、固件和运行时。平台操作通过 ZCP3 指令 `platform`（56）执行，用户请求按 ZKABI2 的 SQ/CQ 提交。缓存中的 ABI 与 ISA 字段分别为 `ZKABI2` 和 `ZCP3`；工具或输入变化后重新计算内容键。`--verify` 复编并逐字节核对，不从其他构建目录推断版本。

从空客根和空缓存开始，并为每次隔离运行分别设置 `GUEST_ROOT`、`CACHE_DIR`。准备[同批宿主工具及依赖](../../Compiler/ObrCompiler/README.md)后，从仓库根运行以下命令。正式交互入口为 `/bin/term`；`/bin/ime` 及输入库随构建生成，制备不安装词库。构建和制备检查不是浏览器启动验收。
旧的 `ZEROS_ZBIN_GUEST_PLAN` 和 `ZEROS_ZBIN_KERNEL_PLAN` 不再接受；需要测试特制目标时可直接调用 `buildGuestImages`。

```bash
node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs --root "$GUEST_ROOT" --jobs 4
node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs --root "$GUEST_ROOT" --incremental --jobs 4 --cache-dir "$CACHE_DIR" --verify
node ZerOS-PRO/Hardware/Nas/Server/build-kernel.mjs --root "$GUEST_ROOT" --cache-dir "$CACHE_DIR" --debug-maps
node Toolchain/Build/Interactive.mjs --root "$GUEST_ROOT" --cache-dir "$CACHE_DIR" --serial --check app/pi lib/netlib lib/obr.sys.print
node ZerOS-PRO/Hardware/Nas/Server/provision-images.mjs --root "$GUEST_ROOT"
node ZerOS-PRO/Hardware/Nas/Server/provision.mjs --root "$GUEST_ROOT"
```

- `build-guest`: 默认全量编译全部生产目标和应用编译检查，校验后制备客根。可按目标 ID 构建子集，例如 `bin/true drivers/kbd lib/netlib`；子集不完整制备客根。
- `build-kernel`: 默认按目标增量编译 `kernel/start`；`--full` 强制重新编译且不读写缓存。
- `Interactive.mjs`: 使用同一计划中的 `os/`、`app/`、`bin/` 和 `lib/` 目标，默认全量。指定子集时，ZBIN 导入可由本次构建或客根已安装的库满足。`lib/*.zdll` 文件名也可用于选择库。
- `--dry-run` 打印目标、输出路径和 kind；`--check` 编译并验证但不发布。`--serial` 等于 `--jobs 1`；`--jobs auto` 使用宿主可用并行度。`--debug-maps` 为内核和 Shell 生成 `.debug`，`--debug` 为全部所选目标生成 `.debug`。`--verify` 为每个目标重编并比较主制品和全部侧车字节。
- 正式驱动由计划定义；标准共享库使用 `module <name>` 与 `zdll <name>.zdll` 声明，按客机装载器约定装入 `/lib/<name>.zdll`。库以清单旁同名 `.obr` 为根，由编译器沿其导入解析其他源；共享库清单禁止声明会把源码静态注入调用者的 `impl`。已发布但尚无 `zdll` 声明的库在计划中显式列出。应用和命令只使用活跃源码目录和标准库头。没有 `main` 的应用目录不产生应用映像；`*-check.obr` 只编译检查。Pi 的公开路径为 `/app/pi`。
- `Plan.mjs` 的应用入口声明统一管理 `/app` 目标与 PATH 别名：有入口的 Vim、Ime 和 Term 分别发布同一映像到 `/bin/vim`、`/bin/ime`、`/bin/term`。别名也可直接用于选择构建目标。`drivers.index` 索引已安装驱动的 `.drvmeta`，其中 `abi 2` 是驱动 ABI，与共享库的 Obr 模块 ABI 独立。
- `provision-images.mjs` 检查 ZBIN 结构、角色、有效映像预算、导入闭包及已安装的驱动索引。对测试子集可传 `--no-required`；需要同时检查独立 ROM 目录时，用 `--firmware <目录>`。`provision.mjs` 也可显式传入 `--firmware`，并在写入资源与默认配置前检查映像。已有配置及用户目录保留。

## 缓存

客根和交互入口用 `--incremental` 开启缓存。`--force` 在增量模式跳过读取并刷新条目；`--full` 不读写缓存。目录优先级为 CLI `--cache-dir <目录>`、`ZEROS_ZBIN_CACHE_DIR`、仓库 `.cache/zbin`。相对缓存目录以仓库根解析。裁剪上限的优先级为 `--cache-max-bytes <非负整数>`、`ZEROS_ZBIN_CACHE_MAX_BYTES`、`0`（不裁剪）。

`ZbinCache.mjs` 将 key 写为 `<cache>/entries/<前两位>/<key>.json` 和相邻的 `<key>.<i>.bin`。键包含格式/ABI/ISA、编译器散列、目标 ID 和 kind、源文件及其顺序、头/清单/实现闭包、完整 flags、include 顺序、输出 basename 及相关元数据。客根的绝对输出路径不进入 key。同一目标缓存主映像及 `.debug`、`.drvmeta` 等侧车；读取时检查内容散列和映像/侧车一致性，错误条目重新编译。每次裁剪按最早写入的条目删除。

```bash
node Toolchain/zbin-cache.mjs stats --cache-dir "$CACHE_DIR"
node Toolchain/zbin-cache.mjs verify --cache-dir "$CACHE_DIR"
node Toolchain/zbin-cache.mjs prune --cache-dir "$CACHE_DIR" --cache-max-bytes 268435456
```

独立项目的 `Toolchain/zbin-build.mjs` 仍提供 ZBIN 对象编译、归档、链接的缓存和调试支持。客根按完整目标缓存，使整卷、交互、内核和冷热构建比较的是同一编译路径的制品。

## 验证入口

```bash
node Toolchain/guest-build-flow.test.mjs
node Toolchain/w48-c1zbinbuild.test.mjs
node Toolchain/zbin-cache.test.mjs
```

这些测试覆盖目标发现、隔离、角色、串并行、缓存损坏恢复和对象/驱动相关不变量。真实冷启动、登录和设备绑定需要对同批映像另行执行客机端到端测试。
