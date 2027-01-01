# 机器布局耦合审计：内存、CPU、编译器与内核（2026-11-17）

> 历史记录：保留当时的实验、布局与决策，不作为现行配置或执行指令。当前工具用法见 [Runbook](./Implementation/Runbook.md)。

## 0. 结论

这不是一个孤立的“数字没同步”问题，而是三层耦合叠在一起：

1. **概念耦合**：`CpuConfig.LineBits` 不是“CPU 地址宽度”，而是“已装内存的总位数”；
   `MapEndBits` 也不是 CPU 属性，而是“位元线末端减兼容尾区”。CPU 的地址图被写成了内存容量的函数。
2. **实现耦合**：同一张机器地址图在 TypeScript、C++ 编译器、`.obr` 内核/应用里各抄了一份。
   上电自检只能看见 TypeScript 那一份，看不见 C++ 和 `.obr`，所以漏改是迟早的事。
3. **容量与可寻址性耦合**：内存扩到 512 MiB 后，监督核的 mmap 区确实变大了；
   但每颗用户核仍被 `bound` 死在 32 MiB 的槽里，新增的约 206 MiB（映射区总量约 240 MiB）
没有任何用户任务能直接寻址。

本次 153 → 256 颗的改动实际只改了四个数：

| 改动 | 是否必须 | 说明 |
| --- | --- | --- |
| `MemoryConfig.UnitCount` 153 → 256 | **是** | 这是实际内存容量 |
| `MemoryConfig.ShallowDimension` 153 → 256 | **否** | 只是维持“一块 = 一颗”的标定；ZMP1 明确禁止把“块数 = UnitCount”当成规则 |
| `CpuConfig.LineBits` 2566914048 → 4294967296 | **当前实现下是** | `KernelWindowCheck` 强制它等于 `UnitCount × UnitSizeBytes × 8` |
| `CpuConfig.MapEndBits` 2432696320 → 4160749568 | **当前实现下是** | 兼容尾区钉在已装内存的末端，尾区一动 `MapEndBits` 就必须动 |

另外还有一处**漏改**，而且已经在 512 MiB 配置下踩到：

- `ZerOS-PRO/Kernel/Exec/exec.obr:127` 的 `compatTail()` 仍返回旧值 `2432696320`。
- CPU/内存侧的新兼容尾区已经是 `4160749568`（`CpuConfig.MapEndBits`）。
- `NativeCore` 把兼容帧写在 `MapEndBits`，`CompatFrame` 也按 `MapEndBits` 换算用户地址；
  内核却把兼容 ELF 的段装到旧尾区。只要走兼容 ELF 路径，CPU 会从新尾区取指，
  而那里没有内核刚写进去的代码，任务必然跑飞。

这条漏改证明：**继续靠“多写一份检查”解决不了问题**。检查只能看见它被写进去的那一份。

---

## 1. 现场：这次改内存到底改了什么

### 1.1 `UnitCount`：真正的容量输入

`ZerOS-PRO/Hardware/Memory/Config/MemoryConfig.ts:222`

```ts
export const UnitCount: UnitCount = 256;
```

这是唯一必须由人改的容量数字。`UnitSizeBytes` 仍是 2 MiB（`:229-233`），
所以总容量是 256 × 2 MiB = 512 MiB，总位数是 2^32。

### 1.2 `ShallowDimension`：伪耦合

`ZerOS-PRO/Hardware/Memory/Config/MemoryConfig.ts:195-203`

```ts
/**
 * ShallowDimension：浅切所得的内存块个数（官方标定）。
 * 必须通过 Uint32 门闩。当前：256。与颗粒数相同，每一块正好是一颗的位元数。
 */
export const ShallowDimension: ShallowDimension =
  Uint32Root.Hardware.Memory.uint32OrThrow(
    256,
    "ZerOS.Hardware.Memory.Config.ShallowDimension",
  );
```

这里有两件事被混在一起：

- **协议硬约束**：每个块的 `BitLength` 必须落进 Uint32
  （`ZerOS-PRO/Hardware/Memory/Structure/BlockSpan.ts:88-95`）。
  512 MiB = 2^32 位，所以 `ShallowDimension = 1` 会得到 4294967296 位，
  比 `Uint32Max = 4294967295` 大 1，必须至少切 2 块。
- **本实现标定**：为了让“第 i 块 = 第 i 颗”，把 `ShallowDimension` 取成 256。

ZMP1 写得很清楚：

- `Documents/Protocol/PhysicalHardware/Memory/ZMP1.md:214-216`：
  “**禁止**把块数规定成 `UnitCount`、`ShallowDimension × DeepDimension`
  或其它公式后仍声称符合 ZMP1。块个数与 `UnitCount` **没有**强制数量关系。”
- 同文件 `:640-641` 再次强调浅切块数**只**由 `ShallowDimension` 决定。

所以 153 也能配 256 颗：每块约 28,071,682 位，仍然小于 Uint32。
本次把 153 改成 256 **不是容量变更的硬性要求**，只是保持了旧标定。
真正该做的是把“一块 = 一颗”写成一条明确的派生策略，而不是让人手抄。

### 1.3 `LineBits`：硬耦合的来源

`ZerOS-PRO/Hardware/Cpu/Config/CpuConfig.ts:92-93`

