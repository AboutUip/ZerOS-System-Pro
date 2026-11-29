// Ui.cpp 拆分脚本（一次性结构重构，纯移动 + ASCII 改名，不改任何收成语义）
//   node Compiler/ObrCompiler/tools/split-ui.mjs
//
// 把 src/codegen/Ui.cpp 的两个巨型方法按任务域拆成文件组（沿 Lower* 模式）：
//   Ui.cpp          调度域：emitUi / emitUiRoutines 两个入口，只做名称/标志分派
//   UiLayout.hpp    UI 例程的单元槽位常量（原 Ui.cpp 匿名命名空间常量，逐字搬移）
//   UiUtil.cpp      共享辅助（原两个方法内的局部 lambda 提升为私有方法）
//   UiLayout.cpp    布局域调用点（pad/span/align*/advance/textWidth/title/below/hit）
//   UiValue.cpp     数值/颜色域调用点（lerp/ease/rgb/meter）
//   UiDraw.cpp      绘制控件域调用点（shape/bar/glyph/text/clear/clip/unclip/shift/present）
//   UiState.cpp     状态/输入域调用点（save/translate/restore/frame/key/enter/query/shadow/noshadow）
//   UiRoutineDraw.cpp   绘制例程族（uichan/uiink/uibox/uimeter/uibar/uiglyph/uitext/uipass）
//   UiRoutineState.cpp  状态/输入例程族（uiclip/uiclear/uikey/uienter/uisave/uitranslate/uirestore/uiframe/uifault）
//
// 方法体按原文行逐字搬移（含注释与字符串字面量），只做局部 lambda → 私有方法的 ASCII 改名：
//   keep→uiKeep(expr, …) drop→uiDrop accel→uiAccel zeroDoubles/zeroFrom→uiZeroFrom
//   fault→uiFault loadAdvance→uiLoadAdvance plant→uiPlant(expr, …) plantImm→uiPlantImm
//   at→uiCellText channel→uiChannel accel()（例程内）→uiGpuAccel
//
// 防重跑护栏：UiRoutineState.cpp 已存在即认为「已拆过」，直接退出不再改任何文件。
// pristine 备份：首次运行时把拆分前的 Ui.cpp 备份到 tools/pristine/，已存在绝不覆盖。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");                 // Compiler/ObrCompiler
const srcDir = path.join(root, "src", "codegen");
const pristineDir = path.join(here, "pristine");
const CRLF = "\r\n";

const read = (name) => fs.readFileSync(path.join(srcDir, name), "utf8");
const write = (name, text) => {
  const lines = text.split(/\r\n|\r|\n/);
  fs.writeFileSync(path.join(srcDir, name), lines.join(CRLF), "utf8");
  console.log(`写 ${name}（${lines.length} 行）`);
};

// ---- 防重跑护栏 ----
if (fs.existsSync(path.join(srcDir, "UiRoutineState.cpp"))) {
  console.log("UiRoutineState.cpp 已存在：Ui.cpp 已拆过，不再动。");
  process.exit(0);
}

// ---- pristine 备份（只写一次，绝不覆盖） ----
{
  const dest = path.join(pristineDir, "src/codegen/Ui.cpp");
  if (!fs.existsSync(dest)) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(srcDir, "Ui.cpp"), dest);
    console.log("pristine 备份：tools/pristine/src/codegen/Ui.cpp（拆分前的原始输入）");
  }
}

const text = read("Ui.cpp");

// ---- 通用：剥离注释/字符串后大括号配对，取一段定义的起止 ----
function stripForMatch(s) {
  const out = s.split("");
  const blank = (i) => { if (out[i] !== "\n" && out[i] !== "\r") out[i] = " "; };
  let i = 0;
  while (i < s.length) {
    const c = s[i], n = i + 1 < s.length ? s[i + 1] : "";
    if (c === "/" && n === "/") { while (i < s.length && s[i] !== "\n") blank(i), i += 1; continue; }
    if (c === "/" && n === "*") {
      blank(i); blank(i + 1); i += 2;
      while (i < s.length && !(s[i] === "*" && i + 1 < s.length && s[i + 1] === "/")) blank(i), i += 1;
      if (i < s.length) blank(i), i += 1;
      if (i < s.length) blank(i), i += 1;
      continue;
    }
    if (c === '"' || c === "'") {
      const q = c; blank(i); i += 1;
      while (i < s.length && s[i] !== q) { if (s[i] === "\\") blank(i), i += 1; if (i < s.length) blank(i), i += 1; }
      if (i < s.length) blank(i), i += 1;
      continue;
    }
    i += 1;
  }
  return out.join("");
}

function matchBrace(stripped, open) {
  let depth = 0;
  for (let i = open; i < stripped.length; i += 1) {
    if (stripped[i] === "{") depth += 1;
    else if (stripped[i] === "}") { depth -= 1; if (depth === 0) return i; }
  }
  throw new Error("大括号不配对");
}

