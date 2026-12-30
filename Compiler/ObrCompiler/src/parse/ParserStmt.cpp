#include "ParserImpl.hpp"

#include "../Diagnostic.hpp"
#include "../type/Type.hpp"

#include <initializer_list>
#include <string>
#include <utility>
#include <vector>

namespace obr {
namespace parse {

  Stmt Parser::parseStmt() {
    const int opened = peek().line;
    if (check(Tok::Using)) fail("using 只能写在文件顶层或 namespace 顶层");
    if (check(Tok::Namespace)) fail("namespace 只能写在文件顶层或 namespace 顶层");
    if (eat(Tok::Semi)) return finishStmt(Stmt{}, opened);
    if (eat(Tok::LBrace)) {
      Stmt stmt;
      stmt.kind = Stmt::Kind::Block;
      while (!check(Tok::RBrace) && !check(Tok::End)) stmt.body.push_back(parseStmt());
      expect(Tok::RBrace, "语句块缺少 }");
      return finishStmt(stmt, opened);
    }
    if (eat(Tok::If)) {
      Stmt stmt;
      stmt.kind = Stmt::Kind::If;
      expect(Tok::LParen, "if 缺少 (");
      stmt.expr = parseExpr();
      expect(Tok::RParen, "if 缺少 )");
      stmt.body.push_back(parseStmt());
      if (eat(Tok::Else)) stmt.other.push_back(parseStmt());
      return finishStmt(stmt, opened);
    }
    if (eat(Tok::Try)) {
      return parseStmtTry(opened);
    }
    if (eat(Tok::Throw)) {
      Stmt stmt;
      stmt.kind = Stmt::Kind::Throw;
      stmt.expr = parseExpr();
      expect(Tok::Semi, "throw 缺少 ;");
      return finishStmt(std::move(stmt), opened);
    }
    /* M-H：defer / assert / panic。三者都是语句，不进表达式管道。 */
    if (eat(Tok::Defer)) {
      return parseStmtDefer(opened);
    }
    if (eat(Tok::Assert)) {
      return parseStmtAssert(opened);
    }
    if (eat(Tok::Panic)) {
      return parseStmtPanic(opened);
    }
    if (eat(Tok::Switch)) {
      return parseStmtSwitch(opened);
    }
    if (eat(Tok::While)) {
      Stmt stmt;
      stmt.kind = Stmt::Kind::While;
      expect(Tok::LParen, "while 缺少 (");
      stmt.expr = parseExpr();
      expect(Tok::RParen, "while 缺少 )");
      stmt.body.push_back(parseStmt());
      return finishStmt(stmt, opened);
    }
    if (eat(Tok::For)) {
      return parseStmtFor(opened);
    }
    if (eat(Tok::Break)) {
      expect(Tok::Semi, "break 缺少 ;");
      Stmt stmt;
      stmt.kind = Stmt::Kind::Break;
      return finishStmt(stmt, opened);
    }
    if (eat(Tok::Continue)) {
      expect(Tok::Semi, "continue 缺少 ;");
      Stmt stmt;
      stmt.kind = Stmt::Kind::Continue;
      return finishStmt(stmt, opened);
    }
    if (eat(Tok::Fallthrough)) {
      expect(Tok::Semi, "fallthrough 缺少 ;");
      Stmt stmt;
      stmt.kind = Stmt::Kind::Fallthrough;
      return finishStmt(stmt, opened);
    }
    if (check(Tok::Zap)) {
      const Token token = take();
      Stmt stmt;
      stmt.kind = Stmt::Kind::Zap;
      stmt.name = token.text;
      stmt.line = token.line;
      return finishStmt(stmt, opened);
    }
    if (eat(Tok::Goto)) {
      if (!check(Tok::Ident)) fail("goto 缺少标号");
      Stmt stmt;
      stmt.kind = Stmt::Kind::Goto;
      stmt.name = take().text;
      expect(Tok::Semi, "goto 缺少 ;");
      return finishStmt(stmt, opened);
    }
    if (check(Tok::Ident) && at_ + 1 < static_cast<int>(tokens_.size()) && tokens_[static_cast<std::size_t>(at_ + 1)].kind == Tok::Colon) {
      Stmt stmt;
      stmt.kind = Stmt::Kind::Label;
      stmt.name = take().text;
      expect(Tok::Colon, "标号缺少 :");
      return finishStmt(stmt, opened);
    }
    if (eat(Tok::Return)) {
      Stmt stmt;
      stmt.kind = Stmt::Kind::Return;
      if (!check(Tok::Semi)) stmt.expr = parseExpr();
      expect(Tok::Semi, "return 缺少 ;");
      return finishStmt(stmt, opened);
    }
    bool isStatic = false;
    if (eat(Tok::Public) || eat(Tok::Private)) {
      expect(Tok::Static, "public 或 private 后面必须是 static");
      isStatic = true;
    } else if (eat(Tok::Static)) {
      isStatic = true;
    }
    if (check(Tok::Const) && constPointerDeclAhead()) {
      return parseStmtDecl(opened, isStatic);
    }
    if (eat(Tok::Const)) {
      return parseStmtConst(opened, isStatic);
    }
    if (eat(Tok::Var)) {
      if (check(Tok::LParen)) return parseStmtTupleVar(opened, isStatic);
      return parseStmtVar(opened, isStatic);
    }
    if (looksLikeDecl()) {
      return parseStmtDecl(opened, isStatic);
    }
    if (isStatic) fail("static 后面必须是变量声明");
    Stmt stmt;
    stmt.kind = Stmt::Kind::Expr;
    stmt.expr = parseExpr();
    expect(Tok::Semi, "语句缺少 ;");
    return finishStmt(stmt, opened);
  }