```ts
/** 位元线长度。256 颗 2MiB，共 512MiB。末尾 8 颗是兼容尾区。bound 未设置时查询返回这个长度。 */
export const LineBits = 4294967296;
```

`ZerOS-PRO/Hardware/Cpu/Test/KernelWindowCheck.ts:149-151`

```ts
const lineBits = widen(UnitCount) * widen(UnitSizeBytes) * widen(BitsPerByte);
if (lineBits !== widen(LineBits)) {
  fail("位元线长度和颗粒总容量不一致");
}
```

`ZerOS-PRO/Hardware/Cpu/Test/LinearMapCheck.ts:59-64` 也做同样的等式。

于是 `LineBits` 被定义成“已装内存位数”，而不是“CPU 能发出的地址上限”。
改内存容量就必然改 `LineBits`，否则上电自检直接失败。

但实际使用面很窄：

- `CpuRuntime.ts:264` 读入 `LineBits`；
- `:410` 和 `:464` 只在 `boundLength < 0` 时把它当成默认长度返回。

所有客核在启动、派生、调度时都显式 `bound` 到 32 MiB 的槽
（`start.obr:120`、`sched.obr:17`、`spawn.obr:171`、`boot.obr:224/250`、
`exec.obr:265/279`）。所以 `LineBits` 目前基本只是 `query(1, 9)` 的默认值。
把它改成固定的地址宽度，行为影响很小。

### 1.4 `MapEndBits`：硬耦合的第二个来源

`ZerOS-PRO/Hardware/Cpu/Config/CpuConfig.ts:77-81`

```ts
/**
 * 映射区的终点。八颗窗口之后、兼容尾区之前。
 * mmap 和字体文件停在这里，不进入后面的 16 MiB。
 */
export const MapEndBits = 4160749568;
```

`KernelWindowCheck.ts:165`

```ts
if (lineBits !== mapEnd + widen(CompatTailBits) || mapEnd <= arenaOrigin) {
  fail("兼容尾区没有接在映射区后面");
}
```

因为兼容尾区被钉在“位元线末端”，内存一变长，尾区起点和映射区终点都得跟着走。
`MapEndBits` 同时被三处当成“兼容尾区起点”：

- `ZerOS-PRO/Hardware/Cpu/Structure/CompatFrame.ts:35`：`CompatTailOrigin = BigInt(MapEndBits)`；
- `ZerOS-PRO/Hardware/Cpu/Native/NativeCore.ts:277`：把陷入帧写到 `MapEndBits`；
- `ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts:4047`：`zeroCompatTail` 从 `MapEndBits` 清零。

这三处都通过配置读，暂时一致；但 `exec.obr` 是手抄的，已经不一致。

### 1.5 漏改：`exec.obr` 的兼容尾区

`ZerOS-PRO/Kernel/Exec/exec.obr:125-128`

```obr
/* 兼容尾区的起点。映射区到这里为止。前 4096 个八位组是陷入帧，任务从 4096 起。 */
deRfun compatTail(): long {
  return 2432696320L;
}
```

这个值在 512 MiB 配置下仍然是旧的 306 MiB 尾区起点。
同一份内核里：

- `ZerOS-PRO/Kernel/Init/start.obr:67-68` 用 `compatTail()` 读陷入帧；
- `ZerOS-PRO/Kernel/Exec/exec.obr:242` 用 `compatTail()` 计算 ELF 段落的落点。

而 CPU 侧：

- `NativeCore.ts:277` 把帧写到 `MapEndBits = 4160749568`；
- `CompatFrame.ts:35` 把用户地址换算到 `4160749568`。

结果是：内核把兼容 ELF 写到 2432696320，CPU 却从 4160749568 开始执行。
`ztrace` 的 12 项场景没有覆盖兼容任务，所以这个回归没有被发现。

**止血值**：`4160749568L`（即 `4294967296 - 134217728`）。
**根治**：由机器布局生成，不再手写。

---

## 2. 耦合链

```
MemoryConfig.UnitCount ──┐
MemoryConfig.UnitSizeBytes ──┼──> KernelWindowCheck: lineBits = UnitCount × UnitSizeBytes × 8
                         │         │
                         │         ├──> 必须等于 CpuConfig.LineBits
                         │         └──> MapEndBits + CompatTailBits 必须等于 lineBits
                         │
                         ├──> ShallowDimension（本实现手抄成相同值；协议不要求）
                         │
                         └──> 监督核 mmap 区变大
                                  但用户核 bound 仍是 32 MiB ──> 新增内存用户任务用不到

CpuConfig.MapEndBits ──> NativeCore / CompatFrame / CpuRuntime 的兼容尾区
                         └──> exec.obr.compatTail()（手抄，已漏改）

Layout.hpp ──> Peephole.cpp kBase（同一编译器的第二份）
           ├──> KernelWindow.ts（TS 第三份）
           ├──> CoreDispatch.ts（运行时第四份）
           ├──> CpuRuntime.ts（第五份）
           └──> start.obr / task.obr / obr.sys.nas.obr（内核/库第六、七份）
```

---

## 3. 同类严重耦合清单

严重度按“是否已经在 512 MiB 下造成错误 / 是否会让下一次布局改动静默踩内存”排序。

### P0：已经在当前配置下产生错误

