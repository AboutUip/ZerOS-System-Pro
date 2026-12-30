#include "Linter.hpp"

#include <algorithm>
#include <set>
#include <string>
#include <vector>

namespace obr::lint {
namespace {

bool hasPrefix(const std::string& text, const char* prefix) {
  return text.rfind(prefix, 0) == 0;
}

bool isTerminating(const Stmt& stmt) {
  switch (stmt.kind) {
    case Stmt::Kind::Return:
    case Stmt::Kind::Break:
    case Stmt::Kind::Continue:
    case Stmt::Kind::Goto:
    case Stmt::Kind::Throw:
    case Stmt::Kind::Panic:
      return true;
    default:
      return false;
  }
}

support::DiagnosticRecord makeWarning(const std::string& code, const std::string& message,
                                      const std::string& file, int line) {
  support::DiagnosticRecord record;
  record.code = code;
  record.severity = support::Severity::Warning;
  record.stage = support::Stage::Lint;
  record.message = message;
  if (!file.empty()) record.file = file;
  if (line > 0) record.line = line;
  if (const support::LintRuleInfo* rule = support::findLintRule(code); rule != nullptr) {
    if (!rule->fix.empty()) record.help = rule->fix;
  }
  record.doc = support::diagnosticDocLink(code);
  return record;
}

class FunctionLinter {
 public:
  FunctionLinter(const Function& function, std::vector<support::DiagnosticRecord>& out)
      : function_(function), out_(out), file_(function.origin.empty() ? function.file : function.origin) {}

  void run() {
    if (!hasZap(function_.body, sawZap_)) scanStatements(function_.body);
    for (const DeclInfo& decl : declarations_) {
      if (references_.find(decl.name) != references_.end()) continue;
      const std::string code = decl.isConst ? std::string(support::codes::kLintUnusedConst)
                                            : std::string(support::codes::kLintUnusedVar);
      const std::string message = (decl.isConst ? "局部常量 '" : "局部变量 '") + decl.name +
                                  "' 未被使用";
      const int line = decl.line > 0 ? decl.line : function_.line;
      out_.push_back(makeWarning(code, message, file_, line));
    }
  }

 private:
  struct DeclInfo {
    std::string name;
    int line = 0;
    bool isConst = false;
  };

  bool hasZap(const std::vector<Stmt>& body, bool& found) const {
    if (found) return true;
    for (const Stmt& stmt : body) {
      if (stmt.kind == Stmt::Kind::Zap) {
        found = true;
        return true;
      }
      if (hasZap(stmt.body, found)) return true;
      if (hasZap(stmt.other, found)) return true;
    }
    return false;
  }

  static bool hasSideEffect(const Expr& expr) {
    if (expr.kind == Expr::Kind::Call || expr.kind == Expr::Kind::New ||
        expr.kind == Expr::Kind::VirtualCall || expr.kind == Expr::Kind::Await ||
        expr.kind == Expr::Kind::Update || expr.kind == Expr::Kind::Cast) {
      return true;
    }
    for (const Expr& kid : expr.kids) {
      if (hasSideEffect(kid)) return true;
    }
    if (expr.kind == Expr::Kind::Lambda && expr.lambda != nullptr) {
      for (const Expr& capture : expr.lambda->captureExprs) {
        if (hasSideEffect(capture)) return true;
      }
    }
    return false;
  }

  void addDecl(const std::string& name, int line, bool isConst) {
    /* `_`-prefixed names are the conventional deliberate-unused marker
       (including compiler-synthesized `__obr_*` names). */
    if (name.empty() || name[0] == '_') return;
    DeclInfo decl;
    decl.name = name;
    decl.line = line;
    decl.isConst = isConst;
    declarations_.push_back(std::move(decl));
  }

  void addReference(const std::string& name) {
    if (!name.empty()) references_.insert(name);
  }

  void scanExpr(const Expr& expr, int line) {
    if (expr.kind == Expr::Kind::Name) {
      addReference(expr.text);
    }
    if (expr.kind == Expr::Kind::Call && !expr.text.empty() &&
        expr.text.find("::") == std::string::npos) {
      /* Function-pointer variables are called as `f(...)`: the callee name is
         stored in Call::text, not as a Name child.  Counting it is conservative
         (also matches function names, which can only hide extra unused locals). */
      addReference(expr.text);
    }
    if (expr.kind == Expr::Kind::Assign && expr.op == Tok::Assign && expr.kids.size() >= 2) {
      if (expr.kids[0].kind == Expr::Kind::Name && expr.kids[1].kind == Expr::Kind::Name &&
          !expr.kids[0].text.empty() && expr.kids[0].text == expr.kids[1].text) {
        out_.push_back(makeWarning(std::string(support::codes::kLintSelfAssign),
                                   "变量 '" + expr.kids[0].text + "' 赋值给自身", file_, line));
      }
    }
    for (const Expr& kid : expr.kids) scanExpr(kid, line);
    if (expr.kind == Expr::Kind::Lambda && expr.lambda != nullptr) {
      for (const Expr& capture : expr.lambda->captureExprs) scanExpr(capture, line);
      scanStatements(expr.lambda->body);
    }
  }