  Stmt Parser::finishStmt(Stmt stmt, int opened) {
    if (stmt.line == 0) stmt.line = opened;
    return stmt;
  }

  /* M-H：`defer 表达式;`（调用或赋值）。执行到这一句时登记进析构记录栈，
     出口（作用域退出/return/失败传播/放弃清扫）按 LIFO 执行。 */
  Stmt Parser::parseStmtDefer(int opened) {
    Stmt stmt;
    stmt.kind = Stmt::Kind::Defer;
    if (check(Tok::Semi)) fail("defer 后面缺少表达式");
    /* 只有表达式语句能 defer（调用或赋值）；声明/控制语句在这里就直接拒绝。 */
    if (check(Tok::Var) || check(Tok::Const) || check(Tok::If) || check(Tok::While)
      || check(Tok::For) || check(Tok::Switch) || check(Tok::Return) || check(Tok::Break)
      || check(Tok::Continue) || check(Tok::Goto) || check(Tok::Defer) || check(Tok::Assert)
      || check(Tok::Panic) || check(Tok::Zap) || check(Tok::Try) || check(Tok::Throw)) {
      fail("defer 后面必须是表达式（调用或赋值）");
    }
    stmt.expr = parseExpr();
    expect(Tok::Semi, "defer 缺少 ;");
    return finishStmt(std::move(stmt), opened);
  }

  /* M-H：assert 的括号形前瞻：`(` 整组闭合后紧跟 `;` 或 `,`。
     `assert (a) && b;` 的闭括号后是 `&&`，仍按普通表达式解析。 */
  bool Parser::assertParenAhead() const {
    if (!check(Tok::LParen)) return false;
    int depth = 0;
    for (int index = at_; index < static_cast<int>(tokens_.size()); index += 1) {
      const Tok kind = tokens_[static_cast<std::size_t>(index)].kind;
      if (kind == Tok::End) return false;
      if (kind == Tok::LParen) depth += 1;
      else if (kind == Tok::RParen) {
        depth -= 1;
        if (depth != 0) continue;
        const std::size_t after = static_cast<std::size_t>(index) + 1;
        if (after >= tokens_.size()) return false;
        const Tok next = tokens_[after].kind;
        return next == Tok::Semi || next == Tok::Comma;
      }
    }
    return false;
  }

  /* M-H：`assert 表达式 [, "消息"];`——失败 = panic（带 file:line）。
     括号形 `assert (条件, "消息");` 与无括号形同一结果。 */
  Stmt Parser::parseStmtAssert(int opened) {
    Stmt stmt;
    stmt.kind = Stmt::Kind::Assert;
    const bool parenthesized = assertParenAhead();
    if (parenthesized) expect(Tok::LParen, "assert 缺少 (");
    if (check(Tok::Semi) || check(Tok::RParen)) fail("assert 后面缺少条件");
    stmt.expr = parseExpr();
    if (eat(Tok::Comma)) {
      if (!check(Tok::StringLit)) fail("assert 的消息必须是字符串字面量");
      stmt.message = take().text;
    }
    if (parenthesized) expect(Tok::RParen, "assert 缺少 )");
    expect(Tok::Semi, "assert 缺少 ;");
    return finishStmt(std::move(stmt), opened);
  }

  /* M-H：`panic("消息");`——不可恢复停机（消息 + file:line 写 fd 2 后 halt）。 */
  Stmt Parser::parseStmtPanic(int opened) {
    Stmt stmt;
    stmt.kind = Stmt::Kind::Panic;
    expect(Tok::LParen, "panic 缺少 (");
    if (!check(Tok::StringLit)) fail("panic 的实参必须是字符串字面量");
    stmt.message = take().text;
    expect(Tok::RParen, "panic 缺少 )");
    expect(Tok::Semi, "panic 缺少 ;");
    return finishStmt(std::move(stmt), opened);
  }