#### C0. 兼容尾区在 `.obr` 里漏改

- 证据：`exec.obr:127` vs `CpuConfig.ts:81`、`NativeCore.ts:277`、`CompatFrame.ts:35`。
- 触发：任何兼容 ELF 任务。
- 后果：内核装载地址与 CPU 执行地址不一致，任务跑飞。
- 备注：`ztrace` 12/12 不覆盖兼容路径。

### P1：下一次布局改动会静默踩内存

#### C1. 内存容量 = CPU 位元线长度

- 证据：`CpuConfig.ts:93`、`KernelWindowCheck.ts:149-151`、`LinearMapCheck.ts:59-64`。
- 触发：任何 `UnitCount` / `UnitSizeBytes` 变更。
- 后果：必须手改 CPU 的 `LineBits`；不改则主板不上电。

#### C2. 兼容尾区钉在内存末端

- 证据：`CpuConfig.ts:81`、`KernelWindowCheck.ts:165`。
- 触发：任何容量变更。
- 后果：`MapEndBits` 必须跟着改；`exec.obr` 已经漏改。
- 说明：尾区放末端本身不是错，错在它是 CPU 配置里的手写数，而不是机器/总线布局的派生值。

#### C3. 编译器布局有 6 份以上拷贝

编译器 `Layout.hpp` 是事实上的源，但同一组地址至少还出现在：

| 文件 | 内容 |
| --- | --- |
| `Compiler/ObrCompiler/src/codegen/Layout.hpp:11-18` | `kSp/kStack/kFrame/kStatic/kHeapPtr/kHeap/kUi` |
| `Compiler/ObrCompiler/src/codegen/Peephole.cpp:125` | `kBase[]` 七个数 |
| `ZerOS-PRO/Hardware/Cpu/Config/KernelWindow.ts:109-120` | TS 的 `Compiler*` 镜像 |
| `ZerOS-PRO/Hardware/Cpu/Host/CoreDispatch.ts:176-185,392-406` | 运行时缓存的帧/临时/栈/堆地址 |
| `ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts:3665-3666` | `kSp/kStack` 字面量 |
| `ZerOS-PRO/Kernel/Init/start.obr:524` | 诊断服务的 `68173760` |
| `Compiler/ObrCompiler/lib/obr/sys/nas.obr:209` | 监督核槽尾公式 |
| `Compiler/ObrCompiler/src/codegen/Layout.hpp:43-53` | flat 布局，另一组地址 |

- 触发：改 `kSp/kStack/kFrame/kStatic/kHeapPtr/kHeap/kUi` 或 flat 布局。
- 后果：编译器按新地址写，内核/运行时按旧地址读；`KernelWindowCheck` 只校验 TS 内部一致，
  看不见 `Layout.hpp` 和 `.obr`，所以不会失败，只会踩内存。
- 额外证据：`KernelWindowCheck.ts:219` 还硬编码了 `137904128` 和 `16316416`，
  是 `KernelWindow` 派生值的第三份。

#### C4. 窗口跨度 / 映像上限有多份拷贝

- `ZerOS-PRO/Kernel/Proc/task.obr:17-19`：`kSpan() = 137904128`
- `KernelWindowCheck.ts:219`：同一个 `137904128`
- `KernelWindow.ts:72-75`：`CompilerHeap + CompilerHeapBits`
- `obr.sys.nas.obr:209`：`... + 137904128L + ((268435456L - 137904128L) / 8L - 90176L) * 8L`
- `exec.obr:12`：`(kSlot() - kSpan()) / 8L - 90176L`

- 触发：改编译器堆大小、栈大小、或者监督核窗口跨度。
- 后果：内核用旧 `kSpan`，堆池/映像暂存/NAS 目录窗重叠；
  或者 NAS 库把目录窗写到错误位置。

#### C5. 每核 32 MiB 的 `bound` 把新增内存封死

- `task.obr:13-15`：`kSlot() = 268435456L`
- `sched.obr:17`、`spawn.obr:171`、`start.obr:120/244`、`boot.obr:224/250`、`exec.obr:265/279`：
  全部 `bound(core, kArena(core), kSlot())`
- `window.obr:34-42`：每核只使用低 0–8 MiB 和高 20–32 MiB。

- 触发：内存容量 > 256 MiB。
- 后果：监督核的 mmap 区从约 34 MiB 扩到约 240 MiB，
  但用户任务的地址空间仍是每核 32 MiB；新增的约 206 MiB 不能用作任务栈/堆。
- 说明：这不是“数字没同步”，而是地址模型限制。扩容本身不会改善 `ls` / `wc` 的性能，
  因为瓶颈在每任务窗口和系统调用路径，不在总容量。

#### C6. 窗口大小 = 参数块偏移 = flat 判定

- `window.obr:10-12`：`windowBits() = 4194304`（512 KiB）
- `spawn.obr:12-18`：`argAt(home) = home + 4194304`
- `flat.obr:114/121/188/198`：`bound(core, origin, windowBits())`
- `CoreDispatch.ts:780/871`：`boundLength === 4194304n` 才认为是 flat 任务
- `window.obr:47-50`：1 号窗口专门留给“旧布局参数区”，因为 `argAt` 正好落在下一格窗口起点。
- `Resource/Bin/arg.mr:2`、`Resource/Bin/env.obr:19`、`Resource/App/sh/Run/run.obr:37-39`、
  `Resource/Bin/xargs.obr:36` 都依赖 `+4194304` 这个偏移。