const stripped = stripForMatch(text);

// ---- 取出 emitUi / emitUiRoutines 的原文范围 ----
function methodRange(signature) {
  const at = text.indexOf(signature);
  if (at < 0) throw new Error("找不到 " + signature);
  const open = text.indexOf("{", at);
  const close = matchBrace(stripped, open);
  return { start: at, bodyStart: open + 1, end: close + 1 };
}
const uiRange = methodRange("void Generator::emitUi(const Expr& expr, const Function& target) {");
const routineRange = methodRange("void Generator::emitUiRoutines() {");

// ---- 常量块（UiLayout.hpp）----
{
  const ns = text.indexOf("namespace obr {");
  const anon = text.indexOf("namespace {", ns);
  const anonOpen = text.indexOf("{", anon);
  const anonClose = matchBrace(stripped, anonOpen);
  const constants = text.slice(anonOpen + 1, anonClose).split(/\r\n|\r|\n/).filter((l) => l.trim() !== "");
  write("UiLayout.hpp", [
    "#pragma once",
    "",
    "/* UiLayout.hpp —— UI 例程的单元槽位（索引进 uiAt(kUi + 索引 × 64) 的单元块）。",
    "   调用点收成与例程发射共用这一份索引，改一处即全同步。 */",
    "",
    "namespace obr {",
    "",
    ...constants,
    "",
    "}  // namespace obr",
    "",
  ].join("\n"));
}

