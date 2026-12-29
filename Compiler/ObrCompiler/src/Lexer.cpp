#include "Lexer.hpp"

#include "Diagnostic.hpp"
#include "Utf8.hpp"

#include <cctype>
#include <utility>

namespace obr {
namespace {

bool identStart(char unit) { return std::isalpha(static_cast<unsigned char>(unit)) || unit == '_'; }

bool identPart(char unit) {
  return std::isalnum(static_cast<unsigned char>(unit)) || unit == '_';
}

Tok keyword(const std::string& text) {
  if (text == "if") return Tok::If;
  if (text == "else") return Tok::Else;
  if (text == "switch") return Tok::Switch;
  if (text == "case") return Tok::Case;
  if (text == "default") return Tok::Default;
  if (text == "fallthrough") return Tok::Fallthrough;
  if (text == "while") return Tok::While;
  if (text == "for") return Tok::For;
  if (text == "class") return Tok::Class;
  if (text == "interface") return Tok::Interface;
  if (text == "implements") return Tok::Implements;
  if (text == "struct") return Tok::Struct;
  if (text == "union") return Tok::Union;
  if (text == "enum") return Tok::Enum;
  if (text == "new") return Tok::New;
  if (text == "async") return Tok::Async;
  if (text == "await") return Tok::Await;
  if (text == "try") return Tok::Try;
  if (text == "catch") return Tok::Catch;
  if (text == "throw") return Tok::Throw;
  /* M-F：`fn(参数): 返回` 是函数指针类型（值 = 裸 64 位代码地址）。 */
  if (text == "fn") return Tok::Fn;
  /* 方向 A：`closure(参数): 返回` 两字闭包类型；`@Fails lambda(...)` 表达式。 */
  if (text == "closure") return Tok::Closure;
  if (text == "lambda") return Tok::Lambda;
  /* M-H：defer / assert / panic 进关键字表（资源清理与不可恢复停机的显式入口）。 */
  if (text == "defer") return Tok::Defer;
  if (text == "assert") return Tok::Assert;
  if (text == "panic") return Tok::Panic;
  if (text == "break") return Tok::Break;
  if (text == "continue") return Tok::Continue;
  if (text == "return") return Tok::Return;
  if (text == "goto") return Tok::Goto;
  if (text == "deRfun") return Tok::DeRfun;
  if (text == "import") return Tok::Import;
  if (text == "export") return Tok::Export;
  if (text == "namespace") return Tok::Namespace;
  if (text == "using") return Tok::Using;
  if (text == "static") return Tok::Static;
  if (text == "public") return Tok::Public;
  if (text == "private") return Tok::Private;
  if (text == "var") return Tok::Var;
  if (text == "const") return Tok::Const;
  if (text == "null") return Tok::Null;
  if (text == "undefined") return Tok::Undefined;
  if (text == "true") return Tok::True;
  if (text == "false") return Tok::False;
  return Tok::Ident;
}

char escape(char unit) {
  if (unit == 'n') return '\n';
  if (unit == 't') return '\t';
  if (unit == 'r') return '\r';
  if (unit == '0') return '\0';
  if (unit == '\\' || unit == '\'' || unit == '"') return unit;
  fail(std::string("未知转义 \\") + unit);
}

}  // namespace

// 各扫描任务域的实现在本文件后部（lex 拆分），这里先给声明。
static void lexLineDirective(const std::string& source, std::size_t& index, int& line, std::vector<Token>& tokens);
static void lexStringLit(const std::string& source, std::size_t& index, int& line, std::vector<Token>& tokens);
static void lexCharLit(const std::string& source, std::size_t& index, int& line, std::vector<Token>& tokens);
static void lexDecimal(const std::string& source, std::size_t& index, int& line, std::vector<Token>& tokens);
static void lexZap(const std::string& source, std::size_t& index, int& line, std::vector<Token>& tokens);

std::vector<Token> lex(const std::string& source) {
  std::vector<Token> tokens;
  std::size_t index = 0;
  int line = 1;
  auto push = [&](Token token) {
    if (token.line <= 0) token.line = line;
    tokens.push_back(std::move(token));
  };
  while (index < source.size()) {
    const char unit = source[index];
    if (unit == ' ' || unit == '\t' || unit == '\r' || unit == '\n') {
      if (unit == '\n') line += 1;
      index += 1;
      continue;
    }
    if (unit == '#') {
      lexLineDirective(source, index, line, tokens);
      continue;
    }
    if (unit == '/' && index + 1 < source.size() && source[index + 1] == '/') {
      while (index < source.size() && source[index] != '\n') index += 1;
      continue;
    }
    if (unit == '/' && index + 1 < source.size() && source[index + 1] == '*') {
      index += 2;
      bool closed = false;
      while (index + 1 < source.size()) {
        if (source[index] == '*' && source[index + 1] == '/') {
          index += 2;
          closed = true;
          break;
        }
        if (source[index] == '\n') line += 1;
        index += 1;
      }
      if (!closed) fail("注释没有结束");
      continue;
    }
    if (unit == '"') {
      lexStringLit(source, index, line, tokens);
      continue;
    }
    if (unit == '\'') {
      lexCharLit(source, index, line, tokens);
      continue;
    }
    if (unit == '0' && index + 1 < source.size() && (source[index + 1] == 'x' || source[index + 1] == 'X')) {
      index += 2;
      const std::size_t begin = index;
      while (index < source.size() && std::isxdigit(static_cast<unsigned char>(source[index]))) index += 1;
      if (index == begin) fail("0x 后面没有十六进制数字");
      const std::string digits = source.substr(begin, index - begin);
      std::string suffix;
      while (index < source.size() && std::isalpha(static_cast<unsigned char>(source[index]))) {
        suffix.push_back(source[index]);
        index += 1;
      }
      Token token;
      token.kind = Tok::Int;
      unsigned __int128 value = 0;
      for (char digit : digits) {
        unsigned int part = 0;
        if (digit >= '0' && digit <= '9') part = static_cast<unsigned int>(digit - '0');
        else if (digit >= 'a' && digit <= 'f') part = static_cast<unsigned int>(digit - 'a' + 10);
        else part = static_cast<unsigned int>(digit - 'A' + 10);
        value = value * 16 + part;
        if (value > 0xffffffffffffffffULL) fail("line " + std::to_string(line) + ": 整数字面量超出 64 位范围");
      }
      for (char& ch : suffix) ch = static_cast<char>(std::toupper(static_cast<unsigned char>(ch)));
      if (suffix.empty()) {
        token.text = value <= 2147483647ULL ? "" : (value <= 9223372036854775807ULL ? "L" : "UL");
      } else if (suffix == "L") {
        if (value > 9223372036854775807ULL) fail("line " + std::to_string(line) + ": L 字面量超出 long 范围");
        token.text = "L";
      } else if (suffix == "U") {
        if (value > 4294967295ULL) fail("line " + std::to_string(line) + ": U 字面量超出 uint 范围");
        token.text = "U";
      } else if (suffix == "UL" || suffix == "LU" || suffix == "ULL") {
        token.text = "UL";
      } else {
        fail("line " + std::to_string(line) + ": 未知整数字面量后缀 " + suffix);
      }
      token.integer = static_cast<long long>(static_cast<unsigned long long>(value));
      push(token);
      continue;
    }
    if (std::isdigit(static_cast<unsigned char>(unit))) {
      lexDecimal(source, index, line, tokens);
      continue;
    }
    if (source.compare(index, 7, "__zap__") == 0 && (index + 7 >= source.size() || !identPart(source[index + 7]))) {
      lexZap(source, index, line, tokens);
      continue;
    }
    if (identStart(unit)) {
      std::size_t end = index + 1;
      while (end < source.size() && identPart(source[end])) end += 1;
      Token token;
      token.text = source.substr(index, end - index);
      token.kind = keyword(token.text);
      push(token);
      index = end;
      continue;
    }
    Token token;
    const char next = index + 1 < source.size() ? source[index + 1] : 0;
    const char third = index + 2 < source.size() ? source[index + 2] : 0;
    auto take = [&](Tok kind, int width) {
      token.kind = kind;
      index += static_cast<std::size_t>(width);
    };
    if (unit == '*' && next == '*') take(Tok::Pow, 2);
    else if (unit == '+' && next == '+') take(Tok::PlusPlus, 2);
    else if (unit == '-' && next == '-') take(Tok::MinusMinus, 2);
    else if (unit == '+' && next == '=') take(Tok::PlusEq, 2);
    else if (unit == '-' && next == '=') take(Tok::MinusEq, 2);
    else if (unit == '*' && next == '=') take(Tok::StarEq, 2);
    else if (unit == '/' && next == '=') take(Tok::SlashEq, 2);
    else if (unit == '%' && next == '=') take(Tok::PercentEq, 2);
    else if (unit == '=' && next == '=') take(Tok::Eq, 2);
    else if (unit == '!' && next == '=') take(Tok::Ne, 2);
    else if (unit == '<' && next == '<' ) take(Tok::Shl, 2);
    else if (unit == '>' && next == '>' && third == '>') take(Tok::UShr, 3);
    else if (unit == '>' && next == '>') take(Tok::Shr, 2);
    else if (unit == '<' && next == '=') take(Tok::Le, 2);
    else if (unit == '>' && next == '=') take(Tok::Ge, 2);
    else if (unit == '&' && next == '&') take(Tok::And, 2);
    else if (unit == '|' && next == '|') take(Tok::Or, 2);
    else if (unit == '+') take(Tok::Plus, 1);
    else if (unit == '-') take(Tok::Minus, 1);
    else if (unit == '*') take(Tok::Star, 1);
    else if (unit == '/') take(Tok::Slash, 1);
    else if (unit == '%') take(Tok::Percent, 1);
    else if (unit == '!') take(Tok::Not, 1);
    else if (unit == '~') take(Tok::BitNot, 1);
    else if (unit == '<') take(Tok::Lt, 1);
    else if (unit == '>') take(Tok::Gt, 1);
    else if (unit == '&') take(Tok::BitAnd, 1);
    else if (unit == '|') take(Tok::BitOr, 1);
    else if (unit == '^') take(Tok::BitXor, 1);
    else if (unit == '=') take(Tok::Assign, 1);
    else if (unit == '?') take(Tok::Question, 1);
    else if (unit == '[') take(Tok::LBracket, 1);
    else if (unit == ']') take(Tok::RBracket, 1);
    else if (unit == '(') take(Tok::LParen, 1);
    else if (unit == ')') take(Tok::RParen, 1);
    else if (unit == '{') take(Tok::LBrace, 1);
    else if (unit == '}') take(Tok::RBrace, 1);
    else if (unit == ',') take(Tok::Comma, 1);
    else if (unit == ':' && next == ':') take(Tok::Scope, 2);
    else if (unit == ':') take(Tok::Colon, 1);
    else if (unit == ';') take(Tok::Semi, 1);
    else if (unit == '.') take(Tok::Dot, 1);
    else if (unit == '@') take(Tok::At, 1);
    else fail(std::string("无法识别的字符 ") + unit);
    push(token);
  }
  push(Token{});
  return tokens;
}

namespace {

void pushToken(std::vector<Token>& tokens, int line, Token token) {
  if (token.line <= 0) token.line = line;
  tokens.push_back(std::move(token));
}

}  // namespace

static void lexLineDirective(const std::string& source, std::size_t& index, int& line, std::vector<Token>& tokens) {
      std::size_t end = index;
      while (end < source.size() && source[end] != '\n') end += 1;
      const std::string raw = source.substr(index, end - index);
      const std::string directive = !raw.empty() && raw.back() == '\r' ? raw.substr(0, raw.size() - 1) : raw;
      if (directive.rfind("#VERSION", 0) == 0) {
        Token token;
        token.kind = Tok::Version;
        token.text = directive;
        pushToken(tokens, line, token);
      } else if (directive.rfind("#LINK", 0) == 0) {
        Token token;
        token.kind = Tok::Link;
        token.text = directive;
        pushToken(tokens, line, token);
      } else if (directive.rfind("#DYN", 0) == 0) {
        Token token;
        token.kind = Tok::Dyn;
        token.text = directive;
        pushToken(tokens, line, token);
      } else {
        fail("这一版编译器还不接受 " + directive);
      }
      index = end;
      return;
    }

static void lexStringLit(const std::string& source, std::size_t& index, int& line, std::vector<Token>& tokens) {
      const int at = line;
      index += 1;
      std::string value;
      while (index < source.size() && source[index] != '"') {
        if (source[index] == '\n') line += 1;
        if (source[index] == '\\') {
          index += 1;
          if (index >= source.size()) fail("字符串没有结束");
          if (source[index] == '\n') line += 1;
          value.push_back(escape(source[index]));
        } else {
          value.push_back(source[index]);
        }
        index += 1;
      }
      if (index >= source.size() || source[index] != '"') fail("字符串没有结束");
      index += 1;
      Token token;
      token.kind = Tok::StringLit;
      token.text = value;
      token.line = at;
      pushToken(tokens, line, token);
      return;
    }

static void lexCharLit(const std::string& source, std::size_t& index, int& line, std::vector<Token>& tokens) {
      index += 1;
      if (index >= source.size()) fail("字符字面量没有结束");
      long long value = 0;
      if (source[index] == '\'') {
        value = 0;
        index += 1;
      } else if (source[index] == '\\') {
        index += 1;
        if (index >= source.size()) fail("字符字面量没有结束");
        value = static_cast<unsigned char>(escape(source[index]));
        index += 1;
        if (index >= source.size() || source[index] != '\'') fail("字符字面量必须恰好一个字符");
        index += 1;
      } else {
        const Utf8Step step = takeUtf8(source, index);
        if (!step.ok) fail("字符字面量不是合法的 UTF-8");
        value = step.scalar;
        index = step.next;
        if (index >= source.size() || source[index] != '\'') fail("字符字面量必须恰好一个字符");
        index += 1;
      }
      Token token;
      token.kind = Tok::CharLit;
      token.integer = value;
      pushToken(tokens, line, token);
      return;
    }

static void lexDecimal(const std::string& source, std::size_t& index, int& line, std::vector<Token>& tokens) {
      std::size_t end = index;
      while (end < source.size() && std::isdigit(static_cast<unsigned char>(source[end]))) end += 1;
      bool fractional = false;
      if (end < source.size() && source[end] == '.') {
        fractional = true;
        end += 1;
        if (end >= source.size() || !std::isdigit(static_cast<unsigned char>(source[end]))) fail("小数点后面没有数字");
        while (end < source.size() && std::isdigit(static_cast<unsigned char>(source[end]))) end += 1;
      }
      if (end < source.size() && (source[end] == 'e' || source[end] == 'E')) {
        std::size_t exponent = end + 1;
        if (exponent < source.size() && (source[exponent] == '+' || source[exponent] == '-')) exponent += 1;
        if (exponent < source.size() && std::isdigit(static_cast<unsigned char>(source[exponent]))) {
          end = exponent + 1;
          while (end < source.size() && std::isdigit(static_cast<unsigned char>(source[end]))) end += 1;
          fractional = true;
        }
      }
      std::string suffix;
      while (end < source.size() && std::isalnum(static_cast<unsigned char>(source[end]))) {
        suffix.push_back(source[end]);
        end += 1;
      }
      const std::string digits = source.substr(index, end - index - suffix.size());
      const std::string text = source.substr(index, end - index);
      std::string upperSuffix = suffix;
      for (char& ch : upperSuffix) ch = static_cast<char>(std::toupper(static_cast<unsigned char>(ch)));
      const bool newFloatSuffix = upperSuffix == "F32" || upperSuffix == "LD";
      Token token;
      token.text = text;
      if (fractional || newFloatSuffix || (!suffix.empty() && (upperSuffix == "F" || upperSuffix == "D"))) {
        token.kind = Tok::Float;
        token.literal = digits;
        if (upperSuffix == "LD") {
          token.text = "LD";
        } else if (upperSuffix == "F32") {
          token.text = "F32";
        } else {
          token.number = std::stod(digits);
          if (!suffix.empty()) {
            const char marker = suffix.size() > 1 ? suffix[1] : suffix[0];
            if (marker == 'D' || marker == 'd') token.text = "D";
            else token.text = "F";
          } else {
            token.text = "F";
          }
        }
      } else {
        token.kind = Tok::Int;
        unsigned __int128 value = 0;
        for (char digit : digits) {
          if (digit < '0' || digit > '9') fail("line " + std::to_string(line) + ": 整数字面量不合法 " + digits);
          value = value * 10 + static_cast<unsigned int>(digit - '0');
          if (value > 0xffffffffffffffffULL) fail("line " + std::to_string(line) + ": 整数字面量超出 64 位范围");
        }
        for (char& ch : suffix) ch = static_cast<char>(std::toupper(static_cast<unsigned char>(ch)));
        if (suffix.empty()) {
          token.text = value <= 2147483647ULL ? "" : (value <= 9223372036854775807ULL ? "L" : "UL");
        } else if (suffix == "L") {
          if (value > 9223372036854775807ULL) fail("line " + std::to_string(line) + ": L 字面量超出 long 范围");
          token.text = "L";
        } else if (suffix == "U") {
          if (value > 4294967295ULL) fail("line " + std::to_string(line) + ": U 字面量超出 uint 范围");
          token.text = "U";
        } else if (suffix == "UL" || suffix == "LU" || suffix == "ULL") {
          token.text = "UL";
        } else {
          fail("line " + std::to_string(line) + ": 未知整数字面量后缀 " + suffix);
        }
        token.integer = static_cast<long long>(static_cast<unsigned long long>(value));
      }
      pushToken(tokens, line, token);
      index = end;
      return;
    }

static void lexZap(const std::string& source, std::size_t& index, int& line, std::vector<Token>& tokens) {
      index += 7;
      while (index < source.size() && (source[index] == ' ' || source[index] == '\t' || source[index] == '\n' || source[index] == '\r')) {
        if (source[index] == '\n') line += 1;
        index += 1;
      }
      if (index >= source.size() || source[index] != '{') fail("__zap__ 后面必须是 {");
      index += 1;
      if (index < source.size() && source[index] == '\r') index += 1;
      if (index < source.size() && source[index] == '\n') {
        line += 1;
        index += 1;
      }
      /* 第一行正文的行号。对照表用它，记号文本仍是原来的各行。 */
      const int bodyLine = line;
      std::string body;
      while (index < source.size()) {
        std::size_t end = index;
        while (end < source.size() && source[end] != '\n') end += 1;
        std::string row = source.substr(index, end - index);
        if (!row.empty() && row.back() == '\r') row.pop_back();
        std::size_t trim = 0;
        while (trim < row.size() && (row[trim] == ' ' || row[trim] == '\t')) trim += 1;
        const bool closed = row.substr(trim) == "}";
        if (end < source.size() && source[end] == '\n') line += 1;
        index = end < source.size() ? end + 1 : end;
        if (closed) break;
        body += row;
        body.push_back('\n');
      }
      Token token;
      token.kind = Tok::Zap;
      token.text = body;
      token.line = bodyLine;
      pushToken(tokens, line, token);
      return;
    }

}  // namespace obr