- 触发：把窗口从 512 KiB 改成更大（性能路线必须做）。
- 后果：
  - 参数块会落到相邻窗口或越界；
  - `CoreDispatch` 的 flat 识别失效，kSp 兜底逻辑不再生效；
  - shell/env/xargs/arg 全部要改。
- 说明：窗口大小和参数块偏移本来是两个概念，现在被同一个 `4194304` 绑死。
  这是自适应窗口方案的第一道暗礁。

#### C7. 内核表尺寸在自检里重写了一遍

`KernelWindowCheck.ts:188-216` 用一堆魔法数重新算：

- 任务表：512 份 × 19 字 × 64 位；
- VFS：512 索引节点、512 目录项、4096 打开文件、64 管道、16 设备、
  128 层目录、8192 八位组路径、6 × 1 MiB 内存文件；
- 控制台：253952 位格子、属性阵 425984/917504。

这些数字在 `task.obr`、`vfs.obr`、`console.obr` 里各有一套真实定义。
`KernelWindowCheck` 不是在验证真实布局，而是在验证“它对布局的第二次实现”。
任何一边改了、另一边没改，要么误报，要么漏掉重叠。

#### C8. 文档 / 清单是平行源

已经存在的漂移：

| 文件 | 仍写着 |
| --- | --- |
| `ZerOS-PRO/Hardware/Sandbox/Config/SandboxConfig.ts:39-44` | 153 颗、位元线 2566914048、映射区 2432696320 |
| `ZerOS-PRO/Kernel/Docs/README.md:57` | 映射区到 2432696320、位元线 2566914048 |
| `ZerOS-PRO/Hardware/Cpu/Docs/README.md:9` | 兼容尾区从 2432696320 起 |
| `ZerOS-PRO/Hardware/Memory/Docs/OfficialApi.md:52,54,64,96,111` | 145/153 颗、总容量 320864256、旧位元线 |
| `Documents/Protocol/PhysicalHardware/Cpu/ZCP1.md:458` | 官方标定尾区起点 2432696320 |

- 触发：任何容量/布局变更。
- 后果：后续修改者读到旧数字，继续手抄；`exec.obr` 的漏改就是这条链的产物。
- 说明：ZCP1 条文本身允许实现自选尾区起点，但“官方标定”示例已过时。

### P2：结构性问题，暂未爆雷

#### C9. 兼容尾区有两套独立表示

- `CpuConfig.ts:84`：`CompatTailBits = 134217728`
- `CpuConfig.ts:87`：`CompatSpaceBytes = 16777216`

两者必须满足 `CompatSpaceBytes × 8 = CompatTailBits`，但没有任何检查。
`KernelWindowCheck` 和 `LinearMapCheck` 只用 `CompatTailBits`；
`CompatFrame` 和 `CpuRuntime` 只用 `CompatSpaceBytes`。
改其中一个，映射区/陷入帧/描述符长度会不一致，启动检查发现不了。

#### C10. 编译器 `int` 把地址空间卡在 2^31 位

`Compiler/ObrCompiler/src/codegen/Layout.hpp:59-70`

```cpp
inline void applySlot(int slot) {
  if (slot == 0) return;
  if (slot < 0 || slot > 7) fail("核心槽不在 0 到 7");
  const int delta = slot * 268435456;
  ...
}
```

- `268435456 × 8 = 2^31` 位，正好是 8 颗 32 MiB 槽的总跨度。
- 第 9 颗核的 `slot = 8` 会让 `8 × 268435456 = 2147483648` 溢出有符号 `int`。
- 编译器布局变量 `kSp/kStack/...` 都是 `int`，所以“官方 8 核”不是 ZCP1 的上限，
  而是编译器 `int` 的上限。
- 未来内存超过 512 MiB（位地址 > 2^32）时，也需要把布局地址从 `int` 升到 `int64_t`。
  `place` 本身已经是 64 位 `movabs`（`Native.cpp:21-29`），指令层不是瓶颈。

#### C11. 核心角色和数量散落

- 0 固件、1 沙盒、2 监督核、3 装入器、4–7 驱动/用户核；
- `boot.obr:57-65`、`flat.obr:91/109/156`、`pool.obr:47`、`window.obr:37-41`、
  `task.obr:269/286/313`、`CoreDispatch.ts`、`NativeCore.ts`、`CpuRuntime.ts`、`build-guest.mjs` 都有硬编码。
- 触发：加核、改角色、改用户核数量。
- 后果：跨 10+ 文件改动，容易漏；编译器还额外卡在 0–7。

#### C12. 终端几何散落

- `console.obr:14-25,44-51`：格子 253952 位、解析状态 +253952、
  属性阵 +425984 到 +917504、48×160；
- `CoreDispatch.ts:430,5267-5281`：缓存同一段格子，长度 253952；
- `KernelWindowCheck.ts:211`：`gridBits = 253952`；
- `Kernel/Docs/README.md:61,157`：同一组 48×160 / 253952 / 425984 / 917504。

- 触发：改分辨率或属性宽度。
- 后果：格子、属性阵、CPU 缓存、自检、文档五处必须同步。

