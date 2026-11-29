// >200 行方法拆分脚本（一次性结构重构：按任务域把巨型方法的分支块切成私有辅助函数/静态函数）
//   node Compiler/ObrCompiler/tools/split-methods.mjs
//
// 覆盖（拆分前后对照见本地规划 Obr Language Upgrade 3 §8，不交付）：
//   src/codegen/Collect.cpp      Generator::emitCollectRoutines → 每个运行时例程一个发射方法
//   src/codegen/LowerExpr.cpp    Generator::gen                 → genNew/genCast/genUnary/genUpdate/genAssign/genCall（Call 再拆出 genCallDeref/genCallFailOf/genCallStruct）
//   src/codegen/LowerStmt.cpp    Generator::emitStmt            → emitStmtDecl/Switch/ForIn/While/For/Return/Try
//   src/sema/CheckerExpr.cpp     Checker::checkExprInner        → checkExprName/New/Member/Call（Call 再拆出 FailOf/CollectionCall/InterfaceCall）/Cast/Unary/Assign + 尾部 checkExprBinary
//   src/sema/CheckerStmt.cpp     Checker::checkStmt             → checkStmtForIn/Decl/Switch
//   src/parse/ParserStmt.cpp     Parser::parseStmt              → parseStmtTry/Switch/For/Const/Var/Decl（finish 收成 finishStmt）
//   src/Lexer.cpp                lex                            → lexLineDirective/lexStringLit/lexCharLit/lexDecimal/lexZap + pushToken
//   src/sema/CheckerGeneric.cpp  Checker::instantiateAll        → collectInstanceTexts（待实例化文本收集）
//
// 方法体按原文行逐字搬移（含注释与字符串字面量），只做配置里列出的 ASCII 改名。
// 五种切法：
//   branch-return   保留 if 条件行，分支体整段搬进新方法，原位改成「调用 + return」（分支体以 return 结尾）
//   branch-call     同上，但原位只留调用（分支体可落空继续，如 fail() 收尾的分支）
//   branch-continue 同 branch-return，但原位「调用 + continue」，分支体末尾 continue 改 return（lex 的 while 分派）
//   range           一段连续语句（如一串 emit）搬进新方法，原位留调用
//   method-tail     从锚点到宿主方法末尾整段搬进新方法（二元运算尾巴等）
//
// 防重跑护栏：每个单元动手前先查新方法名是否已在文件里，已拆过的单元直接跳过（不再动）。
// pristine 备份：首次运行由 tools/method-meter.mjs 写入 tools/pristine/，本脚本不覆盖任何备份。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");                 // Compiler/ObrCompiler

// ---- 通用工具：剥离注释/字符串后大括号配对 ----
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

const indentOf = (line) => (line.match(/^ */) || [""])[0];

function renameBody(body, renames) {
  let s = body;
  for (const [pattern, to] of renames) s = s.replace(new RegExp(pattern, "g"), to);
  return s;
}

// ---- 文本代理：LF 归一化处理，写盘时还原原行尾 ----
class Doc {
  constructor(file) {
    this.file = file;
    const raw = fs.readFileSync(path.join(root, file), "utf8");
    this.eol = raw.includes("\r\n") ? "\r\n" : "\n";
    this.text = raw.replace(/\r\n/g, "\n");
    this.methods = [];      // 按宿主缓冲的新方法，处理完统一插到宿主之后
  }
  lines() { return this.text.split("\n"); }
  setLines(lines) { this.text = lines.join("\n"); }
  findLine(lines, anchor) {
    const hits = [];
    for (let i = 0; i < lines.length; i += 1) if (lines[i] === anchor) hits.push(i);
    if (hits.length !== 1) throw new Error(`${this.file}: 锚点行出现 ${hits.length} 次：${JSON.stringify(anchor)}`);
    return hits[0];
  }
  offsetOfLine(lines, index) {
    let offset = 0;
    for (let i = 0; i < index; i += 1) offset += lines[i].length + 1;
    return offset;
  }
  methodRange(signature) {
    const at = this.text.indexOf(signature);
    if (at < 0) throw new Error(`${this.file}: 找不到宿主方法 ${signature}`);
    if (this.text.indexOf(signature, at + 1) >= 0) throw new Error(`${this.file}: 宿主签名不唯一 ${signature}`);
    const open = this.text.indexOf("{", at);
    const close = matchBrace(stripForMatch(this.text), open);
    return { start: at, open, close };
  }
  save() {
    fs.writeFileSync(path.join(root, this.file), this.text.replace(/\n/g, this.eol), "utf8");
  }
}