  void scanStatements(const std::vector<Stmt>& statements) {
    bool terminated = false;
    bool reportedUnreachable = false;
    for (const Stmt& stmt : statements) {
      if (stmt.kind == Stmt::Kind::Label || stmt.kind == Stmt::Kind::Case ||
          stmt.kind == Stmt::Kind::Default) {
        terminated = false;
        reportedUnreachable = false;
      }
      if (terminated && !reportedUnreachable && stmt.kind != Stmt::Kind::Nop &&
          stmt.kind != Stmt::Kind::Label) {
        const int line = stmt.line > 0 ? stmt.line : function_.line;
        out_.push_back(makeWarning(std::string(support::codes::kLintUnreachable),
                                   "不可达语句：前面的语句已经终止控制流", file_, line));
        reportedUnreachable = true;
      }
      scanStmt(stmt);
      if (isTerminating(stmt)) terminated = true;
    }
  }

  void scanStmt(const Stmt& stmt) {
    const int line = stmt.line;
    switch (stmt.kind) {
      case Stmt::Kind::Block:
        scanStatements(stmt.body);
        break;
      case Stmt::Kind::Decl:
        /* Initializers with calls/new may exist for their side effects (RAII,
           close(), error-producing calls); do not flag the binding as unused. */
        if (!sawZap_ && !hasSideEffect(stmt.expr)) addDecl(stmt.name, line, false);
        scanExpr(stmt.expr, line);
        break;
      case Stmt::Kind::Const:
        if (!sawZap_ && !hasSideEffect(stmt.expr)) addDecl(stmt.name, line, true);
        scanExpr(stmt.expr, line);
        break;
      case Stmt::Kind::TupleDecl:
        if (!sawZap_ && !hasSideEffect(stmt.expr)) {
          for (const std::string& name : stmt.names) addDecl(name, line, false);
        }
        scanExpr(stmt.expr, line);
        break;
      case Stmt::Kind::ForIn:
        if (stmt.declares) {
          if (!sawZap_) addDecl(stmt.name, line, false);
        } else {
          addReference(stmt.name);
        }
        scanExpr(stmt.expr, line);
        scanStatements(stmt.body);
        break;
      case Stmt::Kind::For:
        scanStatements(stmt.other);
        scanExpr(stmt.expr, line);
        scanStatements(stmt.body);
        break;
      case Stmt::Kind::If:
      case Stmt::Kind::While:
        scanExpr(stmt.expr, line);
        scanStatements(stmt.body);
        scanStatements(stmt.other);
        break;
      case Stmt::Kind::Switch:
        scanExpr(stmt.expr, line);
        for (const Stmt& arm : stmt.body) {
          if (arm.kind == Stmt::Kind::Case) scanExpr(arm.expr, arm.line);
          scanStatements(arm.body);
        }
        break;
      case Stmt::Kind::Try:
        /* Catch variables are commonly bound only to satisfy the language
           syntax (`catch (fail ignored) { return ...; }`); do not report them. */
        scanStatements(stmt.body);
        scanStatements(stmt.other);
        break;
      case Stmt::Kind::Return:
      case Stmt::Kind::Throw:
      case Stmt::Kind::Defer:
      case Stmt::Kind::Assert:
      case Stmt::Kind::Expr:
        scanExpr(stmt.expr, line);
        break;
      default:
        break;
    }
  }

  const Function& function_;
  std::vector<support::DiagnosticRecord>& out_;
  std::string file_;
  std::vector<DeclInfo> declarations_;
  std::set<std::string> references_;
  bool sawZap_ = false;
};

}  // namespace

support::LintResult run(const Unit& unit) {
  support::LintResult result;
  auto lintFunction = [&](const Function& function) {
    if (function.imported || function.fromHeader || !function.opcode.empty() ||
        function.isClosure || function.body.empty()) {
      return;
    }
    if (hasPrefix(function.name, "__")) return;
    if (function.origin.empty() && function.file.empty()) return;
    FunctionLinter linter(function, result.diagnostics);
    linter.run();
  };
  for (const Function& function : unit.functions) lintFunction(function);
  for (const Function& function : unit.functionTemplates) lintFunction(function);
  std::stable_sort(result.diagnostics.begin(), result.diagnostics.end(),
                   [](const support::DiagnosticRecord& left, const support::DiagnosticRecord& right) {
                     const std::string leftFile = left.file.value_or(std::string());
                     const std::string rightFile = right.file.value_or(std::string());
                     if (leftFile != rightFile) return leftFile < rightFile;
                     const int leftLine = left.line.value_or(0);
                     const int rightLine = right.line.value_or(0);
                     if (leftLine != rightLine) return leftLine < rightLine;
                     return left.code < right.code;
                   });
  for (const support::DiagnosticRecord& record : result.diagnostics) {
    if (record.severity == support::Severity::Error) result.errors += 1;
    else if (record.severity == support::Severity::Warning) result.warnings += 1;
  }
  return result;
}

}  // namespace obr::lint