#### C13. 同一个 268435456 有多种含义

| 含义 | 位置示例 |
| --- | --- |
| 32 MiB 槽距（位） | `CpuConfig.RelocateSlotBits`、`SandboxConfig.CoreSlotBits`、`task.obr:kSlot` |
| 256 MiB 传输上限（字节） | `NasConfig.TransferCeil`、`Mailbox.SpanCeilBytes`、`CpuRuntime.ts:3108/3148` |
| ZCP1 `carry/offer` 上限 | `ZCP1.md`、`CpuRuntime.ts` 的指令校验 |
| 2^28 的 mmap 上限 | `MapConfig.MapLengthMax` |
| GPU 显存上限（字节） | `GpuConfig.MemoryByteMax` |

- 风险：全局替换或“看起来一样就合并”会改错语义。
- 建议：所有布局常量带单位后缀（`Bits`/`Bytes`）和模块前缀，禁止裸 `268435456`。

#### C14. 上下文槽数 / 任务表两份

- `CpuConfig.OfficialSlotCount = 256`（`:70`）
- `task.obr:242-243`：`slotLimit() = 256`
- `task.obr:35-37`：`taskLimit() = 512`
- `CpuRuntime.ts:3720`：`ContextSlotCount = OfficialSlotCount`
- `KernelWindowCheck.ts:191`：任务表 512 份

- 触发：改上下文槽数或任务表上限。
- 后果：CPU 槽、任务表、held 语义、自检四处不同步；任务会领不到槽或覆盖槽。

---

## 4. 为什么现有自检挡不住

`KernelWindowCheck` 确实很努力，但它有三个结构性盲区：

1. **看不见 C++**：它运行在 TypeScript 侧，无法读取 `Layout.hpp` 或 `Peephole.cpp`。
   编译器布局改了，它仍然用 `KernelWindow.ts` 里的旧镜像做比较，照样通过。
2. **看不见 `.obr`**：它无法调用 `task.obr:kSpan()`、`exec.obr:compatTail()` 或
   `vfs.obr:vfsEnd()`。它只能用手写算术再算一遍（C7）。
3. **只校验它自己写下的关系**：`CompatTailBits` 与 `CompatSpaceBytes` 的关系没人写，
   所以它不查（C9）；`exec.obr` 的兼容尾区没人写进检查，所以它不查（C0）。

结论：**再加一个手写检查，只会得到第三份布局。**
正确的方向是让检查去比较“生成物”和“唯一源”，而不是让它自己再实现一遍布局。

---

## 5. 根治方案

### 5.1 分层：把“机器”“编译器”“内核”拆开

建议新增一个 `MachineSpec`（JSON 或 `.mjs` 导出的纯对象），只放**输入**：

```json
{
  "addressBits": 32,
  "coreCount": 8,
  "residentCore": 2,
  "sandboxCore": 1,
  "dataFloorBits": 1048576,
  "slotBits": 268435456,
  "ram": { "unitCount": 256, "unitSizeBytes": 2097152 },
  "compat": { "spaceBytes": 16777216, "userFloorBytes": 4096 },
  "compiler": {
    "spAtBits": 68173760,
    "stackAtBits": 68173824,
    "frameAtBits": 70729728,
    "staticAtBits": 71319552,
    "heapPtrAtBits": 70795264,
    "heapAtBits": 71843840,
    "uiAtBits": 70680576,
    "stackStrideBits": 524288,
    "heapStrideBits": 67108864,
    "staticStrideBits": 65536
  },
  "kernel": {
    "taskCount": 512,
    "taskWords": 19,
    "inodeCount": 512,
    "dentryCount": 512,
    "fileCount": 4096,
    "pipeCount": 64,
    "deviceCount": 16,
    "ringRoomBytes": 4096,
    "pathDepth": 128,
    "scratchBytes": 8192,
    "memSlots": 6,
    "memCapBytes": 1048576
  },
  "console": { "cols": 160, "rows": 48, "cellBits": 32, "attrBits": 64 },
  "window": { "bits": 4194304, "perCore": 40, "argBlockBits": 4194304 }
}
```

然后由 `deriveMachineLayout(spec)` 计算**输出**：所有区域的起点/终点、跨度、
`RamBits`、`LineBits`、`MapEndBits`、`CompatTailOrigin`、`KernelWindow`、
`span`、`imageBits`、`vfsEnd`、`gridBase` 等。每个字段带 `Bits`/`Bytes` 后缀，
避免单位混用。

### 5.2 地址空间与内存容量解耦

这是回答“改内存为什么要改 CPU”的核心：

- **CPU 只保留地址宽度**：`LineBits = 2^AddressBits`（当前 32 位 = 4 GiB 位 = 512 MiB 字节）。
- **内存只保留容量**：`RamBits = UnitCount × UnitSizeBytes × 8`。
- **总线/机器布局**负责把两者接起来：
  - `RamEndBits = RamBits`；
  - `CompatTailOrigin = RamEndBits - CompatTailBits`（保持尾区在内存末端）；
  - `MapEndBits = CompatTailOrigin`；
  - `MapArenaOrigin = DataFloorBits + CoreCount × SlotBits`；
  - 校验 `RamBits ≤ LineBits`、`MapEndBits ≥ MapArenaOrigin + FontBits`。
