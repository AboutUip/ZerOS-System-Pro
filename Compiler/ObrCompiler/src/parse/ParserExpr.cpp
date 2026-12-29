#include "ParserImpl.hpp"

#include "../Diagnostic.hpp"
#include "../type/SoftFloat.hpp"
#include "../type/Type.hpp"

#include <initializer_list>
#include <string>
#include <utility>
#include <vector>

namespace obr {
namespace parse {

  Expr Parser::parseAssign() {
    Expr left = parseTernary();
    const Tok op = peek().kind;
    if (op == Tok::Assign || op == Tok::PlusEq || op == Tok::MinusEq || op == Tok::StarEq || op == Tok::SlashEq || op == Tok::PercentEq) {
      take();
      Expr expr;
      expr.kind = Expr::Kind::Assign;
      expr.op = op;
      expr.kids.push_back(std::move(left));
      expr.kids.push_back(parseAssign());
      return expr;
    }
    return left;
  }

  Expr Parser::parseTernary() {
    Expr cond = parseOr();
    if (!eat(Tok::Question)) return cond;
    Expr expr;
    expr.kind = Expr::Kind::Ternary;
    expr.kids.push_back(std::move(cond));
    expr.kids.push_back(parseExpr());
    expect(Tok::Colon, "三元表达式缺少 :");
    expr.kids.push_back(parseTernary());
    return expr;
  }

  Expr Parser::parsePow() {
    Expr left = parseUnary();
    if (peek().kind != Tok::Pow) return left;
    take();
    Expr expr;
    expr.kind = Expr::Kind::Binary;
    expr.op = Tok::Pow;
    expr.kids.push_back(std::move(left));
    expr.kids.push_back(parsePow());
    return expr;
  }

  Expr Parser::parseBinary(Level next, std::initializer_list<Tok> ops) {
    Expr left = (this->*next)();
    while (true) {
      bool matched = false;
      for (const Tok op : ops) {
        if (peek().kind == op) matched = true;
      }
      if (!matched) break;
      const Tok op = take().kind;
      Expr expr;
      expr.kind = Expr::Kind::Binary;
      expr.op = op;
      expr.kids.push_back(std::move(left));
      expr.kids.push_back((this->*next)());
      left = std::move(expr);
    }
    return left;
  }

  Expr Parser::parseUnary() {
    const Tok op = peek().kind;
    if (op == Tok::Pow) {
      /* 词法器把连续两个 `*` 收成 Pow；表达式前缀位的 `**` 是两层解引用
         （前缀幂没有左操作数，不会和二元 `a ** b` 冲突）。 */
      take();
      Expr first;
      first.kind = Expr::Kind::Unary;
      first.op = Tok::Star;
      first.prefix = true;
      first.kids.push_back(parseUnary());
      Expr outer;
      outer.kind = Expr::Kind::Unary;
      outer.op = Tok::Star;
      outer.prefix = true;
      outer.kids.push_back(std::move(first));
      return outer;
    }
    if (op == Tok::Await) {
      take();
      Expr expr;
      expr.kind = Expr::Kind::Await;
      expr.kids.push_back(parseUnary());
      return expr;
    }
    if (op == Tok::Not || op == Tok::BitNot || op == Tok::BitAnd || op == Tok::Star || op == Tok::Plus || op == Tok::Minus || op == Tok::PlusPlus || op == Tok::MinusMinus) {
      take();
      Expr expr;
      expr.kind = op == Tok::PlusPlus || op == Tok::MinusMinus ? Expr::Kind::Update : Expr::Kind::Unary;
      expr.op = op;
      expr.prefix = true;
      expr.kids.push_back(parseUnary());
      return expr;
    }
    return parsePost();
  }