// ---- 单元配置 ----
// method: { name, signature, renames?, bodyTweak? }   call: 原位留下的调用语句
const units = [
  // ===== src/codegen/Collect.cpp：emitCollectRoutines 按例程族拆 =====
  { file: "src/codegen/Collect.cpp", host: "void Generator::emitCollectRoutines() {", type: "branch-call",
    anchor: "  if (failChecks_) {", call: "emitCollectFailRoutines();",
    prelude: ["void Generator::collectJump(const std::string& label) {", '  emit("place r6, 1");', '  emit("jnz r6, " + label);', "}"],
    dropLines: ["  const auto at = [](int index) { return cell(index); };", "  auto jump = [&](const std::string& label) {", '    emit("place r6, 1");', '    emit("jnz r6, " + label);', "  };"],
    method: { name: "emitCollectFailRoutines", signature: "void Generator::emitCollectFailRoutines()", renames: [["\\bjump\\(", "collectJump("], ["\\bat\\(", "cell("]] } },
  { file: "src/codegen/Collect.cpp", host: "void Generator::emitCollectRoutines() {", type: "range",
    from: '  emit("obrcheap:");', to: '  emit("obrmix:");', call: "emitCollectHeapRoutine();",
    method: { name: "emitCollectHeapRoutine", signature: "void Generator::emitCollectHeapRoutine()", renames: [["\\bjump\\(", "collectJump("], ["\\bat\\(", "cell("]] } },
  { file: "src/codegen/Collect.cpp", host: "void Generator::emitCollectRoutines() {", type: "range",
    from: '  emit("obrmix:");', to: '  emit("obrseq:");', call: "emitCollectHashRoutines();",
    method: { name: "emitCollectHashRoutines", signature: "void Generator::emitCollectHashRoutines()", renames: [["\\bjump\\(", "collectJump("], ["\\bat\\(", "cell("]] } },
  { file: "src/codegen/Collect.cpp", host: "void Generator::emitCollectRoutines() {", type: "range",
    from: '  emit("obrseq:");', to: '  emit("obrfind:");', call: "emitCollectSeqRoutine();",
    method: { name: "emitCollectSeqRoutine", signature: "void Generator::emitCollectSeqRoutine()", renames: [["\\bjump\\(", "collectJump("], ["\\bat\\(", "cell("]] } },
  { file: "src/codegen/Collect.cpp", host: "void Generator::emitCollectRoutines() {", type: "range",
    from: '  emit("obrfind:");', to: '  emit("obrgrow:");', call: "emitCollectFindRoutine();",
    method: { name: "emitCollectFindRoutine", signature: "void Generator::emitCollectFindRoutine()", renames: [["\\bjump\\(", "collectJump("], ["\\bat\\(", "cell("]] } },
  { file: "src/codegen/Collect.cpp", host: "void Generator::emitCollectRoutines() {", type: "range",
    from: '  emit("obrgrow:");', to: '  emit("obranew:");', call: "emitCollectGrowRoutine();",
    method: { name: "emitCollectGrowRoutine", signature: "void Generator::emitCollectGrowRoutine()", renames: [["\\bjump\\(", "collectJump("], ["\\bat\\(", "cell("]] } },
  { file: "src/codegen/Collect.cpp", host: "void Generator::emitCollectRoutines() {", type: "range",
    from: '  emit("obranew:");', to: '  emit("obrlpush:");', call: "emitCollectAllocRoutines();",
    method: { name: "emitCollectAllocRoutines", signature: "void Generator::emitCollectAllocRoutines()", renames: [["\\bjump\\(", "collectJump("], ["\\bat\\(", "cell("]] } },
  { file: "src/codegen/Collect.cpp", host: "void Generator::emitCollectRoutines() {", type: "range",
    from: '  emit("obrlpush:");', to: '  emit("obrsadd:");', call: "emitCollectListRoutines();",
    method: { name: "emitCollectListRoutines", signature: "void Generator::emitCollectListRoutines()", renames: [["\\bjump\\(", "collectJump("], ["\\bat\\(", "cell("]] } },
  { file: "src/codegen/Collect.cpp", host: "void Generator::emitCollectRoutines() {", type: "method-tail",
    anchor: '  emit("obrsadd:");', call: "emitCollectQueryRoutines();",
    method: { name: "emitCollectQueryRoutines", signature: "void Generator::emitCollectQueryRoutines()", renames: [["\\bjump\\(", "collectJump("], ["\\bat\\(", "cell("]] } },

  // ===== src/codegen/LowerExpr.cpp：gen 按表达式任务域拆（Call 的子块先拆，再拆 Call 本身） =====
  { file: "src/codegen/LowerExpr.cpp", host: "void Generator::gen(const Expr& expr) {", type: "branch-return",
    anchor: "      if (expr.integer == -2) {", call: "genCallDeref(expr);",
    method: { name: "genCallDeref", signature: "void Generator::genCallDeref(const Expr& expr)" } },
  { file: "src/codegen/LowerExpr.cpp", host: "void Generator::gen(const Expr& expr) {", type: "branch-return",
    anchor: "      if (expr.integer == -7) {", call: "genCallFailOf(expr);",
    method: { name: "genCallFailOf", signature: "void Generator::genCallFailOf(const Expr& expr)" } },
  { file: "src/codegen/LowerExpr.cpp", host: "void Generator::gen(const Expr& expr) {", type: "branch-return",
    anchor: "      if (structCall) {", call: "genCallStruct(expr, target);",
    method: { name: "genCallStruct", signature: "void Generator::genCallStruct(const Expr& expr, const Function& target)" } },
  { file: "src/codegen/LowerExpr.cpp", host: "void Generator::gen(const Expr& expr) {", type: "branch-return",
    anchor: "    if (expr.kind == Expr::Kind::Call) {", call: "genCall(expr);",
    method: { name: "genCall", signature: "void Generator::genCall(const Expr& expr)" } },
  { file: "src/codegen/LowerExpr.cpp", host: "void Generator::gen(const Expr& expr) {", type: "branch-return",
    anchor: "    if (expr.kind == Expr::Kind::New) {", call: "genNew(expr);",
    method: { name: "genNew", signature: "void Generator::genNew(const Expr& expr)" } },
  { file: "src/codegen/LowerExpr.cpp", host: "void Generator::gen(const Expr& expr) {", type: "branch-return",
    anchor: "    if (expr.kind == Expr::Kind::Cast) {", call: "genCast(expr);",
    method: { name: "genCast", signature: "void Generator::genCast(const Expr& expr)" } },
  { file: "src/codegen/LowerExpr.cpp", host: "void Generator::gen(const Expr& expr) {", type: "branch-return",
    anchor: "    if (expr.kind == Expr::Kind::Unary) {", call: "genUnary(expr);",
    method: { name: "genUnary", signature: "void Generator::genUnary(const Expr& expr)" } },
  { file: "src/codegen/LowerExpr.cpp", host: "void Generator::gen(const Expr& expr) {", type: "branch-return",
    anchor: "    if (expr.kind == Expr::Kind::Update) {", call: "genUpdate(expr);",
    method: { name: "genUpdate", signature: "void Generator::genUpdate(const Expr& expr)" } },
  { file: "src/codegen/LowerExpr.cpp", host: "void Generator::gen(const Expr& expr) {", type: "branch-return",
    anchor: "    if (expr.kind == Expr::Kind::Assign) {", call: "genAssign(expr);",
    method: { name: "genAssign", signature: "void Generator::genAssign(const Expr& expr)" } },

  // ===== src/codegen/LowerStmt.cpp：emitStmt 按语句任务域拆 =====
  { file: "src/codegen/LowerStmt.cpp", host: "void Generator::emitStmt(const Stmt& stmt, TypeKind ret) {", type: "branch-return",
    anchor: "    if (stmt.kind == Stmt::Kind::Decl) {", call: "emitStmtDecl(stmt, ret);",
    method: { name: "emitStmtDecl", signature: "void Generator::emitStmtDecl(const Stmt& stmt, TypeKind ret)" } },
  { file: "src/codegen/LowerStmt.cpp", host: "void Generator::emitStmt(const Stmt& stmt, TypeKind ret) {", type: "branch-return",
    anchor: "    if (stmt.kind == Stmt::Kind::Switch) {", call: "emitStmtSwitch(stmt, ret);",
    method: { name: "emitStmtSwitch", signature: "void Generator::emitStmtSwitch(const Stmt& stmt, TypeKind ret)" } },
  { file: "src/codegen/LowerStmt.cpp", host: "void Generator::emitStmt(const Stmt& stmt, TypeKind ret) {", type: "branch-return",
    anchor: "    if (stmt.kind == Stmt::Kind::ForIn) {", call: "emitStmtForIn(stmt, ret);",
    method: { name: "emitStmtForIn", signature: "void Generator::emitStmtForIn(const Stmt& stmt, TypeKind ret)" } },
  { file: "src/codegen/LowerStmt.cpp", host: "void Generator::emitStmt(const Stmt& stmt, TypeKind ret) {", type: "branch-return",
    anchor: "    if (stmt.kind == Stmt::Kind::While) {", call: "emitStmtWhile(stmt, ret);",
    method: { name: "emitStmtWhile", signature: "void Generator::emitStmtWhile(const Stmt& stmt, TypeKind ret)" } },
  { file: "src/codegen/LowerStmt.cpp", host: "void Generator::emitStmt(const Stmt& stmt, TypeKind ret) {", type: "branch-return",
    anchor: "    if (stmt.kind == Stmt::Kind::For) {", call: "emitStmtFor(stmt, ret);",
    method: { name: "emitStmtFor", signature: "void Generator::emitStmtFor(const Stmt& stmt, TypeKind ret)" } },
  { file: "src/codegen/LowerStmt.cpp", host: "void Generator::emitStmt(const Stmt& stmt, TypeKind ret) {", type: "branch-return",
    anchor: "    if (stmt.kind == Stmt::Kind::Return) {", call: "emitStmtReturn(stmt, ret);",
    method: { name: "emitStmtReturn", signature: "void Generator::emitStmtReturn(const Stmt& stmt, TypeKind ret)" } },
  { file: "src/codegen/LowerStmt.cpp", host: "void Generator::emitStmt(const Stmt& stmt, TypeKind ret) {", type: "branch-return",
    anchor: "    if (stmt.kind == Stmt::Kind::Try) {", call: "emitStmtTry(stmt, ret);",
    method: { name: "emitStmtTry", signature: "void Generator::emitStmtTry(const Stmt& stmt, TypeKind ret)" } },

  // ===== src/sema/CheckerExpr.cpp：checkExprInner 按表达式任务域拆（Call 子块先拆） =====
  { file: "src/sema/CheckerExpr.cpp", host: "  void Checker::checkExprInner(Expr& expr) {", type: "branch-return",
    anchor: '      if (expr.integer == -4 && expr.text == "of" && !expr.kids.empty()', call: "checkExprFailOf(expr);",
    method: { name: "checkExprFailOf", signature: "void Checker::checkExprFailOf(Expr& expr)" } },
  { file: "src/sema/CheckerExpr.cpp", host: "  void Checker::checkExprInner(Expr& expr) {", type: "branch-return",
    anchor: "      if (expr.integer == -4 && !expr.kids.empty() && collection(expr.kids[0].type)) {", call: "checkExprCollectionCall(expr);",
    method: { name: "checkExprCollectionCall", signature: "void Checker::checkExprCollectionCall(Expr& expr)" } },
  { file: "src/sema/CheckerExpr.cpp", host: "  void Checker::checkExprInner(Expr& expr) {", type: "branch-return",
    anchor: "      if (expr.integer == -4 && !expr.kids.empty() && expr.kids[0].type == TypeKind::Interface) {", call: "checkExprInterfaceCall(expr);",
    method: { name: "checkExprInterfaceCall", signature: "void Checker::checkExprInterfaceCall(Expr& expr)" } },
  { file: "src/sema/CheckerExpr.cpp", host: "  void Checker::checkExprInner(Expr& expr) {", type: "branch-return",
    anchor: "    if (expr.kind == Expr::Kind::Call) {", call: "checkExprCall(expr);",
    method: { name: "checkExprCall", signature: "void Checker::checkExprCall(Expr& expr)" } },
  { file: "src/sema/CheckerExpr.cpp", host: "  void Checker::checkExprInner(Expr& expr) {", type: "branch-return",
    anchor: "    if (expr.kind == Expr::Kind::Name) {", call: "checkExprName(expr);",
    method: { name: "checkExprName", signature: "void Checker::checkExprName(Expr& expr)" } },
  { file: "src/sema/CheckerExpr.cpp", host: "  void Checker::checkExprInner(Expr& expr) {", type: "branch-return",
    anchor: "    if (expr.kind == Expr::Kind::New) {", call: "checkExprNew(expr);",
    method: { name: "checkExprNew", signature: "void Checker::checkExprNew(Expr& expr)" } },
  { file: "src/sema/CheckerExpr.cpp", host: "  void Checker::checkExprInner(Expr& expr) {", type: "branch-return",
    anchor: "    if (expr.kind == Expr::Kind::Member) {", call: "checkExprMember(expr);",
    method: { name: "checkExprMember", signature: "void Checker::checkExprMember(Expr& expr)" } },
  { file: "src/sema/CheckerExpr.cpp", host: "  void Checker::checkExprInner(Expr& expr) {", type: "branch-return",
    anchor: "    if (expr.kind == Expr::Kind::Cast) {", call: "checkExprCast(expr);",
    method: { name: "checkExprCast", signature: "void Checker::checkExprCast(Expr& expr)" } },
  { file: "src/sema/CheckerExpr.cpp", host: "  void Checker::checkExprInner(Expr& expr) {", type: "branch-return",
    anchor: "    if (expr.kind == Expr::Kind::Unary) {", call: "checkExprUnary(expr);",
    method: { name: "checkExprUnary", signature: "void Checker::checkExprUnary(Expr& expr)" } },
  { file: "src/sema/CheckerExpr.cpp", host: "  void Checker::checkExprInner(Expr& expr) {", type: "branch-return",
    anchor: "    if (expr.kind == Expr::Kind::Assign) {", call: "checkExprAssign(expr);",
    method: { name: "checkExprAssign", signature: "void Checker::checkExprAssign(Expr& expr)" } },
  { file: "src/sema/CheckerExpr.cpp", host: "  void Checker::checkExprInner(Expr& expr) {", type: "method-tail",
    anchor: "    const TypeKind left = expr.kids[0].type;", includeBefore: 2, call: "checkExprBinary(expr);",
    method: { name: "checkExprBinary", signature: "void Checker::checkExprBinary(Expr& expr)" } },

  // ===== src/sema/CheckerStmt.cpp：checkStmt 按语句任务域拆 =====
  { file: "src/sema/CheckerStmt.cpp", host: "  void Checker::checkStmt(Stmt& stmt) {", type: "branch-return",
    anchor: "    if (stmt.kind == Stmt::Kind::ForIn) {", call: "checkStmtForIn(stmt);",
    method: { name: "checkStmtForIn", signature: "void Checker::checkStmtForIn(Stmt& stmt)" } },
  { file: "src/sema/CheckerStmt.cpp", host: "  void Checker::checkStmt(Stmt& stmt) {", type: "branch-return",
    anchor: "    if (stmt.kind == Stmt::Kind::Decl) {", call: "checkStmtDecl(stmt);",
    method: { name: "checkStmtDecl", signature: "void Checker::checkStmtDecl(Stmt& stmt)" } },
  { file: "src/sema/CheckerStmt.cpp", host: "  void Checker::checkStmt(Stmt& stmt) {", type: "branch-return",
    anchor: "    if (stmt.kind == Stmt::Kind::Switch) {", call: "checkStmtSwitch(stmt);",
    method: { name: "checkStmtSwitch", signature: "void Checker::checkStmtSwitch(Stmt& stmt)" } },

  // ===== src/parse/ParserStmt.cpp：parseStmt 按语句任务域拆（finish 收成 finishStmt） =====
  { file: "src/parse/ParserStmt.cpp", host: "  Stmt Parser::parseStmt() {", type: "branch-return",
    anchor: "    if (eat(Tok::Try)) {", call: "return parseStmtTry(opened);",
    prelude: ["  Stmt Parser::finishStmt(Stmt stmt, int opened) {", "    if (stmt.line == 0) stmt.line = opened;", "    return stmt;", "  }"],
    dropLines: ["    auto finish = [opened](Stmt stmt) {", "      if (stmt.line == 0) stmt.line = opened;", "      return stmt;", "    };"],
    hostRenames: [["\\bfinish\\((.*)\\)", "finishStmt($1, opened)"]],
    method: { name: "parseStmtTry", signature: "  Stmt Parser::parseStmtTry(int opened)", renames: [["\\bfinish\\((.*)\\)", "finishStmt($1, opened)"]] } },
  { file: "src/parse/ParserStmt.cpp", host: "  Stmt Parser::parseStmt() {", type: "branch-return",
    anchor: "    if (eat(Tok::Switch)) {", call: "return parseStmtSwitch(opened);",
    method: { name: "parseStmtSwitch", signature: "  Stmt Parser::parseStmtSwitch(int opened)", renames: [["\\bfinish\\((.*)\\)", "finishStmt($1, opened)"]] } },
  { file: "src/parse/ParserStmt.cpp", host: "  Stmt Parser::parseStmt() {", type: "branch-return",
    anchor: "    if (eat(Tok::For)) {", call: "return parseStmtFor(opened);",
    method: { name: "parseStmtFor", signature: "  Stmt Parser::parseStmtFor(int opened)", renames: [["\\bfinish\\((.*)\\)", "finishStmt($1, opened)"]] } },
  { file: "src/parse/ParserStmt.cpp", host: "  Stmt Parser::parseStmt() {", type: "branch-return",
    anchor: "    if (eat(Tok::Const)) {", call: "return parseStmtConst(opened, isStatic);",
    method: { name: "parseStmtConst", signature: "  Stmt Parser::parseStmtConst(int opened, bool isStatic)", renames: [["\\bfinish\\((.*)\\)", "finishStmt($1, opened)"]] } },
  { file: "src/parse/ParserStmt.cpp", host: "  Stmt Parser::parseStmt() {", type: "branch-return",
    anchor: "    if (eat(Tok::Var)) {", call: "return parseStmtVar(opened, isStatic);",
    method: { name: "parseStmtVar", signature: "  Stmt Parser::parseStmtVar(int opened, bool isStatic)", renames: [["\\bfinish\\((.*)\\)", "finishStmt($1, opened)"]] } },
  { file: "src/parse/ParserStmt.cpp", host: "  Stmt Parser::parseStmt() {", type: "branch-return",
    anchor: "    if (looksLikeDecl()) {", call: "return parseStmtDecl(opened, isStatic);",
    method: { name: "parseStmtDecl", signature: "  Stmt Parser::parseStmtDecl(int opened, bool isStatic)", renames: [["\\bfinish\\((.*)\\)", "finishStmt($1, opened)"]] } },

  // ===== src/Lexer.cpp：lex 按扫描任务域拆（push 收成 pushToken） =====
  { file: "src/Lexer.cpp", host: "std::vector<Token> lex(const std::string& source) {", type: "branch-continue",
    anchor: "    if (unit == '#') {", call: "lexLineDirective(source, index, line, tokens);",
    prelude: ["namespace {", "", "void pushToken(std::vector<Token>& tokens, int line, Token token) {", "  if (token.line <= 0) token.line = line;", "  tokens.push_back(std::move(token));", "}", "", "}  // namespace"],
    method: { name: "lexLineDirective", signature: "static void lexLineDirective(const std::string& source, std::size_t& index, int& line, std::vector<Token>& tokens)", renames: [["\\bpush\\(", "pushToken(tokens, line, "]] } },
  { file: "src/Lexer.cpp", host: "std::vector<Token> lex(const std::string& source) {", type: "branch-continue",
    anchor: '    if (unit == \'"\') {', call: "lexStringLit(source, index, line, tokens);",
    method: { name: "lexStringLit", signature: "static void lexStringLit(const std::string& source, std::size_t& index, int& line, std::vector<Token>& tokens)", renames: [["\\bpush\\(", "pushToken(tokens, line, "]] } },
  { file: "src/Lexer.cpp", host: "std::vector<Token> lex(const std::string& source) {", type: "branch-continue",
    anchor: "    if (unit == '\\'') {", call: "lexCharLit(source, index, line, tokens);",
    method: { name: "lexCharLit", signature: "static void lexCharLit(const std::string& source, std::size_t& index, int& line, std::vector<Token>& tokens)", renames: [["\\bpush\\(", "pushToken(tokens, line, "]] } },
  { file: "src/Lexer.cpp", host: "std::vector<Token> lex(const std::string& source) {", type: "branch-continue",
    anchor: "    if (std::isdigit(static_cast<unsigned char>(unit))) {", call: "lexDecimal(source, index, line, tokens);",
    method: { name: "lexDecimal", signature: "static void lexDecimal(const std::string& source, std::size_t& index, int& line, std::vector<Token>& tokens)", renames: [["\\bpush\\(", "pushToken(tokens, line, "]] } },
  { file: "src/Lexer.cpp", host: "std::vector<Token> lex(const std::string& source) {", type: "branch-continue",
    anchor: '    if (source.compare(index, 7, "__zap__") == 0 && (index + 7 >= source.size() || !identPart(source[index + 7]))) {', call: "lexZap(source, index, line, tokens);",
    method: { name: "lexZap", signature: "static void lexZap(const std::string& source, std::size_t& index, int& line, std::vector<Token>& tokens)", renames: [["\\bpush\\(", "pushToken(tokens, line, "]] } },

  // ===== src/sema/CheckerGeneric.cpp：instantiateAll 的文本收集拆出 =====
  { file: "src/sema/CheckerGeneric.cpp", host: "  void Checker::instantiateAll() {    for (int guard = 0; guard < 100000; guard += 1) {", type: "range",
    from: "      for (const ClassDecl& decl : *classes_) {", to: "      std::vector<std::string> requests;", call: "collectInstanceTexts(texts);",
    method: { name: "collectInstanceTexts", signature: "  void Checker::collectInstanceTexts(std::vector<std::string>& texts)" } },
];