- `MapEndBits` / `CompatTailOrigin` 从 `CpuConfig` **搬到机器/总线布局**。
  `CpuConfig` 可以继续 re-export 旧名字，保持现有 import 不破（ABI 只加法）。
- 结果：改内存只改 `ram.unitCount`（或 `unitSizeBytes`）。
  CPU 配置不动；`MapEndBits` 自动算；内核常量由生成器更新。

如果以后要“改内存连重新生成内核都不需要”，再加一个只读的**机器描述页**
（开机时由主板写到固定低地址，内核读 `RamBits`/`MapEndBits`）。
这层是加法，不改变现有 ABI；但第一步不需要它。

### 5.3 兼容尾区只保留一个表示

- `CompatTailBits = CompatSpaceBytes × 8`，由协议常量推导；
- `CompatTailOrigin = MapEndBits`，由总线布局推导；
- 上电检查：`CompatTailBits === CompatSpaceBytes × 8`；
- `exec.obr:compatTail()`、`start.obr`、`NativeCore`、`CompatFrame`、`CpuRuntime`
  全部读同一个生成值；
- 增加一条兼容 ELF 冒烟：装入一个最小兼容程序，验证入口、`write`、`exit`。

### 5.4 浅切块数派生，不再手抄

- 明确写成“本实现标定：一块 = 一颗”，然后
  `ShallowDimension = UnitCount`（派生），或
  `ShallowDimension = max(1, ceil(totalBits / MaxBlockBits))`（按目标块大小）。
- 上电检查：`ceil(totalBits / ShallowDimension) ≤ Uint32Max`，且 `Blocks.length === ShallowDimension`。
- 删除“必须与颗粒数相同”这类会被误读成协议规则的注释；
  改成“本实现标定如此，ZMP1 不要求”。

### 5.5 编译器 / 内核布局生成

目标是把 C3、C4、C7、C12 的拷贝全部变成生成物：

- `Compiler/ObrCompiler/src/codegen/Layout.hpp` 由 `MachineSpec` 生成（或生成
  `Layout.generated.hpp` 被它 include）；
- `Peephole.cpp` 的 `kBase[]` 改为读同一组常量；
- `KernelWindow.ts` 改为生成文件或从生成文件 re-export；
- `CoreDispatch.ts` / `CpuRuntime.ts` 的帧、临时槽、栈、堆地址改为 import 生成值；
- `task.obr`、`pool.obr`、`window.obr`、`exec.obr`、`console.obr`、`obr.sys.nas.obr`
  用生成标记块：

  ```obr
  /* @generated:begin machine-layout */
  deRfun kSlot(): long { return 268435456L; }
  deRfun kSpan(): long { return 137904128L; }
  /* @generated:end machine-layout */
  ```

  生成器只替换标记块，不改变 Obr 语法，不需要新增语言表面。
- `KernelWindowCheck` 改为 import 同一张生成的区域表，只做不变量校验（不重叠、在界内、
  字体放得下、块跨度放得下），不再手写 `512×19`、`64×448` 这些算术。

### 5.6 窗口 / 参数 / flat 解耦（性能路线的前置条件）

- 把 `argBlockBits` 从 `windowBits` 拆开：
  - 参数块偏移是 ABI，固定为 512 KiB（或新选一个值），放在任务 `bound` 内；
  - 窗口大小可以独立变大；
  - `window.obr` 不再用“1 号窗口”来给参数区让位，而是按实际区域表保留。
- `CoreDispatch` 不再用 `boundLength === 4194304` 判断 flat；
  改为任务元数据里的显式 `region kind`（或能力位），这是加法，不动 19 字任务结构。
- 窗口分配器从“每核 0–8 / 20–32 MiB 的固定 40 格”改为读区域表；
  自适应窗口/段表可以直接复用同一张表。
- 这一步做完，新增的约 206 MiB 才有可能变成任务堆/栈，
  否则扩容只扩大监督核的 mmap 区。

### 5.7 闸门

新增 `Toolchain/layout-check.mjs`（Node，无第三方依赖）：

1. 读 `MachineSpec`，跑 `deriveMachineLayout`；
2. 断言所有不变量（见 5.2/5.3/5.4/5.5）；
3. 重新生成所有生成物，和仓库内容逐字节比较，不一致就失败；
4. 扫描源码/文档，禁止在生成物之外出现已知布局裸数字
   （白名单：协议/测试/生成物）；
5. 跑一组容量矩阵（例如 306 / 384 / 512 MiB），确认派生结果都合法、且没有手改点；
6. 比较运行时/编译器/内核三端的 manifest 版本或哈希，防止只更新一端。

`KernelWindowCheck` 保留，但只做运行时自检；真正的跨语言一致性由 `layout-check` 负责。

### 5.8 阶段建议