  Stmt Parser::parseStmtTry(int opened) {
      Stmt stmt;
      stmt.kind = Stmt::Kind::Try;
      expect(Tok::LBrace, "try 缺少 {");
      while (!check(Tok::RBrace) && !check(Tok::End)) stmt.body.push_back(parseStmt());
      expect(Tok::RBrace, "try 缺少 }");
      expect(Tok::Catch, "try 缺少 catch");
      expect(Tok::LParen, "catch 缺少 (");
      const ParsedType parsed = parseType();
      stmt.type = parsed.kind;
      stmt.pointee = parsed.pointee;
      stmt.ptrDepth = parsed.ptrDepth;
      stmt.volatilePointee = parsed.volatilePointee;
      stmt.constPointee = parsed.constPointee;
      stmt.alt = parsed.alt;
      stmt.typeName = parsed.typeName;
      stmt.altName = parsed.altName;
      if (!check(Tok::Ident)) fail("catch 缺少变量名");
      stmt.name = take().text;
      expect(Tok::RParen, "catch 缺少 )");
      expect(Tok::LBrace, "catch 缺少 {");
      while (!check(Tok::RBrace) && !check(Tok::End)) stmt.other.push_back(parseStmt());
      expect(Tok::RBrace, "catch 缺少 }");
      return finishStmt(std::move(stmt), opened);
    }

  Stmt Parser::parseStmtSwitch(int opened) {
      Stmt stmt;
      stmt.kind = Stmt::Kind::Switch;
      expect(Tok::LParen, "switch 缺少 (");
      stmt.expr = parseExpr();
      expect(Tok::RParen, "switch 缺少 )");
      expect(Tok::LBrace, "switch 缺少 {");
      while (!check(Tok::RBrace) && !check(Tok::End)) {
        const int armLine = peek().line;
        if (eat(Tok::Case)) {
          Stmt arm;
          arm.kind = Stmt::Kind::Case;
          arm.line = armLine;
          arm.expr = parseExpr();
          expect(Tok::Colon, "case 缺少 :");
          while (!check(Tok::Case) && !check(Tok::Default) && !check(Tok::RBrace) && !check(Tok::End)) {
            arm.body.push_back(parseStmt());
          }
          stmt.body.push_back(std::move(arm));
          continue;
        }
        if (eat(Tok::Default)) {
          Stmt arm;
          arm.kind = Stmt::Kind::Default;
          arm.line = armLine;
          expect(Tok::Colon, "default 缺少 :");
          while (!check(Tok::Case) && !check(Tok::Default) && !check(Tok::RBrace) && !check(Tok::End)) {
            arm.body.push_back(parseStmt());
          }
          stmt.body.push_back(std::move(arm));
          continue;
        }
        fail("switch 里只能写 case 或 default");
      }
      expect(Tok::RBrace, "switch 缺少 }");
      return finishStmt(stmt, opened);
    }

  Stmt Parser::parseStmtFor(int opened) {
      Stmt stmt;
      expect(Tok::LParen, "for 缺少 (");
      if (looksLikeForIn()) {
        stmt.kind = Stmt::Kind::ForIn;
        if (eat(Tok::Var)) {
          stmt.declares = true;
          expect(Tok::LBracket, "for-in 的 var 声明要写成 var[类型]");
          const ParsedType parsed = parseType();
          stmt.type = parsed.kind;
          stmt.pointee = parsed.pointee;
          stmt.ptrDepth = parsed.ptrDepth;
          stmt.volatilePointee = parsed.volatilePointee;
          stmt.constPointee = parsed.constPointee;
          stmt.alt = parsed.alt;
          stmt.typeName = parsed.typeName;
          stmt.altName = parsed.altName;
          expect(Tok::RBracket, "for-in 的 var 声明缺少 ]");
        } else if (!(check(Tok::Ident) && inWordAt(at_ + 1))) {
          /* for (char 名字 in 字符串)：类型写在名字前面，和 var[char] 一样是声明。 */
          stmt.declares = true;
          const ParsedType parsed = parseType();
          stmt.type = parsed.kind;
          stmt.pointee = parsed.pointee;
          stmt.ptrDepth = parsed.ptrDepth;
          stmt.volatilePointee = parsed.volatilePointee;
          stmt.constPointee = parsed.constPointee;
          stmt.alt = parsed.alt;
          stmt.typeName = parsed.typeName;
          stmt.altName = parsed.altName;
        }
        if (!check(Tok::Ident)) fail("for-in 缺少循环变量");
        stmt.name = take().text;
        if (!inWordAt(at_)) fail("for-in 缺少 in");
        take();
        stmt.expr = parseExpr();
        expect(Tok::RParen, "for-in 缺少 )");
        stmt.body.push_back(parseStmt());
        return finishStmt(stmt, opened);
      }
      stmt.kind = Stmt::Kind::For;
      stmt.other.push_back(parseStmt());
      if (!check(Tok::Semi)) stmt.expr = parseExpr();
      expect(Tok::Semi, "for 缺少条件后的 ;");
      if (!check(Tok::RParen)) {
        Stmt step;
        step.kind = Stmt::Kind::Expr;
        step.line = peek().line;
        step.expr = parseExpr();
        stmt.other.push_back(step);
      } else {
        stmt.other.push_back(Stmt{});
      }
      expect(Tok::RParen, "for 缺少 )");
      stmt.body.push_back(parseStmt());
      return finishStmt(stmt, opened);
    }

