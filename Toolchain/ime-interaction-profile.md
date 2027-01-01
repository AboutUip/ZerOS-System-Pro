# IME 交互短诊断

在仓库根目录用 Windows、PowerShell（需能执行本地脚本和读取进程计数器）、Node 和现有 Chrome 测试依赖执行：

```powershell
$guest = (Resolve-Path .\disposable-install\Root).Path
node Toolchain/ime-interaction-profile.mjs --source "$guest" --rows 8192 --samples 1 --idle-ms 2500 --paste-bytes 2048
```

必须提供已构建的独立客卷绝对路径；`--source` 优先，也可设置 `ZEROS_GUEST_ROOT` 后省略 `--source`。启动前按真实路径排除默认 NAS 卷、它的父子目录以及与临时会话重叠的来源；来源路径或产品映像目录中的链接也会被拒绝。映像校验只检查产品目录，不读取来源卷的账户、主目录或运行数据。

上例给出了数值默认项。`--rows` 为 1024–105004，`--samples` 为 1–20，空闲窗口 2000–30000 ms，粘贴 1024–16384 字节。多次采样示例：

```powershell
node Toolchain/ime-interaction-profile.mjs --source "$guest" --rows 32768 --samples 3
```

`--samples` 同时指定候选周期数和同一次后台构建中的并发按键/退格对数。实际能确认的并发样本数取决于构建窗口；样本不足时仍保留观测数据并以 `failedPhase: "coverage"` 退出，不额外启动构建或用构建后的输入补数。该入口独立于验收和压力套件。

只校验来源和映像、以及运行独立离线测试：

```powershell
node Toolchain/ime-interaction-profile.mjs --source "$guest" --preflight-only
node --test Toolchain/ime-interaction-profile.test.mjs
```

`stage`、`assertIsolated` 和 `withBrowser` 使用 `os.tmpdir()` 下的唯一目录、标志文件、独立客卷、临时 Chrome 配置、动态端口及 `sensitive:true`。只从映像源复制产品文件，使用资源目录中的系统配置；账号、口令、单表和剪贴板内容均为临时合成数据。使用现有隔离剪贴板及正常授权按钮，不访问宿主剪贴板。脚本不更改授权策略。正常退出或测试抛错时删除临时会话，只保留控制台所指的 `metrics.json`。若强制终止进程，须清理对应的 `zeros-ime-profile-*` 临时目录。失败退出码非零，`failedPhase` 标出失败阶段；不输出异常中的屏幕、CDP 响应或口令。

## 读数边界

- `bootToLoginGridMs` 从调用 `withBrowser` 前到登录提示网格被观察到，含测试服务、固件与浏览器启动。`navigationToLoginObservationMs` 是页面自身的 `performance.now()`；`loginToShellMs` 从提交合成账号前到 Shell 提示符。其余时间来自 Node 单调时钟。`firstCommand` 是首次外部命令 `id -u`，`editMs` 到命令行回显，`firstOutputMs` 和 `promptMs` 从提交 Enter 前分别到观察到预期结果和新提示符。各值包括 CDP 与观察开销。
- `chrome.idle.cpuPercentOneCore` 是本次浏览器进程树的用户态和内核态 CPU 时间增量除以采样跨度，100% 表示一个逻辑核。以 PowerShell CIM 读取 Chrome 及其子进程，排除 Node、NAS 服务与采样器；只累计相邻样本中均存在的进程，可能漏掉短命进程。`chrome.peakWorkingSetBytes` 是全程采样工作集总和的最大值，共享页可重复计数，也可能漏掉瞬时峰值。`chrome.idle` 另给空闲段实际样本数和跨度。采样间隔为 400 ms 加查询开销，空闲期包含光标闪烁和观测开销。`rendererIdle` 仅为 CDP 主页面的任务忙碌比例和 JS 堆采样峰值，不能代表整机 CPU 或客机内存。进程计数缺失时不宣告完整成功。
- `progress` 取自客机后台 `ime init` 真实 stderr 的完整进度行，仅保存计数及观察时刻。后台任务使用独立的标准输入、输出，不占前台 PTY；前台 Shell 保持可编辑。`concurrent` 是在已经观测到 build 后发送物理字母和退格至网格变化的耗时。退格后立即重读进度；若从该次读取之后的新记录中看到更大的已完成单元数，才标记 `overlapConfirmed`。`buildObservedMs` 到构建进度完成；`publishAndWaitMs` 还包含发布、Shell `wait` 和提示符。随后前台执行 `ime reload` 并确认索引就绪。这里测的是**并发建索引**，没有将前台同步重载期间的输入算作并发测量。
- `candidates`：先用一轮独立物理键输入校准，随后重复指定次数。`prefixGridMs` 对应首键，`triggerGridMs` 从第二键提交前到候选行内容匹配。`compositorUpperMs` 从同一时刻到网格命中后 Chrome 首个匹配的合成区域返回；只在内存中对比末行局部像素，校准要求两次画面一致并区别于前缀。无图像、候选正文或原始键流写入报告。该值含串行采样、编码与 CDP 开销，不能当作物理显示器的首次扫描时间。
- `switchToAsciiAndKeyMs` 是切换输入方案加首个普通键回显的合计。`paste.requestToSuffixGridMs` 从发出粘贴快捷键测到末尾标记可见，并以临时客机文件核对完整内容。切换、粘贴、启动和首次外部命令各测一次。单次测量只描述该次运行，不用于推断 p95 或替代压力验收。

`candidates` 和 `concurrent` 按采样顺序保留每次已测得的数值（含未确认重叠的并发尝试）。`summary.candidates` 和 `summary.concurrent` 按字段分别给出 `count`、`mean`、`p50`、`p95`、`p99`、`max`；并发统计只用已确认样本。分位数采用最近秩 `ceil(p × count)`，空序列记为 `null`；样本少时多个分位数会等于最大值。