| 阶段 | 内容 | 风险 | 结果 |
| --- | --- | --- | --- |
| Phase 0 | 修 `exec.obr.compatTail`；补兼容冒烟；更新 C8 文档；加 `CompatSpaceBytes×8` 检查 | 低 | 止血 |
| Phase 1 | `MachineSpec` + `deriveMachineLayout`；`LineBits`/`MapEndBits`/`ShallowDimension` 派生；`KernelWindowCheck` 改用派生值 | 中 | 改内存只改一个数 |
| Phase 2 | 生成 TS/C++/OBR 常量；去掉 C3/C4/C7 的手抄；`layout-check` 闸门 | 中高 | 跨语言不会再漂 |
| Phase 3 | 固定地址宽度 + 总线布局；`MapEndBits` 移出 CPU；可选机器描述页；>512 MiB 时 64 位审计 | 高 | 地址空间与内存彻底解耦 |
| Phase 4 | 窗口/参数/flat 解耦；段表/自适应窗口；任务可用新增内存 | 高 | 性能路线落地 |

Phase 0 现在就能做；Phase 1/2 是“根治耦合”；Phase 3/4 与已有的自适应窗口架构方案合并推进。

### 5.9 不建议的做法

- **不要**再加一份手写检查来“保证”同步。检查本身也会成为第三份布局。
- **不要**全局替换 `268435456` / `262144`。它们在不同模块有不同语义（C13）。
- **不要**把窗口大小继续和参数块偏移绑在一起。性能路线第一步就会撞上 C6。
- **不要**为了扩容去改 `ZCP1` 指令或任务结构。当前指令的 `place` 已是 64 位，
  任务结构 19 字也不需要动。
- **不要**只改 `LineBits` 而不改 `MapEndBits`，或只改内存不改 `exec.obr`；
  当前自检能挡住前者，挡不住后者。

---

## 6. 决策记录（2026-11-17）

1. **P0 不做止血补丁**：`exec.obr` 的 `compatTail()` 直接改为调用生成的
   `kCompatTail()`；旧值 `2432696320` 从源文件中消失，而不是改成另一个手写值。
2. **根治范围选 B**：`MachineSpec` + 派生器 + 生成 TS/C++/OBR + `layout-check` 闸门。
   A 是最小派生，已被 B 覆盖；C（地址空间/总线完全解耦、窗口/段表）写进
   本地规划 `Window and Scheduler Eradication`（不交付），待后续实施。
3. **地址宽度保持 32 位位地址**（512 MiB 字节上限）。
   `>512 MiB` 需要 64 位位地址，属于下一阶段；同时要审计编译器 `int` 布局变量。
4. **文档策略**：ZerOS 产品文档更新到当前生成值，并注明“由 `MachineSpec.json` 派生”。
   `Documents/Protocol/.../ZCP1.md` 的官方标定示例仍写着旧尾区，属于协议文档轮次，
   本轮不改（不动 ZKP1/ZPP1，也不在协议轮次外改 ZCP1 的规范性示例）。

---

## 7. 证据索引

### 内存 / CPU

- `ZerOS-PRO/Hardware/Memory/Config/MemoryConfig.ts:195-233`
- `ZerOS-PRO/Hardware/Cpu/Config/CpuConfig.ts:70-93`
- `ZerOS-PRO/Hardware/Cpu/Test/KernelWindowCheck.ts:149-177,188-221`
- `ZerOS-PRO/Hardware/Cpu/Test/LinearMapCheck.ts:57-64`
- `ZerOS-PRO/Hardware/Memory/Structure/BlockSpan.ts:88-95`
- `Documents/Protocol/PhysicalHardware/Memory/ZMP1.md:214-216,640-641`

### 兼容尾区

- `ZerOS-PRO/Hardware/Cpu/Config/CpuConfig.ts:81-90`
- `ZerOS-PRO/Hardware/Cpu/Structure/CompatFrame.ts:29-36`
- `ZerOS-PRO/Hardware/Cpu/Native/NativeCore.ts:277`
- `ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts:4044-4052`
- `ZerOS-PRO/Kernel/Exec/exec.obr:125-128,242`
- `ZerOS-PRO/Kernel/Init/start.obr:67-68`

### 编译器布局

- `Compiler/ObrCompiler/src/codegen/Layout.hpp:11-18,31-33,43-70`
- `Compiler/ObrCompiler/src/codegen/Peephole.cpp:125`
- `Compiler/ObrCompiler/src/image/Native.cpp:21-29`
- `Compiler/ObrCompiler/src/image/Write.cpp:611-614`
- `ZerOS-PRO/Hardware/Cpu/Config/KernelWindow.ts:71-75,109-135`
- `ZerOS-PRO/Hardware/Cpu/Host/CoreDispatch.ts:171-185,389-406,5234-5281`
- `ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts:3658-3666`
- `ZerOS-PRO/Kernel/Init/start.obr:524`
- `Compiler/ObrCompiler/lib/obr/sys/nas.obr:206-210`

### 窗口 / 参数

- `ZerOS-PRO/Kernel/Mm/window.obr:10-12,34-62`
- `ZerOS-PRO/Kernel/Exec/spawn.obr:12-18,80-98,253-256`
- `ZerOS-PRO/Kernel/Exec/flat.obr:114-121,188-198`
- `ZerOS-PRO/Hardware/Cpu/Host/CoreDispatch.ts:780,871`
- `ZerOS-PRO/Resource/Bin/arg.mr:2`
- `ZerOS-PRO/Resource/App/sh/Run/run.obr:37-39`
- `ZerOS-PRO/Resource/Bin/env.obr:19`
- `ZerOS-PRO/Resource/Bin/xargs.obr:36`

### 内核表 / 控制台

