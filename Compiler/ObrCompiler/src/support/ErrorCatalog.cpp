#include "Support.hpp"

#include <sstream>
#include <utility>

namespace obr::support {
namespace {

ErrorDoc makeDoc(std::string code, std::string category, std::string title,
                 std::string description, std::string cause, std::string example,
                 std::string fix, std::string doc = {}) {
  if (doc.empty()) doc = diagnosticDocLink(code);
  return ErrorDoc{std::move(code), std::move(category), std::move(title),
                  std::move(description), std::move(cause), std::move(example),
                  std::move(fix), std::move(doc)};
}

LintRuleInfo makeRule(std::string code, std::string name, std::string summary,
                      std::string description, std::string example, std::string fix) {
  std::string doc = diagnosticDocLink(code);
  return LintRuleInfo{std::move(code), std::move(name), "warning", std::move(summary),
                      std::move(description), std::move(example), std::move(fix),
                      std::move(doc)};
}

const std::vector<LintRuleInfo>& buildLintRules() {
  static const std::vector<LintRuleInfo> rules = {
      makeRule("LINT001", "unused-local-variable",
               "局部变量声明后从未被引用",
               "函数、方法或 lambda 内声明的局部变量（含 for-in 循环变量、catch 变量、元组解构变量）从未在函数体中出现。静态名字计数是保守的：同名变量的任何引用都视为使用，因此只报高置信度的完全未使用声明。",
               "deRfun main(): int {\n  long unused = 1L;\n  return 0;\n}\n",
               "删除该变量，或把它的值用于预期的计算/副作用；如果只是占位，可改名或删除声明。"),
      makeRule("LINT002", "unreachable-code",
               "终止语句之后存在不可达语句",
               "同一语句列表中，在 return/break/continue/goto/throw/panic 等确定不会顺序落入下一条的语句之后，直到下一个标号或 case/default 之前出现了可执行语句。该规则不会跨过标号或 switch 分支推断，因此不会把可被 goto/switch 到达的代码误报为不可达。",
               "deRfun main(): int {\n  return 0;\n  long dead = 1L;\n}\n",
               "删除不可达语句，或调整控制流（把代码移到 return 之前，或补上目标标号/分支）。"),
      makeRule("LINT003", "unused-local-constant",
               "局部 const 常量从未被引用",
               "函数内局部 const 常量声明后在函数体中没有任何引用。规则在 Sema 折叠常量之前分析 AST，因此常量被内联替换不会造成误报。",
               "deRfun main(): int {\n  const long Limit = 4L;\n  return 0;\n}\n",
               "删除未使用的局部常量，或在表达式中引用它。"),
      makeRule("LINT004", "self-assignment",
               "变量自赋值 x = x",
               "赋值语句左右两侧是同一个简单变量名，且运算符是普通赋值 =。对普通局部变量/字段变量这只是无操作，通常意味着笔误或遗漏了真正的右值；复合赋值与带副作用的成员/下标表达式不在本规则范围内。",
               "deRfun main(): int {\n  long value = 1L;\n  value = value;\n  return 0;\n}\n",
               "修正右侧表达式为真正要赋的值，或删除这条无操作赋值。"),
  };
  return rules;
}

const std::vector<ErrorDoc>& buildErrorDocs() {
  static const std::vector<ErrorDoc> docs = {
      makeDoc("CLI001", "cli", "未知选项",
              "命令行出现编译器不认识的选项。选项解析支持 --name value、--name=value 与 -- 终止符。",
              "拼写错误、使用了另一个工具（例如 obrld）的选项，或在需要字面量文件名时没有用 -- 终止选项解析。",
              "obrc app.obr --bogus -o app.zbin\n# 正确:\nobrc app.obr -o app.zbin",
              "检查 --print-options 列出的选项；文件名以 - 开头时在文件名前加 --。"),
      makeDoc("CLI002", "cli", "选项缺少取值",
              "需要取值的选项位于命令行末尾，或 --name= 的取值为空。",
              "--output、--include、--heap-bytes、--explain 等取值选项后面没有提供值。",
              "obrc app.obr --output\n# 正确:\nobrc app.obr --output app.zbin",
              "在选项后提供取值，或使用 --option=value 形式。"),
      makeDoc("CLI003", "cli", "选项取值非法",
              "选项的取值不在允许集合内，或数值/版本格式不符合要求。",
              "例如 --backend=foo、--color=sometimes、-version 3、-slot 16、--heap-bytes abc 等。",
              "obrc app.obr --backend=zcp3 -o app.zbin\nobrc app.obr --color=never -o app.zbin",
              "查看 --print-options 的 choices/default 字段或 --help；旧单横线选项保持原有校验消息与退出码。"),
      makeDoc("CLI004", "cli", "选项组合冲突",
              "两个或多个选项不能同时使用，或某选项只适用于特定模式/后端。",
              "例如 --legacy 与 -zbin/--backend=zcp3 同用、--mode=lint 与 -o 同用、--driver 与 -c/--shared 同用、-const-base 用于 ZBIN 后端等。",
              "obrc --legacy --zbin app.obr -o app\n# 错误: 旧后端与 ZBIN 不能同用\nobrc --legacy app.obr -o app",
              "按诊断中的提示移除冲突选项，或把后端口径统一为 --legacy 或默认 ZCP3/ZBIN。"),
      makeDoc("CLI005", "cli", "缺少输入或必需输出",
              "没有提供 .obr 源文件，或在编译模式下没有提供 -o/--output。",
              "编译命令忘记了源文件或输出路径；lint 模式不需要输出路径。",
              "obrc app.obr -o app.zbin\nobrc --lint app.obr",
              "补充输入 .obr 文件；除 --lint 外还需用 -o 指定输出文件，或使用 -c 对象模式（可省略 -o 使用默认 .zlo 名）。"),
      makeDoc("CLI006", "cli", "未知诊断码",
              "--explain 查询的诊断码不在错误/规则目录中。",
              "拼写错误，或查询了不存在的自定义规则码。",
              "obrc --explain SEMA001\nobrc --explain LINT001",
              "用 --print-options/--capabilities 查看可用能力，或查阅 docs/Diagnostics.md 的码表。"),
      makeDoc("FRONT001", "frontend", "词法或语法错误",
              "源文件在词法扫描或语法分析阶段无法解析。",
              "缺少分号、括号不匹配、非法字符、未结束的字符串/注释、未知指令或不符合 Obr 语法的声明。",
              "deRfun main(): int {\n  return\n}\n# 错误: return 缺少 ;",
              "根据诊断给出的文件与行号检查附近的 token 与语法；可对照 Documents/Skills/ObrLanguage/SKILL.md 与 Compiler/ObrCompiler/README.md。"),
      makeDoc("FRONT002", "frontend", "语言版本不匹配",
              "源文件 #VERSION 与 -version/--language-version 约束不兼容，或同一编译单元混用了语言版本。",
              "源文件声明 #VERSION 2，但命令行指定 -version 1；或同一单元混入 #VERSION 1 与 #VERSION 2 的源/头文件。",
              "obrc app.obr -version 2 -o app.zbin\n# 源文件: #VERSION 2",
              "提高 -version（当前支持 1 或 2），或统一所有参与本次编译的源/头文件的 #VERSION。"),
      makeDoc("MOD001", "module", "找不到模块头文件",
              "import 的模块在当前搜索路径中找不到对应的 .mr 头文件。",
              "模块名拼写错误、缺少 -I/--include 目录、或头文件未放到输入目录/编译器 lib 目录。",
              "obrc app.obr -I ./include -o app.zbin",
              "确认模块名与 .mr 文件名/点映射目录一致，并添加包含它的 -I 目录。"),
      makeDoc("MOD002", "module", "模块/头文件冲突或重复",
              "同一个模块名解析到多个头文件，或声明重复、星号导入/模块头映射冲突。",
              "多个 -I 目录或平铺/点映射路径同时提供同名模块头；头文件与实现的模块名冲突；重复函数/类型声明。",
              "obrc app.obr -I v1 -I v2 -o app.zbin\n# 若两个目录都有同一个模块，请只保留需要的版本或加版本约束",
              "删除重复候选、为 import 添加版本约束 @ \"...\"，或检查同名 .mr/.obr 的实现映射。"),
      makeDoc("MOD003", "module", "模块清单 .manifest 不合法",
              "同名 .manifest 文件语法错误、字段非法或引用的实现文件缺失。",
              "manifest 中出现未知字段、重复的 module/version/abi/zdll/impl、相对路径越界或指向不存在的 .obr。",
              "module pkg.mod\nversion 1.0.0\nabi 1\nimpl impl.obr",
              "对照 ModuleManifest 文档修正清单字段；清单只读，编译器不会自动改写它。"),
      makeDoc("MOD004", "module", "模块依赖或动态库元数据错误",
              "模块依赖版本/ABI 不兼容、依赖成环，或 .zdll 侧车 .obrmeta 校验失败。",
              "depends/requires 约束无法满足、依赖 ABI 与当前支持范围不符、.zdll 的 module/version/abi 与清单不一致。",
              "depends other.mod >=2.0.0 abi 1",
              "检查依赖模块及 .zdll.obrmeta 的 module/version/abi 字段，或重新生成匹配的动态库侧车。"),
      makeDoc("MOD005", "module", "模块版本或版本约束非法",
              "import 版本约束语法非法、清单 version 非法，或版本冲突无法选出候选。",
              "版本号格式不是 major.minor.patch、约束表达式不合法、或所有候选版本都不满足约束。",
              "import pkg.mod @ \">=1.0.0,<2.0.0\";",
              "使用合法的语义化版本号与约束表达式，并确认 -I 目录中存在满足条件的候选。"),
      makeDoc("SEMA001", "sema", "类型不匹配",
              "语义分析发现表达式、赋值、返回或初始化类型不兼容。",
              "隐式转换规则不允许的赋值/返回/运算，或 pointer/const/volatile/接口/聚合类型不匹配。",
              "long x = \"text\";\n// 错误: 初值类型不匹配",
              "显式转换到目标类型，或修正声明的类型；查看诊断中的要求类型与实际类型。"),
      makeDoc("SEMA002", "sema", "名称未解析",
              "引用了未声明、不可见或拼写错误的变量/常量/函数/类型。",
              "标识符拼写错误、namespace/using 未引入、模块未 import、private 名字跨模块访问或作用域外引用。",
              "deRfun main(): int { return missing; }",
              "检查拼写与作用域；使用 using/namespace 或限定名，并确认声明所在模块已 import。"),
      makeDoc("SEMA003", "sema", "声明重复",
              "同一作用域或编译单元中重复定义了名称/签名。",
              "同名变量重复声明、函数重复定义（参数类型与个数签名相同）、类型/常量重复。",
              "deRfun f(): int { return 1; }\ndeRfun f(): int { return 2; }",
              "删除重复声明，或通过不同参数签名/重载区分；检查是否重复合并了同一源文件或头文件。"),
      makeDoc("SEMA004", "sema", "控制流错误",
              "return/break/continue/goto/fallthrough/标号 等控制流不符合规则。",
              "非 void 函数缺少返回值、void 函数返回值、循环/switch 外的 break/continue、fallthrough 位置错误、goto 目标不存在、return 后仍有语句等。",
              "deRfun f(): int { if (1) return 1; }\n// 错误: 函数必须返回值",
              "补齐所有分支的返回；检查循环/switch 嵌套关系与标号声明。"),
      makeDoc("SEMA005", "sema", "常量求值错误",
              "编译期常量表达式无法求值或结果越界。",
              "除零、narrowing 越界、非法移位/位运算、非常量表达式用于 const、float 运算域不支持等。",
              "const long X = 1L / 0L;\n// 错误: 除数为 0",
              "把常量表达式改成可静态求值的合法值，或改用运行时变量计算。"),
      makeDoc("SEMA006", "sema", "main 入口错误",
              "main 的定义不符合可执行程序入口约定。",
              "缺少 main、多个 main、main 参数不是零参或单个 array[string]，或返回类型不受支持。",
              "deRfun main(): int { return 0; }",
              "保留唯一 main，参数为空或单个 array[string]，返回类型使用受支持的类型（通常 int）。"),
      makeDoc("SEMA007", "sema", "所有权、析构或 defer 错误",
              "对象生命周期、析构函数或 defer 记录的使用违反规则。",
              "析构函数带参数/返回值/重复、union 含析构成员、goto 跳过析构/defer 记录、析构或 defer 中不允许的跳转等。",
              "@Destruct deRfun cleanup(): void { }\n// 应零参且返回 void，每类至多一个",
              "按 @Destruct 约定声明零参 void 析构；避免用 goto 跨越带析构/defer 的作用域。"),
      makeDoc("SEMA008", "sema", "调用、实参或重载错误",
              "函数/方法调用无法匹配声明、实参数量/类型/模式不对，或重载歧义。",
              "实参类型不兼容、out/ref 实参不是可赋值左值、重载候选有多个、接口/类方法签名不匹配。",
              "deRfun f(long x): void {}\ndeRfun main(): int { f(1, 2); return 0; }",
              "对照目标函数签名调整实参数量与类型；out/ref 必须传可写左值且修饰一致。"),
      makeDoc("SEMA009", "sema", "泛型或模板错误",
              "泛型类型/函数实例化失败或类型参数约束不满足。",
              "类型实参数量不对、约束边界不满足、模板实例递归或无法完成单态化。",
              "deRfun id[T](T x): T { return x; }\n// 需按实例化调用 id[long](1L)",
              "检查泛型参数个数、约束与调用处的 [类型实参] 写法。"),
      makeDoc("SEMA010", "sema", "namespace/using 作用域错误",
              "namespace 或 using 声明的语法与可见性规则不满足。",
              "using 不在文件/namespace 顶层、重复/非法限定、using 指向不存在的成员、在错误位置声明 namespace。",
              "namespace app {\n  const long X = 1L;\n}\nusing app::X;",
              "把 using/namespace 放在文件或 namespace 顶层；确认被引入的名字存在且在可见作用域内。"),
      makeDoc("SEMA011", "sema", "访问私有成员或类型",
              "跨模块/跨类访问了 private 声明。",
              "调用其他模块的 private 函数/常量/类型，或访问未授权类的私有字段/方法；缺少 @Friend 授权。",
              "private deRfun helper(): void {}\n// 其他模块不能调用 helper",
              "将需要导出的声明改为 public，或把访问限制在所属模块/类内，必要时使用 @Friend。"),
      makeDoc("SEMA012", "sema", "接口、继承或重写错误",
              "class/interface 的实现、继承、@Overwrite 或虚派发声明不合法。",
              "未实现接口方法、@Overwrite 签名不匹配/基类不存在、继承成环、覆盖非虚方法、方法表冲突。",
              "class A implements I { }\n// 缺少 I 声明的方法",
              "补齐接口要求的方法并保证签名一致；@Overwrite 只用于确实覆盖基类同签名方法。"),
      makeDoc("SEMA013", "sema", "atomic/volatile 约束错误",
              "原子操作、内存序或 volatile 指针转换不符合语言约束。",
              "非 atomic 类型调用 atomic 内建、内存序实参不是常量、volatile 与普通指针隐式互转、原子地址未对齐。",
              "obr::atomic::load(ptr);\n// ptr 必须是 atomic 指针且地址满足对齐要求",
              "使用 volatile/atomic 的显式转换规则，传入合法内存序常量并保证地址对齐。"),
      makeDoc("SEMA014", "sema", "集合、数组或 span 错误",
              "array/list/set/map/span 的类型、索引或容量约束不满足。",
              "元素/键类型不匹配、不支持的元素类型、下标越界/非整数、span 生命周期或只读约束、for-in 集合类型错误。",
              "array[long] a = new array[long](4);\nlong x = a[4];\n// 常量越界会被拒绝",
              "检查集合元素/键类型与构造参数；使用合法下标并遵守 span 的借用范围。"),
      makeDoc("SEMA015", "sema", "闭包、函数指针或失败传播错误",
              "lambda/closure/fn 类型或 try/catch/fail/? 失败传播链不合法。",
              "捕获了不支持的变量、闭包签名不匹配、绑定方法错误、可失败性收窄、throw 值不是 fail、缺少 try/catch 或失败传播环境。",
              "fn(long): long fp = lambda(x: long): long { return x; };",
              "按目标 fn/closure 签名声明并保持 @Fails 失败性一致；throw 只传播 fail 类型值。"),
      makeDoc("SEMA016", "sema", "值类型（tuple/Option/Result/complex/fixed/vector/float32）错误",
              "扩展值类型的使用方式或操作不符合类型规则。",
              "元组解构数量不匹配、Option/Result 构造/字段/方法错误、complex 元素类型不一致、fixed 小数位越界、vector 长度不匹配、float32/long double 运算不支持等。",
              "complex[double] z = complex[double](1.0D, 2.0D);\n// 元素类型须一致且按支持的方法操作",
              "对照 README 中对应值类型章节修正构造、元素类型与支持的操作；需要旧后端时确认 --legacy 不支持这些特性。"),
      makeDoc("SEMA017", "sema", "语言特性与当前后端/版本不兼容",
              "使用了只有 ZCP3/ZBIN 后端或 #VERSION 2 才支持的语言特性。",
              "在 --legacy 下使用 closure、float32/long double、complex/fixed/vector、inline array、span 值语义、T** 等；或 #VERSION 1 中使用 v2 特性。",
              "obrc app.obr --legacy -o app\n# 若 app.obr 使用 float32，请去掉 --legacy 或改用兼容类型",
              "使用默认 ZCP3/ZBIN 后端并声明 #VERSION 2，或改写程序避免该特性。"),
      makeDoc("SEMA099", "sema", "其他语义错误",
              "语义分析拒绝了程序，但错误不属于更细的分类。",
              "保留名冲突、声明组合非法、布局/大小限制、语言规则的其他静态检查失败。",
              "deRfun main(): int { return 0; }",
              "阅读诊断消息中的具体约束并修正对应声明或表达式；如怀疑编译器缺陷请记录最小复现。"),
      makeDoc("IO001", "io", "输入文件读取失败",
              "编译器无法打开或读取指定的源文件/头文件/输入对象。",
              "路径不存在、权限不足、目录被当作文件、路径含非法字符或磁盘读取失败。",
              "obrc missing.obr -o app.zbin\n# 错误: 打不开 missing.obr",
              "确认文件存在、路径拼写与编码正确，并在需要时用 -I 指定头文件目录。"),
      makeDoc("IO002", "io", "输出文件写入失败",
              "编译器无法写出目标文件、调试侧车、元数据侧车或日志文件。",
              "输出目录不存在、无写权限、目标路径是目录、磁盘空间不足或文件被占用。",
              "obrc app.obr -o build/app.zbin\n# 请先确保 build 目录存在",
              "创建输出目录并确认可写；关闭占用目标文件的进程后重试。"),
      makeDoc("IO003", "io", "输入文件类型不受支持",
              "编译器只接受 .obr 源文件（或模式要求的其他输入类型）。",
              "把 .mr 头文件、对象文件或其他扩展名直接作为 obrc 输入；或路径不是普通文件。",
              "obrc app.obr -o app.zbin\n# 不是: obrc app.mr -o app.zbin",
              "只把 .obr 实现文件作为输入；头文件通过 import 与 -I 目录解析。"),
      makeDoc("BACKEND001", "backend", "ZCP3/ZBIN 后端错误",
              "ZCP3/ZBIN 后端在降级、编码或校验阶段拒绝了程序或内部约束失败。",
              "使用了 ZCP3 不支持的 Obr 构造（例如非法 __zap__ 指令、不受支持的 main 签名/返回类型、共享库没有导出）、堆大小不满足 4096 倍数/范围，或 ZBIN 生成校验失败。",
              "deRfun main(): int { __zap__ { place r1, 20 } return 0; }",
              "按诊断定位修改不受支持的构造；使用 --heap-bytes 时保证 4096 倍数且在 1048576..536870912。"),
      makeDoc("BACKEND002", "backend", "旧后端代码生成或对象写入错误",
              "旧 ZPB1/ZNB1/ZLO1 后端在代码生成或对象/二进制写入阶段失败。",
              "旧后端自身的布局、对象元数据或输出写入约束失败。",
              "obrc app.obr --legacy -slot 0 -o app",
              "检查旧后端专用选项（-slot/-pie/-flat/-const-base/-static-base）与源程序是否符合旧后端限制。"),
      makeDoc("LINT000", "lint", "Lint 内部错误",
              "Lint 分析器内部异常或规则实现错误。",
              "规则遍历遇到未预期的 AST 形态或内部状态。",
              "obrc --lint app.obr",
              "记录触发输入并反馈给编译器维护者；可先使用普通编译确认前端是否已通过。"),
      makeDoc("GEN001", "internal", "编译器内部错误",
              "编译器遇到未归类的内部异常或自检失败。",
              "原生编码/UTF-8 字面量自检失败，或抛出非预期异常。",
              "obrc app.obr -o app.zbin",
              "在干净构建上重试；若仍失败，保留完整诊断与最小输入反馈。"),
  };
  return docs;
}

}  // namespace

const std::vector<LintRuleInfo>& lintRuleCatalog() { return buildLintRules(); }

const LintRuleInfo* findLintRule(std::string_view code) {
  for (const LintRuleInfo& rule : lintRuleCatalog()) {
    if (rule.code == code) return &rule;
  }
  return nullptr;
}

const std::vector<ErrorDoc>& errorCatalog() {
  static const std::vector<ErrorDoc> all = [] {
    std::vector<ErrorDoc> docs = buildErrorDocs();
    for (const LintRuleInfo& rule : buildLintRules()) {
      ErrorDoc doc;
      doc.code = rule.code;
      doc.category = "lint";
      doc.title = rule.name;
      doc.description = rule.description;
      doc.cause = rule.summary;
      doc.example = rule.example;
      doc.fix = rule.fix;
      doc.doc = rule.doc;
      docs.push_back(std::move(doc));
    }
    return docs;
  }();
  return all;
}

const ErrorDoc* findErrorDoc(std::string_view code) {
  for (const ErrorDoc& doc : errorCatalog()) {
    if (doc.code == code) return &doc;
  }
  return nullptr;
}

std::string diagnosticDocLink(std::string_view code) {
  const std::string path = code.rfind("LINT", 0) == 0
                               ? "Compiler/ObrCompiler/docs/Lint.md#"
                               : "Compiler/ObrCompiler/docs/Diagnostics.md#";
  return path + std::string(code);
}

std::string formatErrorDocHuman(const ErrorDoc& doc) {
  std::ostringstream out;
  out << doc.code << " [" << doc.category << "] " << doc.title << "\n";
  out << "说明: " << doc.description << "\n";
  if (!doc.cause.empty()) out << "常见原因: " << doc.cause << "\n";
  if (!doc.fix.empty()) out << "修复建议: " << doc.fix << "\n";
  if (!doc.example.empty()) out << "示例:\n" << doc.example << "\n";
  out << "文档: " << doc.doc << "\n";
  return out.str();
}

std::string formatErrorDocJson(const ErrorDoc& doc) {
  std::string out = "{\"schema\":\"obr-explain\",\"version\":1";
  out += ",\"code\":" + jsonEscape(doc.code);
  out += ",\"category\":" + jsonEscape(doc.category);
  out += ",\"title\":" + jsonEscape(doc.title);
  out += ",\"description\":" + jsonEscape(doc.description);
  out += ",\"cause\":" + jsonEscape(doc.cause);
  out += ",\"example\":" + jsonEscape(doc.example);
  out += ",\"fix\":" + jsonEscape(doc.fix);
  out += ",\"doc\":" + jsonEscape(doc.doc);
  out += "}";
  return out;
}

std::string formatLintRuleLine(const LintRuleInfo& rule) {
  return rule.code + "\t" + rule.name + "\t" + rule.severity + "\t" + rule.summary + "\n";
}

std::string formatLintRuleJson(const LintRuleInfo& rule) {
  std::string out = "{\"schema\":\"obr-lint-rule\",\"version\":1";
  out += ",\"code\":" + jsonEscape(rule.code);
  out += ",\"name\":" + jsonEscape(rule.name);
  out += ",\"severity\":" + jsonEscape(rule.severity);
  out += ",\"defaultEnabled\":true";
  out += ",\"summary\":" + jsonEscape(rule.summary);
  out += ",\"description\":" + jsonEscape(rule.description);
  out += ",\"example\":" + jsonEscape(rule.example);
  out += ",\"fix\":" + jsonEscape(rule.fix);
  out += ",\"doc\":" + jsonEscape(rule.doc);
  out += "}";
  return out;
}

std::string formatLintRulesJson() {
  std::string out = "{\"schema\":\"obr-lint-rules\",\"version\":1,\"rules\":[";
  bool first = true;
  for (const LintRuleInfo& rule : lintRuleCatalog()) {
    if (!first) out += ",";
    first = false;
    out += formatLintRuleJson(rule);
  }
  out += "]}";
  return out;
}

}  // namespace obr::support