  Expr Parser::parsePost() {
    Expr expr = parsePrimary();
    /* . 和 [] 同级交错：`a[0].b`、`a.b[0].c` 都是合法后缀链。 */
    for (;;) {
      if (eat(Tok::Dot)) {
        if (!check(Tok::Ident)) fail("成员缺少名字");
        std::string member = take().text;
        /* 缺口 5：泛型方法调用 obj.f[int](...)（`[` 后紧跟 `(` 才是类型实参）。 */
        if (check(Tok::LBracket) && genericCallAhead()) {
          take();
          member += typeArgsText();
        }
        if (eat(Tok::LParen)) {
          Expr call;
          call.kind = Expr::Kind::Call;
          call.integer = -4;
          call.text = member;
          call.kids.push_back(std::move(expr));
          if (!check(Tok::RParen)) {
            do {
              call.kids.push_back(parseExpr());
            } while (eat(Tok::Comma));
          }
          expect(Tok::RParen, "成员调用缺少 )");
          expr = std::move(call);
          continue;
        }
        Expr field;
        field.kind = Expr::Kind::Member;
        field.text = member;
        field.kids.push_back(std::move(expr));
        expr = std::move(field);
        continue;
      }
      if (eat(Tok::LBracket)) {
        Expr index;
        index.kind = Expr::Kind::Binary;
        index.op = Tok::LBracket;
        index.kids.push_back(std::move(expr));
        index.kids.push_back(parseExpr());
        expect(Tok::RBracket, "下标缺少 ]");
        expr = std::move(index);
        continue;
      }
      /* M-F：函数指针值的间接调用——`fptr(实参)` 的 fptr 解析成变量后在这里收；
         `table[i](实参)` / `obj.cb(实参)` / `(*p)(实参)` 也走这一支（Call + -30，kids[0] 是被调值）。 */
      if (eat(Tok::LParen)) {
        Expr call;
        call.kind = Expr::Kind::Call;
        call.integer = -30;
        call.kids.push_back(std::move(expr));
        if (!check(Tok::RParen)) {
          do {
            call.kids.push_back(parseExpr());
          } while (eat(Tok::Comma));
        }
        expect(Tok::RParen, "调用缺少 )");
        expr = std::move(call);
        continue;
      }
      break;
    }
    /* `?` 是失败传播后缀（M3）。三元的 `?` 后面一定是表达式；只有后面紧跟
       `;` `)` `]` `,` `}` `:` 或文件尾时才当传播，避免和 `a ? b : c` 混淆。 */
    if (check(Tok::Question)) {
      const Tok next = tokens_.size() > static_cast<std::size_t>(at_ + 1) ? tokens_[static_cast<std::size_t>(at_ + 1)].kind : Tok::End;
      if (next == Tok::Semi || next == Tok::RParen || next == Tok::RBracket || next == Tok::Comma
        || next == Tok::RBrace || next == Tok::Colon || next == Tok::End) {
        take();
        expr.propagates = true;
      }
    }
    if (peek().kind == Tok::PlusPlus || peek().kind == Tok::MinusMinus) {
      Expr update;
      update.kind = Expr::Kind::Update;
      update.op = take().kind;
      update.prefix = false;
      update.kids.push_back(std::move(expr));
      return update;
    }
    return expr;
  }

  Expr Parser::parseLambda(bool fails) {
    const int line = peek().line;
    expect(Tok::Lambda, "缺少 lambda");
    auto def = std::make_shared<LambdaDef>();
    def->line = line;
    def->fails = fails;
    expect(Tok::LParen, "lambda 缺少 (");
    if (!check(Tok::RParen)) {
      do {
        Param param;
        param.mode = takeParamModifier();
        const ParsedType parsed = parseType();
        param.type = parsed.kind;
        param.pointee = parsed.pointee;
        param.ptrDepth = parsed.ptrDepth;
        param.volatilePointee = parsed.volatilePointee;
        param.constPointee = parsed.constPointee;
        param.alt = parsed.alt;
        param.typeName = parsed.typeName;
        param.altName = parsed.altName;
        if (param.type == TypeKind::Void) fail("lambda 的参数不能是 void");
        if (!check(Tok::Ident)) fail("lambda 参数缺少名字");
        param.name = take().text;
        def->params.push_back(std::move(param));
      } while (eat(Tok::Comma));
    }
    expect(Tok::RParen, "lambda 缺少 )");
    expect(Tok::Colon, "lambda 缺少返回类型");
    const ParsedType ret = parseType();
    def->ret = ret.kind;
    def->retPointee = ret.pointee;
    def->retPtrDepth = ret.ptrDepth;
    def->retVolatilePointee = ret.volatilePointee;
    def->retConstPointee = ret.constPointee;
    def->retAlt = ret.alt;
    def->retName = ret.typeName;
    def->retAltName = ret.altName;
    expect(Tok::LBrace, "lambda 缺少 {");
    while (!check(Tok::RBrace) && !check(Tok::End)) def->body.push_back(parseStmt());
    expect(Tok::RBrace, "lambda 缺少 }");
    Expr expr;
    expr.kind = Expr::Kind::Lambda;
    expr.lambda = std::move(def);
    return expr;
  }