- `ZerOS-PRO/Kernel/Proc/task.obr:13-28,241-253`
- `ZerOS-PRO/Kernel/Fs/vfs.obr:20-150,191-213`
- `ZerOS-PRO/Kernel/Fs/console.obr:14-51`
- `ZerOS-PRO/Hardware/Cpu/Test/KernelWindowCheck.ts:188-216`
- `ZerOS-PRO/Hardware/Cpu/Host/CoreDispatch.ts:430,5267-5281`

### 文档漂移

- `ZerOS-PRO/Hardware/Sandbox/Config/SandboxConfig.ts:39-44`
- `ZerOS-PRO/Kernel/Docs/README.md:57`
- `ZerOS-PRO/Hardware/Cpu/Docs/README.md:9`
- `ZerOS-PRO/Hardware/Memory/Docs/OfficialApi.md:52,54,64,96,111`
- `Documents/Protocol/PhysicalHardware/Cpu/ZCP1.md:458`

---

## 8. 已落地（2026-11-17）

本轮没有做“把 `2432696320` 改成 `4160749568`”的止血，而是把来源收成一条：

1. **唯一输入**：`ZerOS-PRO/Hardware/Machine/MachineSpec.json`，含地址宽度、核槽、
   RAM、兼容尾区、编译器布局、内核表尺寸、终端几何和窗口标定。
2. **唯一派生器**：`Toolchain/gen-machine-layout.mjs`，生成：
   - `ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts`
   - `Compiler/ObrCompiler/src/codegen/Layout.generated.hpp`
   - `task.obr` 的 machine-layout / task-limit / slot-limit / task-stride / table-base 标记块
   - `obr.sys.nas.obr` 的 nas-hold、`font.obr` 的 font-base、`suite.obr` 的 suite-scratch
3. **地址空间与容量解耦**：
   - `LineBits = 2^AddressBits`，当前 32 位 = 4294967296，不再等于 `UnitCount × UnitSizeBytes × 8`；
   - `MapEndBits = RamBits - CompatTailBits`，随 RAM 派生；
   - `RamBits <= LineBits` 由 `KernelWindowCheck` / `LinearMapCheck` 校验；
   - 改内存只需改 `MachineSpec.json` 的 `ram.unitCount`，CPU 的地址宽度、槽距、
     编译器窗口、监督核窗口都不动。
4. **浅切伪耦合移除**：`ShallowDimension` 由 `ram.shallowPolicy` 派生；
   当前 `per-unit` 得 256，`max-block` 得 2，两者都合法；ZMP1 不要求它等于 `UnitCount`。
5. **兼容尾区单一表示**：`CompatTailBits = CompatSpaceBytes × 8`；
   `exec.obr:compatTail()` 改为调用生成的 `kCompatTail()`，旧值 `2432696320` 已消失。
6. **编译器/运行时去重**：`Layout.hpp`、`Peephole.cpp`、`KernelWindow.ts`、
   `CoreDispatch.ts`、`CpuRuntime.ts`、`task.obr`、`obr.sys.nas.obr`、`console.obr`
   不再各自维护同一组地址。
7. **自检修正**：`KernelWindowCheck` 不再用 `128×512 + 256×256 + 256×4096` 这套
   已经偏小的旧 VFS 算式；它改用生成的 `VfsEndBits` / `GridEndBits` / `AttrEndBits`，
   并新增 `CompatSpaceBytes × 8 == CompatTailBits` 检查。

验证证据：

- `npm test`：生成物一致、RAM 独立性测试、consistency、repo-checks、protocol-check、
  lint-SKILL 全过。
- `node Toolchain/gate.mjs --only 2,3`：第 2、3 件全过，`build-guest` 89.7 s。
- `node Compiler/Debugger/Tools/ztrace-scenarios.mjs --out ztrace-out/ztrace-layout-12-final
  --timeout 180000 --key-delay 1000`：**12/12 required 全过，0 known**。
- `node Toolchain/machine-layout.test.mjs`：证明 384 MiB 与 512 MiB 的
  `lineBits/slotBits/compiler*/supervisor*/window*` 完全相同，只有
  `ramBits/mapEndBits/shallowDimension` 变。

仍未做的（属于下一份 Plan，不在本轮）：

- 每核 32 MiB `bound` 与 legacy/flat 双路径的根除；
- 全局物理池、段表/软件 TLB、窗口大小与参数块偏移解耦；
- 控制台几何和 VFS 尺寸函数的完全生成（当前由 `machine-layout.test.mjs`
  静态比对，避免漂移）；
- >512 MiB 时 `AddressBits` 升到 64 位并审计编译器 `int` 布局变量。

这些写在本地规划 `Window and Scheduler Eradication`（不交付）。

## 9. 一句话总结

**改内存要改 CPU，是因为“内存容量”被写成了“CPU 位元线长度”；改一个数要改一堆，
是因为同一张地址图在 TS、C++、OBR 里各有一份手抄，而自检只看得到其中一份。**

先把容量/地址图收进一个 `MachineSpec`，用派生的 `MachineLayout` 生成三端常量，
再用 `layout-check` 保证生成物不漂；这样内存只改一个数，CPU 只保留地址宽度，
内核/编译器/运行时不再各自维护一份“看起来一样”的数字。