// ---- 执行 ----
const docs = new Map();
const getDoc = (file) => {
  if (!docs.has(file)) docs.set(file, new Doc(file));
  return docs.get(file);
};

const byGroup = new Map();   // file + host → { doc, host, methods:[], prelude, dropLines, hostRenames }
for (const unit of units) {
  const key = `${unit.file}\u0000${unit.host}`;
  if (!byGroup.has(key)) byGroup.set(key, { doc: getDoc(unit.file), host: unit.host, methods: [], prelude: null, dropLines: [], hostRenames: [] });
}

for (const unit of units) {
  const group = byGroup.get(`${unit.file}\u0000${unit.host}`);
  const doc = group.doc;
  if (unit.prelude) group.prelude = unit.prelude;
  if (unit.dropLines) group.dropLines.push(...unit.dropLines);
  if (unit.hostRenames) group.hostRenames.push(...unit.hostRenames);

  // 防重跑护栏：已拆过（新方法已存在）就跳过
  if (doc.text.includes(`${unit.method.name}(`) && doc.text.includes(unit.method.signature)) {
    console.log(`跳过（已拆过）：${unit.file} ${unit.method.name}`);
    continue;
  }

  let lines = doc.lines();
  let body = null;
  let replacement = null;

  if (unit.type === "branch-return" || unit.type === "branch-call" || unit.type === "branch-continue") {
    const anchorIdx = doc.findLine(lines, unit.anchor);
    const anchorIndent = indentOf(lines[anchorIdx]);
    const inner = anchorIndent + "  ";
    const startOffset = doc.offsetOfLine(lines, anchorIdx);
    const stripped = stripForMatch(doc.text);
    const open = doc.text.indexOf("{", startOffset);
    const close = matchBrace(stripped, open);
    body = doc.text.slice(open + 1, close);
    const tail = body.trim();
    if (unit.type === "branch-return" && !/(^|\n)\s*(return\b[^;]*;|fail\([^;]*\);)\s*$/.test(body.trim())) {
      throw new Error(`${unit.file} ${unit.method.name}: 分支体末尾不是 return（或 noreturn fail）`);
    }
    if (unit.type === "branch-continue") {
      const count = (tail.match(/(^|\n)\s*continue;/g) || []).length;
      if (count !== 1 || !tail.endsWith("continue;")) throw new Error(`${unit.file} ${unit.method.name}: 分支体 continue 不是唯一末句`);
    }
    replacement = `\n${inner}${unit.call}\n` + (unit.type === "branch-call" || /^\s*return\b/.test(unit.call) ? anchorIndent : `${inner}${unit.type === "branch-continue" ? "continue;" : "return;"}\n` + anchorIndent);
    doc.text = doc.text.slice(0, open + 1) + replacement + doc.text.slice(close);
    if (unit.type === "branch-continue") body = body.replace(/(\n\s*)continue;(\s*)$/, "$1return;$2");
  } else if (unit.type === "range") {
    const fromIdx = doc.findLine(lines, unit.from);
    const toIdx = doc.findLine(lines, unit.to);
    if (fromIdx >= toIdx) throw new Error(`${unit.file} ${unit.method.name}: from/to 顺序不对`);
    const start = doc.offsetOfLine(lines, fromIdx);
    const end = doc.offsetOfLine(lines, toIdx);
    body = doc.text.slice(start, end);
    replacement = `${indentOf(lines[fromIdx])}${unit.call}\n`;
    doc.text = doc.text.slice(0, start) + replacement + doc.text.slice(end);
  } else if (unit.type === "method-tail") {
    const anchorIdx = doc.findLine(lines, unit.anchor);
    const startIdx = anchorIdx - (unit.includeBefore || 0);
    const start = doc.offsetOfLine(lines, startIdx);
    const range = doc.methodRange(unit.host);
    body = doc.text.slice(start, range.close);
    replacement = `${indentOf(lines[startIdx])}${unit.call}\n`;
    doc.text = doc.text.slice(0, start) + replacement + doc.text.slice(range.close);
  } else {
    throw new Error("未知切法 " + unit.type);
  }

  const renamed = renameBody(body, unit.method.renames || []);
  group.methods.push(`${unit.method.signature} {${renamed}}`);
  console.log(`拆 ${unit.file} → ${unit.method.name}（${body.split("\n").length} 行）`);
}

