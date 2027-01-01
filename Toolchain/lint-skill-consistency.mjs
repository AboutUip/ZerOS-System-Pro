/**
 * Obr Language Tools 不再重复实现编译器的语义检查。保留语言事实表，
 * 分别核对 obrc 前端、插件的诊断定位与本地结构检查，以及语言规范的规则面。
 * 在 Toolchain 执行：node ./lint-skill-consistency.mjs（npm test 已串入）。
 *
 * 比对口径：
 * 1. lint 侧集合：从 obrc 解析器与语义检查器取证，按事实表核对错误消息；
 *    插件侧运行真实分词器和诊断适配器，验证合法输入不被标红、错误没有错位。
 * 2. SKILL 侧集合：把「## 现在接受」起各节（「还没有」除外）正文按中文句号/分号切成
 *    句子，句中同时命中【标记面】与【规范词】的句子算一条 SKILL 规则条目：
 *    - 标记面：
 *      @Destruct / @Overwrite / @Fails / @Friend / throw / try / catch / fail.of；
 *    - 规范词：必须 / 不能 / 不得 / 只接受 / 拒绝 / 编译失败 / 需要 / 只能 / 至多 / 禁止。
 *    `#VERSION` 门槛句不在标记面里——SKILL 把版本前提写在条目开头（如「失败值（#VERSION 2）」），
 *    由事实表按定向正则跨句取证。
 * 3. 事实表（下方 FACTS）：每条可校验语言事实声明三组正则——
 *    - governs：认领 SKILL 规则条目（句子级，一条句子被任一事实认领即视为有覆盖）；
 *    - evidence：在 SKILL 规则面文本里取语言事实的依据（带 [^。；]* 的正则限同句取证；
 *      版本门槛类允许跨句，因为版本前提写在条目开头）；
 *    - lint：在编译器前端取对应诊断或解析规则。
 *    kind=lint 的事实要求 evidence 与 lint 双侧命中；kind=compiler 的事实只在 SKILL 取证
 *    （由编译器回归负责）。
 * 4. 报差异即退出码 1，三类标签：
 *    【缺漏】kind=lint 事实 SKILL 有依据而 lint 无对应检查；或 SKILL 规则条目没有被
 *            任何事实认领（比对表需要扩，或确认该条不属 lint 面后登记 compiler 事实）。
 *    【多余】插件在合法语法或无可靠位置的输入上产生错误诊断。
 *    【矛盾】事实单侧命中（措辞漂移，两侧对不上）；「还没有」节出现 lint 管辖的标记面
 *            （lint 在强制 SKILL 声明还没有的表面）；或 lint 消息提到「还没有」里的能力。
 * 5. 粒度限制：句子是最小比对单元，句内未被事实 governs 覆盖的次要措辞不单独报警；
 *    编译器语义规则按正则取证，不比对动态插入的函数名、类名。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Source, tokenize } from "../Compiler/ObrLanguageTools/src/scan.js";
import { parseJsonDiagnostics } from "../Compiler/ObrLanguageTools/src/compiler.js";
import { directives, intrinsics, keywordDocs } from "../Compiler/ObrLanguageTools/src/builtins.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const FRONTEND = path.join(repoRoot, "Compiler", "ObrCompiler", "src");
const SKILL_PATH = path.join(repoRoot, "Documents", "Skills", "ObrLanguage", "SKILL.md");

/* 标记面与规范词：决定哪些 SKILL 句子算规则条目（口径第 2 条）。
   sizeof/offsetof/alignof 自 M-A 起进标记面（编译器有保留名检查）；
   span[ 自 M-B 起进标记面（只认类型形态 span[，裸 span 标识符/调用不算）；
   out/ref 自 M-C 起进标记面（只认独立词，`obr::print::out` 这类限定名不算）。
   volatile 自 M-D 起、atomic/MemoryOrder/memory::fence 自 M-E 起进标记面。 */