  Expr Parser::parsePrimary() {
    if (check(Tok::At)) {
      /* 方向 A：@Fails lambda(...): ret { ... }（表达式位的前缀注解只接受这个形态）。 */
      const int next = at_ + 1;
      if (next < static_cast<int>(tokens_.size()) && tokens_[static_cast<std::size_t>(next)].kind == Tok::Ident &&
          tokens_[static_cast<std::size_t>(next)].text == "Fails" &&
          next + 1 < static_cast<int>(tokens_.size()) &&
          tokens_[static_cast<std::size_t>(next + 1)].kind == Tok::Lambda) {
        take();
        take();
        return parseLambda(true);
      }
      fail("表达式位的 @ 只接受 @Fails lambda(...)");
    }
    if (check(Tok::Lambda)) return parseLambda(false);
    if (check(Tok::Int)) {
      Expr expr;
      expr.kind = Expr::Kind::LitInt;
      const Token token = take();
      expr.integer = token.integer;
      if (token.text == "L") expr.type = TypeKind::Long;
      else if (token.text == "U") expr.type = TypeKind::UInt;
      else if (token.text == "UL") expr.type = TypeKind::ULong;
      else expr.type = TypeKind::Int;
      return expr;
    }
    if (check(Tok::Float)) {
      const Token token = take();
      Expr expr;
      expr.kind = Expr::Kind::LitFloat;
      if (token.text == "F32") {
        expr.type = TypeKind::Float32;
        expr.float32Bits = obr::softfloat::parseF32Decimal(token.literal);
      } else if (token.text == "LD") {
        expr.type = TypeKind::LongDouble;
        const Float128Bits bits = obr::softfloat::parseF128Decimal(token.literal);
        expr.float128Lo = bits.lo;
        expr.float128Hi = bits.hi;
      } else {
        expr.number = token.number;
        expr.type = token.text == "D" ? TypeKind::Double : TypeKind::Float;
      }
      return expr;
    }
    if (check(Tok::True) || check(Tok::False)) {
      Expr expr;
      expr.kind = Expr::Kind::LitBool;
      expr.integer = take().kind == Tok::True ? 1 : 0;
      expr.type = TypeKind::Boolean;
      return expr;
    }
    if (check(Tok::CharLit)) {
      Expr expr;
      expr.kind = Expr::Kind::LitChar;
      expr.integer = take().integer;
      expr.type = TypeKind::Char;
      return expr;
    }
    if (check(Tok::StringLit)) {
      Expr expr;
      expr.kind = Expr::Kind::LitString;
      expr.text = take().text;
      expr.type = TypeKind::String;
      return expr;
    }
    if (eat(Tok::Null)) {
      Expr expr;
      expr.kind = Expr::Kind::LitNull;
      expr.type = TypeKind::None;
      return expr;
    }
    if (eat(Tok::Undefined)) {
      Expr expr;
      expr.kind = Expr::Kind::LitUndefined;
      expr.type = TypeKind::Undefined;
      return expr;
    }
    if (eat(Tok::New)) {
      if (check(Tok::Ident) && collectionWord(peek().text)) {
        const int next = at_ + 1;
        if (next < static_cast<int>(tokens_.size()) && tokens_[static_cast<std::size_t>(next)].kind == Tok::LBracket) {
          const ParsedType parsed = parseType();
          Expr expr;
          expr.kind = Expr::Kind::New;
          expr.integer = -6;
          expr.type = parsed.kind;
          expr.pointee = parsed.pointee;
          expr.ptrDepth = parsed.ptrDepth;
          expr.volatilePointee = parsed.volatilePointee;
          expr.constPointee = parsed.constPointee;
          expr.alt = parsed.alt;
          expr.typeName = parsed.typeName;
          expr.altName = parsed.altName;
          expect(Tok::LParen, "new 缺少 (");
          if (!check(Tok::RParen)) {
            do {
              expr.kids.push_back(parseExpr());
            } while (eat(Tok::Comma));
          }
          expect(Tok::RParen, "new 缺少 )");
          return expr;
        }
      }
      if (!check(Tok::Ident)) fail("new 缺少类名");
      Expr expr;
      expr.kind = Expr::Kind::New;
      expr.text = qualified();
      /* M5：泛型实例化 new Name[T, ...](...)。 */
      if (check(Tok::LBracket)) {
        take();
        expr.text += typeArgsText();
      }
      expect(Tok::LParen, "new 缺少 (");
      if (!check(Tok::RParen)) {
        do {
          expr.kids.push_back(parseExpr());
        } while (eat(Tok::Comma));
      }
      expect(Tok::RParen, "new 缺少 )");
      return expr;
    }
    /* M-A：sizeof(T) / alignof(T) / offsetof(T, 字段名) 编译期内建（解析期特判）。
       形态是 Call + 负标记（-8 = sizeof/alignof，-9 = offsetof），类型实参存在
       type/pointee/alt/typeName/altName 五元组里，offsetof 的字段名存在 labels[0]；
       Sema 期直接折成 LitInt，不新增 AST 节点。 */
    if (layoutBuiltinAhead()) return parseLayoutBuiltin();
    /* 批次 3A：Option[T]::Some(v) / Option[T]::None / Result[T,E]::Ok(v) / Result[T,E]::Err(e)
       以及 some(v)/none[T]()/ok[T,E](v)/err[T,E](e) 都收成 AggregateInit。 */
    if (variantCtorAhead()) {
      const ParsedType parsed = parseType();
      expect(Tok::Scope, "变体构造缺少 ::");
      if (!check(Tok::Ident)) fail("变体构造缺少变体名");
      Expr expr;
      expr.kind = Expr::Kind::AggregateInit;
      expr.text = take().text;
      expr.type = parsed.kind;
      expr.pointee = parsed.pointee;
      expr.ptrDepth = parsed.ptrDepth;
      expr.volatilePointee = parsed.volatilePointee;
      expr.constPointee = parsed.constPointee;
      expr.alt = parsed.alt;
      expr.typeName = parsed.typeName;
      expr.altName = parsed.altName;
      if (eat(Tok::LParen)) {
        if (!check(Tok::RParen)) {
          do {
            expr.kids.push_back(parseExpr());
          } while (eat(Tok::Comma));
        }
        expect(Tok::RParen, "变体构造缺少 )");
      }
      return expr;
    }
    if (builtinTypeCtorAhead()) return parseBuiltinTypeCtor();
    if (check(Tok::Ident)) {
      const std::string name = qualified();
      if (eat(Tok::LBrace)) {
        Expr expr;
        expr.kind = Expr::Kind::StructLiteral;
        expr.text = name;
        if (!check(Tok::RBrace)) {
          do {
            if (!check(Tok::Ident)) fail("结构体字面量缺少字段名");
            expr.labels.push_back(take().text);
            expect(Tok::Assign, "结构体字面量字段缺少 =");
            expr.kids.push_back(parseExpr());
          } while (eat(Tok::Comma));
        }
        expect(Tok::RBrace, "结构体字面量缺少 }");
        return expr;
      }
      /* M-B：span[T](地址, 个数) 是切片构造（Call + 负标记 -10，两字值类型零分配）。
         只认裸「span[」形态；`obr::text::span(...)`、`obr::ui::span(...)` 等调用保持现状。 */
      if (name == "span" && check(Tok::LBracket) && genericCallAhead()) {
        const ParsedType parsed = parseSpan();
        Expr expr;
        expr.kind = Expr::Kind::Call;
        expr.op = Tok::End;
        expr.integer = -10;
        expr.type = parsed.kind;
        expr.pointee = parsed.pointee;
        expr.ptrDepth = parsed.ptrDepth;
        expr.volatilePointee = parsed.volatilePointee;
        expr.constPointee = parsed.constPointee;
        expr.alt = parsed.alt;
        expr.typeName = parsed.typeName;
        expr.altName = parsed.altName;
        expect(Tok::LParen, "span 构造缺少 (");
        if (!check(Tok::RParen)) {
          do {
            expr.kids.push_back(parseExpr());
          } while (eat(Tok::Comma));
        }
        expect(Tok::RParen, "span 构造缺少 )");
        return expr;
      }
      if (check(Tok::LBracket) && genericCallAhead()) {
        /* M5：泛型调用 f[T, ...](...)。 */
        take();
        const std::string args = typeArgsText();
        expect(Tok::LParen, "泛型调用缺少 (");
        Expr expr;
        expr.kind = Expr::Kind::Call;
        expr.text = name + args;
        if (!check(Tok::RParen)) {
          do {
            expr.kids.push_back(parseExpr());
          } while (eat(Tok::Comma));
        }
        expect(Tok::RParen, "调用缺少 )");
        return expr;
      }
      if (eat(Tok::LParen)) {
        Expr expr;
        expr.kind = Expr::Kind::Call;
        expr.text = name;
        if (!check(Tok::RParen)) {
          do {
            expr.kids.push_back(parseExpr());
          } while (eat(Tok::Comma));
        }
        expect(Tok::RParen, "调用缺少 )");
        return expr;
      }
      Expr expr;
      expr.kind = Expr::Kind::Name;
      expr.text = name;
      return expr;
    }
    if (eat(Tok::LParen)) {
      if (looksLikePointerCast() || looksLikeScalarCast() || looksLikeNamedCast() || looksLikeParametricCast()) {
        const ParsedType parsed = parseType();
        expect(Tok::RParen, "转换缺少 )");
        Expr expr;
        expr.kind = Expr::Kind::Cast;
        expr.type = parsed.kind;
        expr.pointee = parsed.pointee;
        expr.ptrDepth = parsed.ptrDepth;
        expr.volatilePointee = parsed.volatilePointee;
        expr.constPointee = parsed.constPointee;
        expr.typeName = parsed.typeName;
        expr.kids.push_back(parseUnary());
        return expr;
      }
      Expr expr = parseExpr();
      if (eat(Tok::Comma)) {
        Expr tuple;
        tuple.kind = Expr::Kind::AggregateInit;
        tuple.kids.push_back(std::move(expr));
        if (check(Tok::RParen)) fail("元组字面量缺少元素");
        do {
          if (check(Tok::RParen)) fail("元组字面量缺少元素");
          tuple.kids.push_back(parseExpr());
        } while (eat(Tok::Comma));
        expect(Tok::RParen, "元组字面量缺少 )");
        return tuple;
      }
      expect(Tok::RParen, "表达式缺少 )");
      return expr;
    }
    fail("表达式不完整");
  }