  Stmt Parser::parseStmtConst(int opened, bool isStatic) {
      if (isStatic) fail("const 不能和 static 连用");
      Stmt stmt;
      stmt.kind = Stmt::Kind::Const;
      const ParsedType parsed = parseType();
      stmt.type = parsed.kind;
      stmt.pointee = parsed.pointee;
      stmt.ptrDepth = parsed.ptrDepth;
      stmt.volatilePointee = parsed.volatilePointee;
      stmt.constPointee = parsed.constPointee;
      stmt.alt = parsed.alt;
      stmt.typeName = parsed.typeName;
      stmt.altName = parsed.altName;
      if (stmt.type == TypeKind::Void) fail("常量不能是 void");
      stmt.name = take().text;
      expect(Tok::Assign, "常量缺少 =");
      stmt.expr = parseExpr();
      expect(Tok::Semi, "常量缺少 ;");
      return finishStmt(stmt, opened);
    }

  Stmt Parser::parseStmtVar(int opened, bool isStatic) {
      expect(Tok::LBracket, "var 声明要写成 var[类型]");
      Stmt stmt;
      stmt.kind = Stmt::Kind::Decl;
      stmt.isStatic = isStatic;
      const ParsedType parsed = parseType();
      stmt.type = parsed.kind;
      stmt.pointee = parsed.pointee;
      stmt.ptrDepth = parsed.ptrDepth;
      stmt.volatilePointee = parsed.volatilePointee;
      stmt.constPointee = parsed.constPointee;
      stmt.alt = parsed.alt;
      stmt.typeName = parsed.typeName;
      stmt.altName = parsed.altName;
      if (stmt.type == TypeKind::Void) fail("变量不能是 void");
      expect(Tok::RBracket, "var 声明缺少 ]");
      stmt.name = take().text;
      if (eat(Tok::Assign)) stmt.expr = parseExpr();
      expect(Tok::Semi, "声明缺少 ;");
      return finishStmt(stmt, opened);
    }

  Stmt Parser::parseStmtTupleVar(int opened, bool isStatic) {
      if (isStatic) fail("static 不支持元组解构");
      Stmt stmt;
      stmt.kind = Stmt::Kind::TupleDecl;
      expect(Tok::LParen, "元组解构缺少 (");
      do {
        if (!check(Tok::Ident)) fail("元组解构缺少变量名");
        stmt.names.push_back(take().text);
      } while (eat(Tok::Comma));
      expect(Tok::RParen, "元组解构缺少 )");
      if (stmt.names.size() < 2) fail("元组解构至少需要两个变量");
      expect(Tok::Assign, "元组解构缺少 =");
      if (check(Tok::Semi)) fail("元组解构缺少右侧表达式");
      stmt.expr = parseExpr();
      expect(Tok::Semi, "元组解构缺少 ;");
      return finishStmt(stmt, opened);
  }

  Stmt Parser::parseStmtDecl(int opened, bool isStatic) {
      Stmt stmt;
      stmt.kind = Stmt::Kind::Decl;
      stmt.isStatic = isStatic;
      const ParsedType parsed = parseType();
      stmt.type = parsed.kind;
      stmt.pointee = parsed.pointee;
      stmt.ptrDepth = parsed.ptrDepth;
      stmt.volatilePointee = parsed.volatilePointee;
      stmt.constPointee = parsed.constPointee;
      stmt.alt = parsed.alt;
      stmt.typeName = parsed.typeName;
      stmt.altName = parsed.altName;
      if (stmt.type == TypeKind::Void) fail("变量不能是 void");
      stmt.name = take().text;
      if (eat(Tok::Assign)) stmt.expr = parseExpr();
      expect(Tok::Semi, "声明缺少 ;");
      return finishStmt(stmt, opened);
    }

}  // namespace parse
}  // namespace obr