const MARKERS = /@(?:Destruct|Overwrite|Fails|Friend)\b|\b(?:throw|try|catch)\b|fail\.of|\b(?:sizeof|offsetof|alignof)\b|span\[|(?<![:.\w])(?:out|ref)\b|\bvolatile\b|\batomic\b|MemoryOrder|memory::fence/;
const NORMATIVE = /必须|不能|不得|只接受|拒绝|编译失败|需要|只能|至多|禁止/;

/* 「还没有」节里声明没有的能力：lint 不得强制、不得提及。 */
const NOT_YET = /宏|多重继承|垃圾回收|JSON|随机数|std::rout|system\.mr/;

const problems = [];
function flag(tag, message) {
  problems.push(`【${tag}】${message}`);
}

/* 不要求干净克隆预装宿主编译器。只依赖仓库内的前端源码和纯 JS 模块。 */
const frontend = ["parse", "sema"].flatMap(dir => {
  const base = path.join(FRONTEND, dir);
  return fs.readdirSync(base).filter(file => file.endsWith(".cpp"))
    .map(file => fs.readFileSync(path.join(base, file), "utf8"));
}).join("\n");

function checkPlugin(ruleText) {
  const file = path.join(here, "sample.obr");
  const valid = `#VERSION 2
#DYN
/* ( */ @Fails deRfun f(out long x, ref span[byte] s): void {
  string ignored = "} //";
  volatile long* p = (volatile long*)64L;
  x = sizeof(long);
}`;
  const lines = valid.split("\n");
  const scan = text => tokenize(new Source(file, text)).issues;
  if (scan(valid).length) flag("多余", "合法的注解、指针、切片或注释被结构诊断误报");
  for (const [bad, row] of [["#VERSION 3", 0], ["#DYN arg", 0], ["// }\n/*", 1], ["deRfun f(): void {\n]", 1]]) {
    const issues = scan(bad);
    if (issues.length !== 1 || issues[0].line !== row) flag("缺漏", `结构诊断未正确定位：${bad}`);
  }
  for (const name of Object.keys(directives["@"])) {
    if (!ruleText.includes("@" + name) || !keywordDocs[name]) flag("矛盾", `@${name} 缺少规范依据或悬浮说明`);
  }
  for (const name of ["sizeof", "alignof", "offsetof"]) {
    if (!intrinsics.some(s => s.name === name)) flag("缺漏", `内建函数没有补全：${name}`);
  }
  if (parseJsonDiagnostics({ diagnostics: [{ file: 'other.obr', line: 2, message: '错误' },
    { file, message: '没有位置' }] }, file, lines).length) {
    flag("多余", "无位置或属于其他文件的错误不应画线");
  }
  for (const message of frontend.matchAll(/\bfail\(\s*"([^"\n]+)"/g)) {
    const result = parseJsonDiagnostics({ diagnostics: [{ file, line: 3, message: message[1] }] }, file, lines);
    if (result.length !== 1 || result[0].line !== 2 || result[0].message !== message[1].trim()) {
      flag("缺漏", `插件未正确转交编译器诊断：${message[1]}`);
    }
  }
}

/* ---------- SKILL 侧：切节、切句、筛规则条目 ---------- */

function extractSections(skillText) {
  const body = skillText.replace(/^---[\s\S]*?\r?\n---\r?\n/, "");
  const sections = [];
  let current = null;
  for (const line of body.split(/\r?\n/)) {
    const heading = /^##\s+(.*)$/.exec(line);
    if (heading) {
      current = { title: heading[1].trim(), lines: [] };
      sections.push(current);
      continue;
    }
    if (current) current.lines.push(line);
  }
  return sections.map((s) => ({ title: s.title, text: s.lines.join("\n") }));
}

function splitSentences(text) {
  return text
    .split(/[。；]/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/* ---------- 事实表（口径第 3 条） ---------- */

const FACTS = [
  {
    id: "overwrite-v2",
    kind: "lint",
    desc: "@Overwrite 需要 #VERSION 2",
    governs: /@Overwrite[^。；]*需要\s*`?#VERSION 2/,
    evidence: [/@Overwrite[^。；]*需要\s*`?#VERSION 2/],
    lint: [/@Overwrite 需要 #VERSION 2/],
  },
  {
    id: "dtor-v2",
    kind: "lint",
    desc: "@Destruct 需要 #VERSION 2",
    governs: /@Destruct[^。；]*需要\s*`?#VERSION 2/,
    evidence: [/@Destruct[^。；]*需要\s*`?#VERSION 2/],
    lint: [/@Destruct 需要 #VERSION 2/],
  },
  {
    id: "fails-v2",
    kind: "lint",
    desc: "@Fails 属失败值面，失败值需要 #VERSION 2",
    governs: null,
    evidence: [/失败值\*{0,2}（`#VERSION 2`）/, /@Fails/],
    lint: [/@Fails 需要 #VERSION 2/],
  },
  {
    id: "throw-v2",
    kind: "lint",
    desc: "throw / try / catch 需要 #VERSION 2",
    governs: null,
    evidence: [/失败值\*{0,2}（`#VERSION 2`）/, /\bthrow\b[\s\S]{0,400}?\btry\b[\s\S]{0,400}?\bcatch\b/],
    lint: [/throw 需要 #VERSION 2/, /try 需要 #VERSION 2/],
  },
  {
    id: "fail-value-v2",
    kind: "lint",
    desc: "失败值（fail.of / catch(fail)）需要 #VERSION 2",
    governs: null,
    evidence: [/失败值\*{0,2}（`#VERSION 2`）/, /fail\.of/],
    lint: [/fail\.of 需要 #VERSION 2/],
  },
  {
    id: "dtor-no-params",
    kind: "lint",
    desc: "@Destruct 零参",
    governs: /@Destruct[^。；]*零参/,
    evidence: [/@Destruct[^。；]*零参/],
    lint: [/@Destruct 必须没有参数/],
  },
  {
    id: "dtor-void",
    kind: "lint",
    desc: "@Destruct 返回 void",
    governs: /@Destruct[^。；]*`: void`/,
    evidence: [/@Destruct[^。；]*`: void`/],
    lint: [/@Destruct 只能返回 void/],
  },
  {
    id: "dtor-single",
    kind: "lint",
    desc: "@Destruct 每类至多一个",
    governs: /@Destruct[^。；]*每类至多一个/,
    evidence: [/@Destruct[^。；]*每类至多一个/],
    lint: [/类里只能有一个 @Destruct/],
  },
  {
    id: "dtor-not-overwrite",
    kind: "lint",
    desc: "@Destruct 不能同时 @Overwrite",
    governs: /不能同时 `@Overwrite`/,
    evidence: [/不能同时 `@Overwrite`/],
    lint: [/@Overwrite 和 @Destruct 不能写在同一个方法上/],
  },
  {
    id: "dtor-not-ctor",
    kind: "lint",
    desc: "@Destruct 不能写在构造上",
    governs: /@Destruct[^。；]*不能写在构造上/,
    evidence: [/@Destruct[^。；]*不能写在构造上/],
    lint: [/@Destruct 不能写在构造上/],
  },
  {
    id: "fails-not-dtor",
    kind: "lint",
    desc: "@Fails 不能标在析构上",
    governs: /不能标在析构上/,
    evidence: [/不能标在析构上/],
    lint: [/析构不能是可失败的/],
  },
  {
    id: "friend-args",
    kind: "lint",
    desc: "@Friend 只接受类名列表",
    governs: /@Friend\(类名/,
    evidence: [/@Friend\(类名/],
    lint: [/@Friend 缺少名字/],
  },
  {
    id: "friend-class-only",
    kind: "lint",
    desc: "@Friend 列出的必须是类",
    governs: /@Friend` 列出的必须是类/,
    evidence: [/@Friend` 列出的必须是类/],
    lint: [/@Friend 列出的不是类/],
  },
  {
    id: "fails-consistency",
    kind: "compiler",
    desc: "接口实现的失败性必须与接口一致，基类构造可失败时派生构造也要标 @Fails",
    governs: /失败性必须与接口一致/,
    evidence: [/失败性必须与接口一致/],
  },
  {
    id: "ctor-not-overwritten",
    kind: "compiler",
    desc: "构造不能被覆盖（@Overwrite 写在构造上编译失败）",
    governs: /构造不能被覆盖/,
    evidence: [/构造不能被覆盖/],
  },
  {
    id: "layout-builtin",
    kind: "compiler",
    desc: "sizeof/offsetof/alignof 编译期内建：折常量、单位是位、槽跨度与值自然宽度之别（编译器管，regress 钉入）",
    governs: /\b(?:sizeof|offsetof|alignof)\b/,
    evidence: [/`sizeof\(T\)`/, /sizeof 是槽跨度/, /alignof 是值自然宽度/, /单位是位/],
  },
  {
    id: "layout-reserved",
    kind: "lint",
    desc: "sizeof/offsetof/alignof 保留给编译期内建，用户函数/常量不得同名",
    governs: /保留给编译期内建/,
    evidence: [/保留给编译期内建/],
    lint: [/保留给编译期内建/],
  },
  {
    id: "span-element",
    kind: "lint",
    desc: "span[T] 元素类型只接受标量/指针/类引用/枚举/fn，ZCP3 另接受 struct/@Packed/union/long double/float32；string/集合/接口/void/定长数组/嵌套 span/closure 拒绝",
    governs: /`span\[T\]` 元素类型只接受/,
    evidence: [/`span\[T\]` 元素类型只接受标量、指针、类引用、枚举、`fn\(\.\.\.\)`/],
    lint: [/span 的元素类型只接受/],
  },
  {
    id: "span-value-elements",
    kind: "compiler",
    desc: "span 值元素按真实布局字节宽度、字段修改回写、越界 code 1、for-in 值拷贝；legacy 对新增值元素明确拒绝",
    governs: /span\[/,
    evidence: [/真实布局字节宽度/, /直接修改并回写底层/, /`code = 1`/],
  },
  {
    id: "inline-fixed-array",
    kind: "compiler",
    desc: "内联定长数组 array[T, N] 值类型：行主序连续、真实布局步长、64 位字补齐、越界 code 1、不支持位置明确拒绝",
    governs: /array\[/,
    evidence: [/`array\[T, N\]` 是内联定长数组值类型/, /元素之间无额外填充/, /失败值 `code = 1`/],
  },
  {
    id: "span-ctor-address",
    kind: "compiler",
    desc: "span[T] 构造使用指针或整数字节地址以及整数个数",
    governs: /构造 `span\[T\]\(地址, 个数\)`/,
    evidence: [/构造 `span\[T\]\(地址, 个数\)`[^。；]*必须是指针或整数字节地址[^。；]*个数是整数/],
  },
  /* M-C：out/ref 形参（多返回值）。标记面自 M-C 起收 out/ref 独立词；
     下列事实共用宽 governs（同 layout-builtin 先例），evidence 按各自事实取证。 */
  {
    id: "out-ref-abi",
    kind: "compiler",
    desc: "out/ref ABI 逐位等于 long* + &x（同一地址字槽，与存量 long* 互调）",
    governs: /(?<![:.\w])(?:out|ref)\b/,
    evidence: [/ABI 逐位等于 `long\*` \+ `&x`/, /同一参数槽/, /都走同一槽/],
  },
  {
    id: "out-ref-lvalue",
    kind: "compiler",
    desc: "out/ref 实参必须是可赋值左值（变量/字段/下标/*指针），字面量与表达式拒绝",
    governs: /(?<![:.\w])(?:out|ref)\b/,
    evidence: [/实参必须是可赋值左值/, /out\/ref 形参的实参必须是可赋值左值/],
  },
  {
    id: "out-ref-write-only",
    kind: "compiler",
    desc: "out 只写、ref 读写；out 形参名当值用编译失败",
    governs: /(?<![:.\w])(?:out|ref)\b/,
    evidence: [/`out` 是只写/, /`ref` 是读写/, /out 形参只能写，不能读/],
  },
  {
    id: "out-ref-signature",
    kind: "compiler",
    desc: "修饰词进签名（重载/接口实现/覆盖比对区分 out/ref/无修饰）与 mangling（pointee 同修）",
    governs: /(?<![:.\w])(?:out|ref)\b/,
    evidence: [/修饰词进签名/, /都进 mangling/],
  },
  {
    id: "out-ref-fails-inline",
    kind: "compiler",
    desc: "out/ref 形参函数禁止内联；@Fails + out 失败路径不写出参",
    governs: /(?<![:.\w])(?:out|ref)\b|@Fails/,
    evidence: [/禁止内联/, /失败路径不写出参/],
  },
  {
    id: "out-ref-tptr",
    kind: "compiler",
    desc: "出参类型可以是任意层指针（out Node* 与 out long** 均可用）",
    governs: /(?<![:.\w])(?:out|ref)\b/,
    evidence: [/任意层指针/, /`out long\*\*` 现在也支持/],
  },
  {
    id: "out-span",
    kind: "compiler",
    desc: "out span[byte] 出参形态启用（M-B 决定 3 的启用点）",
    governs: /(?<![:.\w])(?:out|ref)\b/,
    evidence: [/`out span\[byte\]` 可用/, /整值写回/],
  },
  {
    id: "out-service-boundary",
    kind: "compiler",
    desc: "out/ref 语言 ABI 与按 ZKABI2 规范登记的进程请求分离",
    governs: /(?<![:.\w])(?:out|ref)\b/,
    evidence: [/进程服务不使用固定窗口槽/, /ZKABI2 的队列提交字节寻址的请求和结果/, /ZKABI2\.md\)登记，不属于 out\/ref 的语言 ABI/],
  },
  {
    id: "out-ref-param-only",
    kind: "lint",
    desc: "out/ref 只修饰参数类型（返回类型/字段/变量类型不带）",
    governs: /(?<![:.\w])(?:out|ref)\b/,
    evidence: [/只修饰参数类型/],
    lint: [/param\.mode = takeParamModifier\(\);/, /const ParsedType ret = parseType\(\);/],
  },
  {
    id: "out-ref-no-void",
    kind: "lint",
    desc: "out/ref 形参不能是 void",
    governs: /(?<![:.\w])(?:out|ref)\b/,
    evidence: [/出参形参不能是 `void`/],
    lint: [/参数不能是 void/],
  },
  {
    id: "out-ref-multilevel",
    kind: "compiler",
    desc: "out/ref 出参支持多层指针，非法多层目标按多级指针规则拒绝",
    governs: /(?<![:.\w])(?:out|ref)\b/,
    evidence: [/多层指针目标限制与普通指针一致/, /`out string\*\*` 拒绝/],
  },
  /* M-D：volatile 指针（MMIO/共享字访问面）。M-E：obr::atomic / MemoryOrder / memory::fence。
     共用宽 governs（同 out-ref 先例），evidence 按各自事实取证。 */
  {
    id: "volatile-scalar-pointee",
    kind: "lint",
    desc: "volatile 指针的点类型只接受单字标量（结构体/类名点类型要符号表，编译器管）",
    governs: /\bvolatile\b/,
    evidence: [/点类型只接受单字标量/],
    lint: [/volatile 指针的点类型只能是单字标量/],
  },
  {
    id: "volatile-pointer-only",
    kind: "lint",
    desc: "volatile 只能修饰指针类型（要写 volatile T*）",
    governs: /\bvolatile\b/,
    evidence: [/只能修饰指针类型/],
    lint: [/volatile 只能修饰指针类型/],
  },
  {
    id: "volatile-conversion",
    kind: "compiler",
    desc: "volatile↔普通指针隐式互转拒绝，同点类型显式转换才放行；无关指针不能互转",
    governs: /\bvolatile\b/,
    evidence: [/不能隐式互转/, /显式转换/, /无关指针不能互转/],
  },
  {
    id: "volatile-peephole",
    kind: "compiler",
    desc: "volatile 访问必须保留次数及顺序",
    governs: /\bvolatile\b/,
    evidence: [/volatile 是语义：逐条保留访问/, /不合并、不转发、不重排/],
  },
  {
    id: "volatile-dual-track",
    kind: "compiler",
    desc: "volatile 是语义、硬件白名单是仿真内部保险，双轨不互相替代",
    governs: /\bvolatile\b/,
    evidence: [/是语义/, /是仿真内部保险/],
  },
  {
    id: "atomic-signature",
    kind: "compiler",
    desc: "obr::atomic 签名面：volatile long* 地址参数、cas/fetchAdd 返回旧值",
    governs: /\batomic\b/,
    evidence: [/地址参数必须是 `volatile long\*`/, /返回旧值/],
  },
  {
    id: "atomic-align",
    kind: "compiler",
    desc: "原子操作的常量地址必须按 8 字节对齐",
    governs: /\batomic\b/,
    evidence: [/常量地址必须按 8 字节对齐/],
  },
  {
    id: "atomic-order",
    kind: "lint",
    desc: "内存序三档（Acquire/Release/SeqCst），不提供 relaxed；序必须写 MemoryOrder 常量（编译期标注）",
    governs: /MemoryOrder/,
    evidence: [/三档/, /不提供 relaxed/, /必须写 MemoryOrder 的常量/],
    lint: [/内存序必须写 MemoryOrder 的常量（Acquire\/Release\/SeqCst）/],
  },
  {
    id: "fence-semantics",
    kind: "compiler",
    desc: "memory::fence 使用 ZCP3 fence 指令",
    governs: /memory::fence/,
    evidence: [/`memory::fence\(\)` 由 ZCP3 指令执行/],
  },
  {
    id: "atomic-fence-runtime",
    kind: "compiler",
    desc: "cas、fetchAdd 和栅栏均由指令执行，原子更新返回旧值",
    governs: /\bcas\b|\bfetchAdd\b/,
    evidence: [/`cas`、`fetchAdd` 和 `memory::fence\(\)` 由 ZCP3 指令执行/, /`cas` \/ `fetchAdd` 返回旧值/],
  },
  {
    id: "boundary-table",
    kind: "compiler",
    desc: "不可恢复停机 vs 失败值边界表（编译拒绝/失败值/停机桩/硬件值域分界）",
    governs: /不可恢复停机/,
    evidence: [/### 不可恢复停机 vs 失败值/],
  },
  {
    id: "complex-value",
    kind: "compiler",
    desc: "complex[T] 内联二分量值类型：T 限浮点类型、字段/方法/四则/相等/缩放 Smith 除、布局与 legacy 定位拒绝",
    governs: /complex\[|complex::abs|缩放 Smith/,
    evidence: [/`complex\[T\]` 是内联二分量值类型/, /缩放 Smith/, /`conj\(\)`/],
  },
  {
    id: "fixed-value",
    kind: "compiler",
    desc: "fixed[F] 0..31 Q(63-F).F 64 位定点：最近偶数转换/乘除缩放、raw/fromRaw、布局与 legacy 定位拒绝",
    governs: /fixed\[|Q\(63-F\)\.F/,
    evidence: [/`fixed\[F\]` 是有符号 64 位原始值的定点标量/, /Q\(63-F\)\.F/, /最近偶数/, /128÷64/],
  },
  {
    id: "vector-value",
    kind: "compiler",
    desc: "vector[T, N] 连续 lane 向量值类型：T/N 限制、连续布局、下标越界 code 1、元素级运算与 ZCP3 vector 块指令路径",
    governs: /vector\[|32 位 lane/,
    evidence: [/`vector\[T, N\]` 是连续 lane 的内联向量值类型/, /32 位 lane/, /失败值 `code = 1`/],
  },
];

/* ---------- 比对 ---------- */

const skillSource = fs.readFileSync(SKILL_PATH, "utf8");

const sections = extractSections(skillSource);
if (sections.length === 0) {
  flag("矛盾", "SKILL.md 里没有解析出 ## 小节");
}
const notYet = sections.find((s) => s.title === "还没有");
const ruleSections = sections.filter((s) => s.title !== "还没有");
const ruleText = ruleSections.map((s) => s.text).join("\n");
const sentences = ruleSections.flatMap((s) => splitSentences(s.text).map((text) => ({ section: s.title, text })));
const candidates = sentences.filter((s) => MARKERS.test(s.text) && NORMATIVE.test(s.text));

/* 1) 事实逐条比对（缺漏 / 矛盾）。 */
for (const fact of FACTS) {
  const evidenceOk = fact.evidence.every((re) => re.test(ruleText));
  if (!evidenceOk) {
    flag("矛盾", `事实 ${fact.id}（${fact.desc}）在 SKILL 规则面找不到依据——措辞漂移，以 SKILL 为准核对事实表或插件`);
    continue;
  }
  if (fact.kind === "lint" && (!fact.lint?.length || !fact.lint.every(re => re.test(frontend)))) {
    flag("缺漏", `事实 ${fact.id}（${fact.desc}）SKILL 有依据，obrc 前端没有对应检查`);
  }
}

/* 2) 插件的本地结构诊断、补全与编译器消息定位。 */
checkPlugin(ruleText);

/* 3) SKILL 规则条目都要被事实认领（缺漏）。 */
for (const item of candidates) {
  const claimed = FACTS.some((fact) => fact.governs && fact.governs.test(item.text));
  if (!claimed) {
    flag("缺漏", `SKILL「${item.section}」有规则条目未被任何事实认领：「${item.text}」`);
  }
}

/* 4) 「还没有」节：lint 不得强制、不得提及还没有的表面（矛盾）。 */
if (!notYet) {
  flag("缺漏", "SKILL.md 没有「还没有」节");
} else {
  if (/@(?:Destruct|Overwrite|Fails|Friend)\b/.test(notYet.text)) {
    flag("矛盾", `「还没有」节出现 lint 管辖的标记面：「${notYet.text.trim()}」`);
  }
  for (const [name, doc] of Object.entries(keywordDocs)) {
    if (NOT_YET.test(doc)) {
      flag("矛盾", `悬浮说明提到「还没有」声明没有的能力：「${name}」`);
    }
  }
}

/* ---------- 汇总 ---------- */

const lintFacts = FACTS.filter((f) => f.kind === "lint").length;
console.log(
  `lint-SKILL 比对：Obr Language Tools 与 obrc 前端，SKILL 规则条目 ${candidates.length} 条，` +
    `事实 ${FACTS.length} 条（lint ${lintFacts} / compiler ${FACTS.length - lintFacts}）`
);
if (problems.length > 0) {
  for (const message of problems) console.error(message);
  console.error(`lint-SKILL 不一致：${problems.length} 处（缺漏/多余/矛盾见上），以 SKILL 为准修插件侧`);
  process.exit(1);
}
console.log("lint-SKILL 一致：无缺漏、无多余、无矛盾");