// ---- 局部 lambda → 私有方法的改名（仅 ASCII，按序替换） ----
function renameCalls(body, kind) {
  let s = body;
  if (kind === "call") {
    s = s.replace(/\bplantImm\(/g, "uiPlantImm(");
    s = s.replace(/\bplant\(/g, "uiPlant(expr, ");
    s = s.replace(/\bkeep\(/g, "uiKeep(expr, ");
    s = s.replace(/\bdrop\(/g, "uiDrop(");
    s = s.replace(/\baccel\(/g, "uiAccel(");
    s = s.replace(/\bzeroDoubles\(/g, "uiZeroFrom(");
    s = s.replace(/\bfault\(\)/g, "uiFault()");
    s = s.replace(/\bloadAdvance\(/g, "uiLoadAdvance(");
  } else {
    s = s.replace(/\bat\(/g, "uiCellText(");
    s = s.replace(/\bchannel\(/g, "uiChannel(");
    s = s.replace(/\bzeroFrom\(/g, "uiZeroFrom(");
    s = s.replace(/\baccel\(\)/g, "uiGpuAccel()");
    s = s.replace(/\bfault\(\)/g, "uiFault()");
  }
  return s;
}

// ---- 按条件行把两个巨型方法切成方法块 ----
function sliceBlocks(src, markers) {
  const blocks = [];
  for (const marker of markers) {
    const at = src.indexOf(marker);
    if (at < 0) throw new Error("找不到分支起始：" + marker.trim());
    const open = src.indexOf("{", at + marker.length - 1);
    const local = stripForMatch(src);
    const close = matchBrace(local, open);
    const body = src.slice(open + 1, close);      // 去掉外层 { }
    const cond = marker.trim().replace(/^if \(/, "").replace(/\) \{$/, "");
    blocks.push({ cond, body, marker, end: close + 1 });
  }
  return blocks;
}

const uiMarkers = [
  `  if (name == "obr::ui::pad") {`,
  `  if (name == "obr::ui::span") {`,
  `  if (name == "obr::ui::alignStart") {`,
  `  if (name == "obr::ui::alignCenter" || name == "obr::ui::alignEnd") {`,
  `  if (name == "obr::ui::align") {`,
  `  if (name == "obr::ui::advance") {`,
  `  if (name == "obr::ui::textWidth" && expr.kids.size() == 3) {`,
  `  if (name == "obr::ui::textWidth") {`,
  `  if (name == "obr::ui::lerp") {`,
  `  if (name == "obr::ui::ease") {`,
  `  if (name == "obr::ui::meter") {`,
  `  if (name == "obr::ui::rgb") {`,
  `  if (name == "obr::ui::clear") {`,
  `  if (name == "obr::ui::rect" || name == "obr::ui::round" || name == "obr::ui::ellipse") {`,
  `  if (name == "obr::ui::bar") {`,
  `  if (name == "obr::ui::glyph") {`,
  `  if (name == "obr::ui::text") {`,
  `  if (name == "obr::ui::clip") {`,
  `  if (name == "obr::ui::unclip") {`,
  `  if (name == "obr::ui::shift") {`,
  `  if (name == "obr::ui::present") {`,
  `  if (name == "obr::ui::save") {`,
  `  if (name == "obr::ui::translate") {`,
  `  if (name == "obr::ui::restore") {`,
  `  if (name == "obr::ui::frame") {`,
  `  if (name == "obr::ui::key" || name == "obr::ui::enter") {`,
  `  if (name == "obr::ui::width" || name == "obr::ui::height") {`,
  `  if (name == "obr::ui::title" || name == "obr::ui::below") {`,
  `  if (name == "obr::ui::hit") {`,
  `  if (name == "obr::ui::shadow") {`,
  `  if (name == "obr::ui::noshadow") {`,
];

// 方法名 + 形参（name 形参只给按名再分派的族）
const uiPlan = [
  ["emitUiPad", "expr", "layout"],
  ["emitUiSpan", "expr", "layout"],
  ["emitUiAlignStart", "expr", "layout"],
  ["emitUiAlignEdge", "expr, name", "layout"],
  ["emitUiAlign", "expr", "layout"],
  ["emitUiAdvance", "expr", "layout"],
  ["emitUiTextWidthTracked", "expr", "layout"],
  ["emitUiTextWidth", "expr", "layout"],
  ["emitUiLerp", "expr", "value"],
  ["emitUiEase", "expr", "value"],
  ["emitUiMeter", "expr", "value"],
  ["emitUiRgb", "expr", "value"],
  ["emitUiClear", "expr", "draw"],
  ["emitUiShape", "expr, name", "draw"],
  ["emitUiBar", "expr", "draw"],
  ["emitUiGlyph", "expr", "draw"],
  ["emitUiText", "expr", "draw"],
  ["emitUiClip", "expr", "draw"],
  ["emitUiUnclip", "", "draw"],
  ["emitUiShift", "expr", "draw"],
  ["emitUiPresent", "", "draw"],
  ["emitUiSave", "", "state"],
  ["emitUiTranslate", "expr", "state"],
  ["emitUiRestore", "", "state"],
  ["emitUiFrame", "", "state"],
  ["emitUiKey", "name", "state"],
  ["emitUiQuery", "name", "state"],
  ["emitUiTitleBelow", "expr, name", "layout"],
  ["emitUiHit", "expr", "layout"],
  ["emitUiShadow", "expr", "state"],
  ["emitUiNoShadow", "", "state"],
];

const routineMarkers = [
  `  if (chan) {`,
  `  if (uiInk_) {`,
  `  if (uiBox_) {`,
  `  if (uiMeter_) {`,
  `  if (uiBar_) {`,
  `  if (uiGlyph_ && !uiShadow_) {`,
  `  if (uiText_ && !uiShadow_) {`,
  `  if (uiGlyph_ && uiShadow_) {`,
  `  if (uiText_ && uiShadow_) {`,
  `  if (uiClip_) {`,
  `  if (uiClear_) {`,
  `  if (uiKey_) {`,
  `  if (uiEnter_) {`,
  `  if (uiSave_) {`,
  `  if (uiTranslate_) {`,
  `  if (uiRestore_) {`,
  `  if (uiFrame_) {`,
  `  if (uiText_ || uiSave_ || uiRestore_ || uiBar_ || uiMeter_) {`,
];
const routinePlan = [
  ["emitUiRoutineChan", "draw"],
  ["emitUiRoutineInk", "draw"],
  ["emitUiRoutineBox", "draw"],
  ["emitUiRoutineMeter", "draw"],
  ["emitUiRoutineBar", "draw"],
  ["emitUiRoutineGlyphPlain", "draw"],
  ["emitUiRoutineTextPlain", "draw"],
  ["emitUiRoutineGlyphShadow", "draw"],
  ["emitUiRoutineTextShadow", "draw"],
  ["emitUiRoutineClip", "state"],
  ["emitUiRoutineClear", "state"],
  ["emitUiRoutineKey", "state"],
  ["emitUiRoutineEnter", "state"],
  ["emitUiRoutineSave", "state"],
  ["emitUiRoutineTranslate", "state"],
  ["emitUiRoutineRestore", "state"],
  ["emitUiRoutineFrame", "state"],
  ["emitUiRoutineFault", "state"],
];

const uiBody = text.slice(uiRange.bodyStart, uiRange.end - 1);
const routineBody = text.slice(routineRange.bodyStart, routineRange.end - 1);

const uiBlocks = sliceBlocks(uiBody, uiMarkers);
const routineBlocks = sliceBlocks(routineBody, routineMarkers);

// ---- 文件头模板 ----
const headerOf = (title, includes) => [
  `/* ${title} */`,
  "",
  ...includes,
  "",
  "namespace obr {",
].join("\n");
const tail = ["}  // namespace obr", ""].join("\n");

// ---- 各任务域文件 ----
const families = {
  layout: { file: "UiLayout.cpp", title: "UiLayout.cpp —— UI 布局域调用点收成：pad/span/alignStart/alignCenter/alignEnd/align/advance/textWidth/title/below/hit，\n   整数布局与字宽计算收成寄存器运算。", methods: [] },
  value: { file: "UiValue.cpp", title: "UiValue.cpp —— UI 数值/颜色域调用点收成：lerp/ease/rgb/meter，数值插值与颜色通道计算。", methods: [] },
  draw: { file: "UiDraw.cpp", title: "UiDraw.cpp —— UI 绘制控件域调用点收成：shape/bar/glyph/text/clear/clip/unclip/shift/present，\n   调用点把实参种进 UI 参数单元并呼叫对应运行时例程。", methods: [] },
  state: { file: "UiState.cpp", title: "UiState.cpp —— UI 状态/输入域调用点收成：save/translate/restore/frame/key/enter/query/shadow/noshadow。", methods: [] },
};
const routineFamilies = {
  draw: { file: "UiRoutineDraw.cpp", title: "UiRoutineDraw.cpp —— UI 绘制例程族发射：uichan/uiink/uibox/uimeter/uibar/uiglyph/uitext/uipass，\n   例程体逐行原样印出，供调用点 call。", methods: [] },
  state: { file: "UiRoutineState.cpp", title: "UiRoutineState.cpp —— UI 状态/输入例程族发射：uiclip/uiclear/uikey/uienter/uisave/uitranslate/uirestore/uiframe/uifault。", methods: [] },
};

for (let i = 0; i < uiBlocks.length; i += 1) {
  const [method, args, family] = uiPlan[i];
  const block = uiBlocks[i];
  const params = args === "expr" ? "const Expr& expr"
    : args === "expr, name" ? "const Expr& expr, const std::string& name"
    : args === "name" ? "const std::string& name" : "";
  const body = renameCalls(block.body, "call");
  families[family].methods.push(`void Generator::${method}(${params}) {${body}}`);
}
for (let i = 0; i < routineBlocks.length; i += 1) {
  const [method, family] = routinePlan[i];
  const block = routineBlocks[i];
  const body = renameCalls(block.body, "routine");
  routineFamilies[family].methods.push(`void Generator::${method}() {${body}}`);
}

for (const fam of [...Object.values(families), ...Object.values(routineFamilies)]) {
  const includes = ["#include \"Generator.hpp\"", "#include \"UiLayout.hpp\""];
  write(fam.file, headerOf(fam.title, includes) + "\n\n" + fam.methods.join("\n\n") + "\n\n" + tail);
}

// ---- 调度器：新的 Ui.cpp ----
const dispatcher = [];
dispatcher.push("void Generator::emitUi(const Expr& expr, const Function& target) {");
dispatcher.push("  const std::string& name = target.name;");
for (let i = 0; i < uiBlocks.length; i += 1) {
  const [method, args] = uiPlan[i];
  dispatcher.push(`  if (${uiBlocks[i].cond}) {`);
  dispatcher.push(`    ${method}(${args});`);
  dispatcher.push("    return;");
  dispatcher.push("  }");
}
{
  // 尾部 fail 行逐字搬移（含中文）
  const tailLine = uiBody.slice(uiBody.lastIndexOf("fail("));
  dispatcher.push("  " + tailLine.slice(0, tailLine.indexOf(";") + 1));
}
dispatcher.push("}");
dispatcher.push("");
dispatcher.push("void Generator::emitUiRoutines() {");
dispatcher.push("  const bool chan = uiInk_ || uiClear_;");
dispatcher.push("  const bool any = chan || uiBox_ || uiGlyph_ || uiText_ || uiClip_ || uiClear_ || uiKey_ || uiSave_ || uiTranslate_ || uiRestore_ || uiFrame_ || uiBar_ || uiMeter_;");
dispatcher.push("  if (!any) return;");
for (let i = 0; i < routineBlocks.length; i += 1) {
  const [method] = routinePlan[i];
  dispatcher.push(`  if (${routineBlocks[i].cond}) ${method}();`);
}
dispatcher.push("}");

write("Ui.cpp", [
  "/* Ui.cpp —— UI 任务域的调度面：emitUi 按函数名把调用点分派到各域的收成方法，",
  "   emitUiRoutines 按需求标志把运行时例程分派到例程族的发射方法。",
  "   两个入口只做分派，不收成指令（收成在 UiUtil/UiLayout/UiValue/UiDraw/UiState/UiRoutine* 里）。 */",
  "",
  "#include \"Generator.hpp\"",
  "#include \"UiLayout.hpp\"",
  "",
  "namespace obr {",
  "",
  ...dispatcher,
  "",
  tail,
].join("\n"));

console.log("Ui.cpp 拆分完成：emitUi / emitUiRoutines 两个巨型方法已按任务域拆入文件组。");
