/**
 * Obr 注解的唯一插件侧清单，和 Compiler/ObrCompiler/src/parse/ParserDecl.cpp 同步。
 * 这里只描述编辑表面；真正的语义检查仍由 obrc 负责。
 */

const ANNOTATIONS = [
  {
    name: "Callfun",
    requiresArgs: true,
    snippet: "@Callfun(${1:*})",
    detail: "限制调用来源",
    documentation: "`@Callfun(文件.obr)` 只允许列出的源文件调用；`@Callfun(*)` 与不写一样；`@Callfun(!*)` 禁止用户代码调用。"
  },
  {
    name: "Overwrite",
    requiresArgs: false,
    snippet: "@Overwrite",
    detail: "覆盖基类同签名方法",
    documentation: "写在派生类方法前；基类链上必须有同签名方法。需要 `#VERSION 2`，不能写在构造或析构上。"
  },
  {
    name: "Destruct",
    requiresArgs: false,
    snippet: "@Destruct",
    detail: "析构方法",
    documentation: "零参数、返回 `void`、每类至多一个；不能同时 `@Overwrite`，不能写在构造上。需要 `#VERSION 2`。"
  },
  {
    name: "Fails",
    requiresArgs: false,
    snippet: "@Fails",
    detail: "可失败函数",
    documentation: "标注可失败函数，或写成 `@Fails fn(...)` 表示可失败函数指针类型。失败用 `try` / `?` / `@Fails` 返回通道接。"
  },
  {
    name: "Friend",
    requiresArgs: true,
    snippet: "@Friend(${1:Class})",
    detail: "授权访问私有成员",
    documentation: "`@Friend(类名[, 类名...])` 写在类声明前授权整类，或写在成员前授权该成员；列出的必须是类。"
  },
  {
    name: "Packed",
    requiresArgs: false,
    snippet: "@Packed",
    detail: "紧凑结构体布局",
    documentation: "只能写在 `struct` 声明前：字段按值自然宽度连续摆放、无填充；字段偏移按位且必须 8 位对齐。"
  }
];

const ANNOTATION_NAMES = new Set(ANNOTATIONS.map((item) => item.name));
const REQUIRES_ARGS = new Set(ANNOTATIONS.filter((item) => item.requiresArgs).map((item) => item.name));
const FORBIDS_ARGS = new Set(ANNOTATIONS.filter((item) => !item.requiresArgs).map((item) => item.name));
const ANNOTATION_PREFIX = "(?:@[A-Za-z_]\\w*(?:\\([^)]*\\))?\\s+)*";
/** 注解、可见性、export/static/async 可以任意交错，和 ParserDecl 的声明前导一致。 */
const DECL_PREFIX = "(?:(?:@[A-Za-z_]\\w*(?:\\([^)]*\\))?|export|public|private|static|async)\\s+)*";

module.exports = {
  ANNOTATIONS,
  ANNOTATION_NAMES,
  REQUIRES_ARGS,
  FORBIDS_ARGS,
  ANNOTATION_PREFIX,
  DECL_PREFIX
};