// 组装：新方法统一插到宿主方法之后
for (const group of byGroup.values()) {
  const preludeFresh = group.prelude && !group.doc.text.includes(group.prelude[0]);
  if (group.methods.length === 0 && !preludeFresh) continue;
  let text = group.doc.text;
  const range = group.doc.methodRange(group.host);
  const insert = [];
  if (preludeFresh) insert.push(group.prelude.join("\n"));
  insert.push(...group.methods);
  if (insert.length === 0) continue;
  const block = "\n\n" + insert.join("\n\n");
  text = text.slice(0, range.close + 1) + block + text.slice(range.close + 1);
  group.doc.text = text;

  // 宿主清理：在宿主方法范围内删掉已提升的 lambda 定义行（逐行精确匹配）
  if (group.dropLines.length > 0) {
    const drop = new Set(group.dropLines);
    const r = group.doc.methodRange(group.host);
    const head = group.doc.text.slice(0, r.start);
    const kept = group.doc.text.slice(r.start, r.close + 1).split("\n").filter((line) => !drop.has(line));
    group.doc.text = head + kept.join("\n") + group.doc.text.slice(r.close + 1);
  }
  if (group.hostRenames.length > 0) {
    const r = group.doc.methodRange(group.host);
    const head = group.doc.text.slice(0, r.start);
    let host = group.doc.text.slice(r.start, r.close + 1);
    host = renameBody(host, group.hostRenames);
    group.doc.text = head + host + group.doc.text.slice(r.close + 1);
  }
}

for (const doc of docs.values()) {
  doc.save();
  console.log(`写 ${doc.file}`);
}
console.log("拆分完成。");