  Expr Parser::parseBuiltinTypeCtor() {
    const std::string word = take().text;
    ParsedType parsed;
    if (word == "fixed") parsed = parseFixedType();
    else if (word == "vector") parsed = parseVectorType();
    else parsed = parseSynthetic("complex");
    const std::string desc = describe(parsed);
    Expr expr;
    expr.kind = Expr::Kind::Call;
    expr.integer = 0;
    expr.text = desc;
    if (eat(Tok::Scope)) {
      if (!check(Tok::Ident)) fail("类型构造缺少方法名");
      const std::string method = take().text;
      expr.text = desc + "::" + method;
    }
    expect(Tok::LParen, "类型构造缺少 (");
    if (!check(Tok::RParen)) {
      do {
        expr.kids.push_back(parseExpr());
      } while (eat(Tok::Comma));
    }
    expect(Tok::RParen, "类型构造缺少 )");
    return expr;
  }

  bool Parser::layoutBuiltinAhead() const {
    if (!check(Tok::Ident)) return false;
    const std::string& word = peek().text;
    if (word != "sizeof" && word != "alignof" && word != "offsetof") return false;
    const int next = at_ + 1;
    return next < static_cast<int>(tokens_.size()) && tokens_[static_cast<std::size_t>(next)].kind == Tok::LParen;
  }

  Expr Parser::parseLayoutBuiltin() {
    const std::string name = take().text;
    expect(Tok::LParen, name + " 缺少 (");
    const ParsedType parsed = parseType();
    Expr expr;
    expr.kind = Expr::Kind::Call;
    expr.op = Tok::End;
    expr.integer = name == "offsetof" ? -9 : -8;
    expr.text = name;
    expr.type = parsed.kind;
    expr.pointee = parsed.pointee;
    expr.ptrDepth = parsed.ptrDepth;
    expr.volatilePointee = parsed.volatilePointee;
    expr.constPointee = parsed.constPointee;
    expr.alt = parsed.alt;
    expr.typeName = parsed.typeName;
    expr.altName = parsed.altName;
    if (name == "offsetof") {
      expect(Tok::Comma, "offsetof 要写成 offsetof(类型, 字段名)");
      if (!check(Tok::Ident)) fail("offsetof 缺少字段名");
      expr.labels.push_back(take().text);
    }
    expect(Tok::RParen, name + " 缺少 )");
    return expr;
  }

}  // namespace parse
}  // namespace obr
