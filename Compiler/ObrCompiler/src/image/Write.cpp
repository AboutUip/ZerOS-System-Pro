#include "Write.hpp"

#include "../Diagnostic.hpp"
#include "../codegen/Layout.hpp"
#include "NativeImage.hpp"

#include <cstdint>
#include <fstream>
#include <map>
#include <sstream>
#include <string>
#include <utility>
#include <vector>

namespace obr {
namespace {

constexpr uint8_t kMagic0 = 0x5a;
constexpr uint8_t kMagic1 = 0x50;
constexpr uint8_t kMagic2 = 0x42;
constexpr uint8_t kMagic3 = 0x31;

/* ZPB1 链接目录统一门槛：导出、导入、重定位各不超过 65536 项。 */
constexpr std::size_t kLinkDirectoryMax = 65536;

struct NamedCode {
  const char* name;
  uint16_t code;
  int registers;
};

const NamedCode kNamed[] = {
    {"halt", 1, 0},
    {"gpu.present", 2, 0},
    {"gpu.compose", 3, 0},
    {"gpu.drop", 4, 1},
    {"gpu.hertz", 5, 1},
    {"gpu.clear", 6, 1},
    {"mem.hertz", 7, 1},
    {"jmp", 8, 1},
    {"ret", 9, 1},
    {"gpu.glyph", 10, 2},
    {"gpu.metric", 11, 2},
    {"gpu.load", 12, 2},
    {"gpu.store", 13, 2},
    {"mem.metric", 14, 2},
    {"hertz", 15, 2},
    {"not", 16, 2},
    {"itof", 17, 2},
    {"inbox", 18, 2},
    {"port.state", 19, 2},
    {"port.char", 20, 3},
    {"xchg", 21, 3},
    {"gpu.plot", 22, 3},
    {"gpu.align", 23, 3},
    {"gpu.paint", 24, 3},
    {"add", 25, 3},
    {"eq", 26, 3},
    {"sub", 27, 3},
    {"udiv", 28, 3},
    {"umod", 29, 3},
    {"mul", 30, 3},
    {"div", 31, 3},
    {"mod", 32, 3},
    {"and", 33, 3},
    {"or", 34, 3},
    {"xor", 35, 3},
    {"shl", 36, 3},
    {"shr", 37, 3},
    {"fadd", 38, 3},
    {"fsub", 39, 3},
    {"fmul", 40, 3},
    {"fdiv", 41, 3},
    {"fpow", 42, 3},
    {"fmod", 43, 3},
    {"lt", 44, 3},
    {"le", 45, 3},
    {"gt", 46, 3},
    {"ge", 47, 3},
    {"feq", 48, 3},
    {"metric", 49, 4},
    {"query", 50, 4},
    {"port.byte", 51, 4},
    {"gpu.character", 52, 5},
    {"gpu.text", 53, 6},
    {"gpu.accel", 54, 6},
    {"gpu.box", 55, 7},
    {"install", 65, 3},
    {"admit", 84, 3},
    {"schedule", 66, 1},
    {"slice", 67, 1},
    {"pass", 68, 2},
    {"tag", 86, 2},
    {"pass.task", 87, 3},
    {"take", 69, 2},
    {"svc", 70, 2},
    {"bound", 71, 3},
    {"gate", 72, 0},
    {"release", 73, 1},
    {"yield", 74, 0},
    {"dwell", 81, 1},
    {"mmap", 82, 4},
    {"munmap", 83, 2},
    {"core", 75, 1},
    {"fill", 76, 4},
    {"move", 94, 4},
    {"prod", 95, 5},
    {"mac", 96, 5},
    {"wxor", 97, 4},
    {"spread", 98, 6},
    {"repeat", 99, 4},
    {"span", 100, 5},
    {"scan", 101, 5},
    {"gpu.scale", 102, 2},
    {"scanv", 103, 5},
    {"compare", 104, 4},
    {"sum16", 105, 4},
    {"carry", 77, 6},
    {"offer", 85, 6},
    {"capture", 78, 2},
    {"restore", 79, 2},
    {"attach", 80, 4},
    {"trap.return", 88, 1},
    {"trap.arm", 89, 2},
    {"trap.disarm", 90, 0},
    {"ap.boot", 91, 2},
};

struct MemoryName {
  const char* name;
  uint8_t opcode;
};

const MemoryName kLoad[] = {
    {"load.bit", 1}, {"load.octet", 3}, {"load.16", 5}, {"load.32", 7},
    {"load.64", 9},  {"load.f32", 11},   {"load.f64", 13},
};
const MemoryName kStore[] = {
    {"store.bit", 2}, {"store.octet", 4}, {"store.16", 6}, {"store.32", 8},
    {"store.64", 10}, {"store.f32", 12},  {"store.f64", 14},
};
const MemoryName kLdi[] = {
    {"ldi.octet", 3}, {"ldi.16", 5}, {"ldi.32", 7}, {"ldi.64", 9}, {"ldi.f32", 11}, {"ldi.f64", 13},
    /* M-D：vld./vst. 是 volatile 访问的未登记助记符面——编码与 ldi./sti. 逐位相同
       （同一类指令的别名），Peephole 不认识它们，危险优化对 volatile 全屏蔽。 */
    {"vld.octet", 3}, {"vld.16", 5}, {"vld.32", 7}, {"vld.64", 9}, {"vld.f32", 11}, {"vld.f64", 13},
};
const MemoryName kSti[] = {
    {"sti.octet", 4}, {"sti.16", 6}, {"sti.32", 8}, {"sti.64", 10}, {"sti.f32", 12}, {"sti.f64", 14},
    {"vst.octet", 4}, {"vst.16", 6}, {"vst.32", 8}, {"vst.64", 10}, {"vst.f32", 12}, {"vst.f64", 14},
};

void appendByte(std::vector<uint8_t>& out, uint8_t value) { out.push_back(value); }

void append16(std::vector<uint8_t>& out, uint16_t value) {
  out.push_back(static_cast<uint8_t>(value & 0xff));
  out.push_back(static_cast<uint8_t>((value >> 8) & 0xff));
}

void append32(std::vector<uint8_t>& out, uint32_t value) {
  for (int shift = 0; shift < 32; shift += 8) {
    out.push_back(static_cast<uint8_t>((value >> shift) & 0xff));
  }
}

void append64(std::vector<uint8_t>& out, uint64_t value) {
  for (int shift = 0; shift < 64; shift += 8) {
    out.push_back(static_cast<uint8_t>((value >> shift) & 0xff));
  }
}

void appendImmediate(std::vector<uint8_t>& out, bool wide, uint64_t bits) {
  out.push_back(wide ? 1 : 0);
  for (int shift = 0; shift < 64; shift += 8) {
    out.push_back(static_cast<uint8_t>((bits >> shift) & 0xff));
  }
}

std::vector<std::string> splitLines(const std::string& text) {
  std::vector<std::string> lines;
  std::string current;
  for (char item : text) {
    if (item == '\n') {
      if (!current.empty() && current.back() == '\r') current.pop_back();
      lines.push_back(current);
      current.clear();
    } else {
      current.push_back(item);
    }
  }
  if (!current.empty() && current.back() == '\r') current.pop_back();
  if (!current.empty()) lines.push_back(current);
  return lines;
}

std::string trim(const std::string& text) {
  std::size_t begin = 0;
  while (begin < text.size() && (text[begin] == ' ' || text[begin] == '\t')) begin += 1;
  std::size_t end = text.size();
  while (end > begin && (text[end - 1] == ' ' || text[end - 1] == '\t')) end -= 1;
  return text.substr(begin, end - begin);
}

std::vector<std::string> tokensOf(const std::string& line) {
  std::vector<std::string> parts;
  std::string current;
  for (char item : line) {
    if (item == ' ' || item == '\t' || item == ',') {
      if (!current.empty()) {
        parts.push_back(current);
        current.clear();
      }
    } else {
      current.push_back(item);
    }
  }
  if (!current.empty()) parts.push_back(current);
  return parts;
}

bool isLabel(const std::string& line) {
  if (line.size() < 2 || line.back() != ':') return false;
  const auto mark = [](char item, bool first) {
    const bool digit = item >= '0' && item <= '9';
    const bool alpha = (item >= 'A' && item <= 'Z') || (item >= 'a' && item <= 'z') || item == '_';
    return first ? alpha : digit || alpha;
  };
  if (!mark(line[0], true)) return false;
  for (std::size_t index = 1; index + 1 < line.size(); index += 1) {
    if (!mark(line[index], false)) return false;
  }
  return true;
}

bool isRegisterToken(const std::string& token) {
  return token.size() == 2 && token[0] == 'r' && token[1] >= '0' && token[1] <= '7';
}

bool isNumberToken(const std::string& token) {
  std::size_t start = 0;
  if (!token.empty() && token[0] == '-') start = 1;
  if (token.size() >= start + 3 && token[start] == '0' && (token[start + 1] == 'x' || token[start + 1] == 'X')) {
    for (std::size_t index = start + 2; index < token.size(); index += 1) {
      const char item = token[index];
      const bool digit = item >= '0' && item <= '9';
      const bool lower = item >= 'a' && item <= 'f';
      const bool upper = item >= 'A' && item <= 'F';
      if (!digit && !lower && !upper) return false;
    }
    return token.size() > start + 2;
  }
  if (token.size() <= start) return false;
  for (std::size_t index = start; index < token.size(); index += 1) {
    if (token[index] < '0' || token[index] > '9') return false;
  }
  return true;
}

bool parseUnsigned(const std::string& token, uint64_t& value) {
  if (token.empty()) return false;
  int base = 10;
  std::size_t index = 0;
  if (token.size() > 2 && token[0] == '0' && (token[1] == 'x' || token[1] == 'X')) {
    base = 16;
    index = 2;
  }
  if (index >= token.size()) return false;
  value = 0;
  for (; index < token.size(); index += 1) {
    const char item = token[index];
    int digit = -1;
    if (item >= '0' && item <= '9') digit = item - '0';
    else if (item >= 'a' && item <= 'f') digit = item - 'a' + 10;
    else if (item >= 'A' && item <= 'F') digit = item - 'A' + 10;
    if (digit < 0 || digit >= base) return false;
    if (value > (UINT64_MAX - static_cast<uint64_t>(digit)) / static_cast<uint64_t>(base)) return false;
    value = value * static_cast<uint64_t>(base) + static_cast<uint64_t>(digit);
  }
  return true;
}

void writeParsedImmediate(std::vector<uint8_t>& out, const std::string& token) {
  bool negative = false;
  std::string body = token;
  if (!body.empty() && body[0] == '-') {
    negative = true;
    body = body.substr(1);
  }
  uint64_t magnitude = 0;
  if (!parseUnsigned(body, magnitude)) fail("立即数无法识别 " + token);
  if (negative) {
    if (magnitude > 0x8000000000000000ull) fail("立即数小于有符号 64 位 " + token);
    const uint64_t bits = magnitude == 0 ? 0 : ~magnitude + 1;
    appendImmediate(out, false, bits);
    return;
  }
  if (magnitude >= 0x8000000000000000ull) {
    appendImmediate(out, true, magnitude);
    return;
  }
  appendImmediate(out, false, magnitude);
}

int registerOf(const std::string& token) {
  if (!isRegisterToken(token)) fail("寄存器无法识别 " + token);
  return token[1] - '0';
}

uint32_t targetOf(const std::string& token) {
  uint64_t value = 0;
  if (!parseUnsigned(token, value) || value > 0xffffffffull) fail("跳转目标放不进 32 位 " + token);
  return static_cast<uint32_t>(value);
}

const NamedCode* findNamed(const std::string& name) {
  for (const NamedCode& item : kNamed) {
    if (name == item.name) return &item;
  }
  return nullptr;
}

const MemoryName* findMemory(const MemoryName* table, std::size_t count, const std::string& name) {
  for (std::size_t index = 0; index < count; index += 1) {
    if (name == table[index].name) return &table[index];
  }
  return nullptr;
}

void encodeLine(std::vector<uint8_t>& out, const std::string& line) {
  const std::vector<std::string> parts = tokensOf(line);
  if (parts.empty()) fail("空指令");
  const std::string& head = parts[0];
  /* M-F：fnaddr 的立即数就是代码地址（与 place 同编码；写 .zap 文本时保留助记符）。
     place.addr 是 PIE/shared 显式数据地址标记，编码与 place 相同。 */
  if (head == "place" || head == "place.addr" || head == "fnaddr") {
    if (parts.size() != 3) fail("无法编码 " + line);
    append16(out, 60);
    appendByte(out, static_cast<uint8_t>(registerOf(parts[1])));
    writeParsedImmediate(out, parts[2]);
    return;
  }
  const MemoryName* load = findMemory(kLoad, sizeof(kLoad) / sizeof(kLoad[0]), head);
  const MemoryName* store = findMemory(kStore, sizeof(kStore) / sizeof(kStore[0]), head);
  if (load != nullptr || store != nullptr) {
    if (parts.size() != 3) fail("无法编码 " + line);
    const MemoryName* memory = load != nullptr ? load : store;
    if (memory == nullptr) fail("无法编码 " + line);
    append16(out, load != nullptr ? 61 : 62);
    appendByte(out, memory->opcode);
    writeParsedImmediate(out, parts[2]);
    appendByte(out, static_cast<uint8_t>(registerOf(parts[1])));
    return;
  }
  const MemoryName* ldi = findMemory(kLdi, sizeof(kLdi) / sizeof(kLdi[0]), head);
  const MemoryName* sti = findMemory(kSti, sizeof(kSti) / sizeof(kSti[0]), head);
  if (ldi != nullptr || sti != nullptr) {
    if (parts.size() != 3) fail("无法编码 " + line);
    append16(out, ldi != nullptr ? 63 : 64);
    appendByte(out, ldi != nullptr ? ldi->opcode : sti->opcode);
    appendByte(out, static_cast<uint8_t>(registerOf(parts[1])));
    appendByte(out, static_cast<uint8_t>(registerOf(parts[2])));
    return;
  }
  if (head == "call" || head == "link" || head == "jz" || head == "jnz") {
    if (parts.size() != 3) fail("无法编码 " + line);
    uint16_t code = 56;
    if (head == "link") code = 57;
    if (head == "jz") code = 58;
    if (head == "jnz") code = 59;
    append16(out, code);
    appendByte(out, static_cast<uint8_t>(registerOf(parts[1])));
    append32(out, targetOf(parts[2]));
    return;
  }
  if (head == "aidx") {
    const bool plain = parts.size() == 4 || (parts.size() == 5 && parts[4] == "0");
    const bool signal = parts.size() == 5 && parts[4] == "1";
    if (!plain && !signal) fail("无法编码 " + line);
    if (signal && parts[1] == "r1") fail("aidx 报告成功时结果寄存器不能是 r1");
    append16(out, signal ? 93 : 92);
    for (int index = 0; index < 3; index += 1) {
      appendByte(out, static_cast<uint8_t>(registerOf(parts[static_cast<std::size_t>(index + 1)])));
    }
    return;
  }
  if (head == "f32op" || head == "f128op") {
    if (parts.size() != 5) fail("无法编码 " + line);
    uint64_t subop = 0;
    if (!parseUnsigned(parts[4], subop) || subop > 255) fail("无法编码 " + line);
    append16(out, head == "f32op" ? 106 : 107);
    for (int index = 0; index < 3; index += 1) {
      appendByte(out, static_cast<uint8_t>(registerOf(parts[static_cast<std::size_t>(index + 1)])));
    }
    appendByte(out, static_cast<uint8_t>(subop));
    return;
  }
  const NamedCode* named = findNamed(head);
  if (named == nullptr || static_cast<int>(parts.size()) != named->registers + 1) fail("无法编码 " + line);
  append16(out, named->code);
  for (int index = 0; index < named->registers; index += 1) {
    appendByte(out, static_cast<uint8_t>(registerOf(parts[static_cast<std::size_t>(index + 1)])));
  }
}

bool isMachineCall(const std::string& line) {
  return line.size() > 7 && line.rfind("call r", 0) == 0 && line[6] >= '0' && line[6] <= '7' && line[7] == ',';
}

bool isPseudoCall(const std::string& line) {
  return line.rfind("call ", 0) == 0 && !isMachineCall(line);
}

struct LabelOperand {
  std::size_t line = 0;  /* image.lines 里的行号 */
  std::size_t token = 0; /* 行内第几个词（词法：空格/逗号分隔，头部是第 0 个） */
  uint32_t target = 0;   /* 删行前步号 */
};

struct Expanded {
  std::vector<std::string> lines;
  std::vector<DebugSite> sites;
  std::map<std::string, uint32_t> labels;
  std::vector<std::string> body;
  /* 展开时被烘成立即数的代码标签（place 的析构标签、跳转表/方法表表项）。
     它们和跳转目标一样是删行前步号，删掉硬件栈调整行后要重映射。 */
  std::vector<LabelOperand> labelOperands;
};

struct LinkSite {
  std::string name;
  uint32_t index = 0;
  std::string module;
};

struct LinkReloc {
  uint32_t index = 0;
  uint8_t field = 0;
  int64_t addend = 0;
};

bool absoluteMemoryImmediate(const std::string& head) {
  return head.rfind("load.", 0) == 0 || head.rfind("store.", 0) == 0;
}

const LinkName* importNamed(const Unit& unit, const std::string& label) {
  for (const LinkName& item : unit.imports) {
    if (item.label == label) return &item;
  }
  return nullptr;
}

bool plainField(const std::string& text) {
  for (const char item : text) {
    if (item == '\t' || item == '\n' || item == '\r') return false;
  }
  return true;
}

Expanded expand(const std::string& zapText, const std::vector<DebugSite>* sites, bool zapForm) {
  const std::vector<std::string> rawLines = splitLines(zapText);
  if (sites != nullptr && sites->size() != rawLines.size()) fail("对照表和程序行数不一致");
  Expanded image;
  std::vector<std::string> expanded;
  std::vector<DebugSite> expandedSites;
  const bool noted = sites != nullptr;
  auto add = [&](const std::string& line, const DebugSite& site) {
    expanded.push_back(line);
    if (noted) expandedSites.push_back(site);
  };
  for (std::size_t index = 0; index < rawLines.size(); index += 1) {
    const std::string line = trim(rawLines[index]);
    if (line.empty()) continue;
    const DebugSite site = noted ? (*sites)[index] : DebugSite{};
    if (line.rfind("chars ", 0) == 0) {
      const std::string text = trim(line.substr(6));
      if (text.size() < 2 || text.front() != '"' || text.back() != '"') fail("字符串不完整 " + line);
      const std::string body = text.substr(1, text.size() - 2);
      for (unsigned char item : body) {
        add("place r0, " + std::to_string(static_cast<unsigned>(item)), site);
        add("gpu.glyph r1, r0", site);
      }
      continue;
    }
    if (isPseudoCall(line)) {
      add("link r7, " + trim(line.substr(5)), site);
      continue;
    }
    /* M-F：`fncall rN, 返回标号` 是间接调用伪指令。原生映像编成 `call rN`（FF /2），
       链接/旧映像展开成 `place r7, 返回标号` + `jmp rN`——ZCP3 只有寄存器间接跳转，
       r7 是链接寄存器（被调方序言会存它、结尾恢复）。两行各带一份调用点的对照行。 */
    if (zapForm && line.rfind("fncall ", 0) == 0) {
      const std::size_t comma = line.find(',');
      if (comma == std::string::npos) fail("fncall 缺少返回标号 " + line);
      const std::string reg = trim(line.substr(7, comma - 7));
      const std::string target = trim(line.substr(comma + 1));
      add("place r7, " + target, site);
      add("jmp " + reg, site);
      continue;
    }
    if (line.rfind("icall ", 0) == 0) {
      add("link r6, " + trim(line.substr(6)), site);
      continue;
    }
    if (line == "ret") {
      add("jmp r7", site);
      continue;
    }
    if (line == "iret") {
      add("jmp r6", site);
      continue;
    }
    /* 链接映像没有无变址 lea。展开成 place + add，位移仍是原来的整数。 */
    if (zapForm && line.rfind("lea ", 0) == 0) {
      const std::vector<std::string> leaParts = tokensOf(line);
      if (leaParts.size() == 4) {
        add("place " + leaParts[1] + ", " + leaParts[3], site);
        add("add " + leaParts[1] + ", " + leaParts[2] + ", " + leaParts[1], site);
        continue;
      }
    }
    add(line, site);
  }

  std::vector<DebugSite> bodySites;
  for (std::size_t index = 0; index < expanded.size(); index += 1) {
    const std::string& line = expanded[index];
    if (isLabel(line)) {
      image.labels.emplace(line.substr(0, line.size() - 1), static_cast<uint32_t>(image.body.size()));
      continue;
    }
    image.body.push_back(line);
    if (noted) bodySites.push_back(expandedSites[index]);
  }

  for (std::size_t index = 0; index < image.body.size(); index += 1) {
    const std::string& line = image.body[index];
    const std::vector<std::string> parts = tokensOf(line);
    if (parts.empty()) fail("空指令");
    const std::string& head = parts[0];
    const std::string& target = parts.back();
    if (head == "switch.table" || head == "itable.call") {
      if (parts.size() < 4) fail(head + " 缺少目标");
      std::string resolved = head + " " + parts[1] + ", " + parts[2];
      const std::size_t first = head == "itable.call" ? 3 : 3;
      if (head == "itable.call") {
        if (parts.size() < 5) fail("itable.call 缺少方法项");
        resolved += ", " + parts[3];
        for (std::size_t item = 4; item < parts.size(); item += 1) {
          if (parts[item] == "-1" || isNumberToken(parts[item])) {
            resolved += ", " + parts[item];
            continue;
          }
          const auto found = image.labels.find(parts[item]);
          if (found == image.labels.end()) fail("没有标号 " + parts[item]);
          resolved += ", " + std::to_string(found->second);
          image.labelOperands.push_back(LabelOperand{image.lines.size(), item, found->second});
        }
      } else {
        for (std::size_t item = first; item < parts.size(); item += 1) {
          if (isNumberToken(parts[item])) {
            resolved += ", " + parts[item];
            continue;
          }
          const auto found = image.labels.find(parts[item]);
          if (found == image.labels.end()) fail("没有标号 " + parts[item]);
          resolved += ", " + std::to_string(found->second);
          image.labelOperands.push_back(LabelOperand{image.lines.size(), item, found->second});
        }
      }
      image.lines.push_back(resolved);
      if (noted) image.sites.push_back(bodySites[index]);
      continue;
    }
    /* place 的立即数也可以是标号（M2 记录链存析构标签），与跳转目标同一套展开。
       place 的标号立即数记进 labelOperands：跳转目标由 rewriteJump 重映射，
       place 不是跳转，删掉硬件栈调整行后要在这里记下、写出时另改。 */
    const bool jump = head == "jz" || head == "jnz" || head == "link" || head == "call" || head == "place"
      || head == "place.addr" || head == "fnaddr" || head == "fncall";
    if (!jump || parts.size() < 2 || isRegisterToken(target) || isNumberToken(target)) {
      image.lines.push_back(line);
    } else {
      const auto found = image.labels.find(target);
      if (found == image.labels.end()) fail("没有标号 " + target);
      image.lines.push_back(head + " " + parts[1] + ", " + std::to_string(found->second));
      if (head != "jz" && head != "jnz" && head != "link" && head != "call") {
        image.labelOperands.push_back(LabelOperand{image.lines.size() - 1, 2, found->second});
      }
    }
    if (noted) image.sites.push_back(bodySites[index]);
  }
  return image;
}

void writeDebug(const std::string& path, const std::vector<DebugSite>& sites) {
  std::ostringstream text;
  text << "obr-debug 1\n";
  for (std::size_t index = 0; index < sites.size(); index += 1) {
    const DebugSite& site = sites[index];
    if (!plainField(site.file) || !plainField(site.function)) fail("对照表字段含有制表符或换行");
    text << index << '\t' << site.file << '\t' << site.line << '\t' << site.function << '\n';
  }
  std::ofstream output(path, std::ios::binary);
  if (!output) fail("写不出 " + path);
  const std::string bytes = text.str();
  output.write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
  if (!output) fail("写不出 " + path);
}

void writeName(std::vector<uint8_t>& out, const std::string& name) {
  if (name.empty() || name.size() > 64) fail("符号名超出范围");
  for (unsigned char item : name) {
    if (item < 0x21 || item > 0x7e) fail("符号名超出范围");
  }
  appendByte(out, static_cast<uint8_t>(name.size()));
  for (unsigned char item : name) appendByte(out, item);
}

}  // namespace

std::string publicZap(const std::string& text) {
  std::string out;
  out.reserve(text.size());
  std::size_t start = 0;
  while (start < text.size()) {
    const std::size_t end = text.find('\n', start);
    const std::size_t stop = end == std::string::npos ? text.size() : end;
    if (stop - start >= 11 && text.compare(start, 11, "place.addr ") == 0) {
      out += "place ";
      out.append(text, start + 11, stop - start - 11);
    } else {
      out.append(text, start, stop - start);
    }
    if (end == std::string::npos) break;
    out.push_back('\n');
    start = end + 1;
  }
  return out;
}

bool stackAdjust(const std::string& line) {
  return line == "rsp.bias" || line == "rsp.restore";
}

/* 硬件栈调整只在原生映像里有对应编码。ZAP 解释器没有这条内部行，写出版本 1 或 2 之前删掉，并把跳转、导出、导入和代码重定位改到后面那条真指令。 */
int landed(const std::vector<int>& map, uint32_t target) {
  while (target < map.size() && map[target] < 0) target += 1;
  if (target >= map.size()) fail("跳转落在映像末尾");
  return map[target];
}

void rewriteJump(std::string& line, const std::vector<int>& map) {
  const std::vector<std::string> parts = tokensOf(line);
  if (parts.size() != 3) return;
  const std::string& head = parts[0];
  if (head != "jz" && head != "jnz" && head != "call" && head != "link") return;
  if (!isNumberToken(parts[2])) return;
  line = head + " " + parts[1] + ", " + std::to_string(landed(map, targetOf(parts[2])));
}

void collectLinks(const Expanded& image, const Unit& unit, std::vector<LinkSite>& exports,
                  std::vector<LinkSite>& imports, std::vector<LinkReloc>& relocs) {
  for (const LinkName& item : unit.exports) {
    const auto found = image.labels.find(item.label);
    if (found == image.labels.end()) fail("没有导出 " + item.name);
    exports.push_back(LinkSite{item.name, found->second});
  }
  uint32_t cursor = 0;
  for (const std::string& line : image.body) {
    const std::vector<std::string> parts = tokensOf(line);
    if (parts.empty()) fail("空指令");
    const std::string& head = parts[0];
    const std::string& target = parts.back();
    const bool jump = head == "jz" || head == "jnz" || head == "link" || head == "call";
    if (jump && parts.size() >= 2 && !isRegisterToken(target) && !isNumberToken(target)) {
      const auto found = image.labels.find(target);
      if (found == image.labels.end()) fail("没有标号 " + target);
      const LinkName* imported = importNamed(unit, target);
      if (imported != nullptr) imports.push_back(LinkSite{imported->name, cursor, imported->module});
      else if (unit.shared) relocs.push_back(LinkReloc{cursor, 1, static_cast<int64_t>(found->second)});
    } else if ((unit.shared || unit.pie) && (head == "place.addr" || absoluteMemoryImmediate(head)) && isNumberToken(target)) {
      uint64_t value = 0;
      /* 数据地址由显式 place.addr 标记或 load/store 的地址语义给出，不再按立即数
         数值区间猜测。负立即数不是无符号地址，普通 place 常数不登记重定位。 */
      if (parseUnsigned(target, value)) {
        relocs.push_back(LinkReloc{cursor, 0, static_cast<int64_t>(value)});
      } else if (head == "place.addr") {
        fail("数据地址标记不是无符号立即数 " + target);
      }
    }
    cursor += 1;
  }
}

void writeProgramBinary(const std::string& path, const std::string& zapText, const Unit& unit, const std::vector<DebugSite>* sites) {
  Expanded image = expand(zapText, sites, false);
  if (sites != nullptr && image.sites.size() != image.lines.size()) fail("对照表和指令条数不一致");
  std::vector<LinkSite> exports;
  std::vector<LinkSite> imports;
  std::vector<LinkReloc> relocs;
  collectLinks(image, unit, exports, imports, relocs);
  /* 与 ProgramBinary.ts / dynbind / System loader 共用 kLinkDirectoryMax。 */
  if (exports.size() > kLinkDirectoryMax || imports.size() > kLinkDirectoryMax) fail("符号太多");
  if (relocs.size() > kLinkDirectoryMax) fail("重定位太多");
  if (!unit.pie && !unit.shared && imports.empty() && relocs.empty() && nativeReady(image.lines)) {
    std::vector<NativeSymbol> symbols;
    for (const LinkSite& item : exports) symbols.push_back(NativeSymbol{item.name, item.index});
    writeNativeProgram(path, image.lines, symbols, sites == nullptr ? nullptr : &image.sites);
    return;
  }
  /* 链接/旧映像没有寄存器间接调用指令：fncall 展开成 place r7 + jmp 两行
     （一行一条 ZAP 指令，对照表仍逐条对齐，跳转/导出/重定位的步号也按两行算）。 */
  image = expand(zapText, sites, true);
  if (sites != nullptr && image.sites.size() != image.lines.size()) fail("对照表和指令条数不一致");
  exports.clear();
  imports.clear();
  relocs.clear();
  collectLinks(image, unit, exports, imports, relocs);
  if (exports.size() > kLinkDirectoryMax || imports.size() > kLinkDirectoryMax) fail("符号太多");
  if (relocs.size() > kLinkDirectoryMax) fail("重定位太多");
  for (const std::string& line : image.lines) {
    const std::vector<std::string> parts = tokensOf(line);
    if (!parts.empty() && (parts[0] == "lea" || parts[0] == "load.scale" || parts[0] == "store.scale")) {
      fail("按比例访存写不进原来的映像");
    }
  }
  const bool linked = unit.shared || unit.pie || !exports.empty() || !imports.empty();
  std::vector<std::string> lines = image.lines;
  std::vector<DebugSite> debugSites = image.sites;
  std::vector<int> stackMap(lines.size(), -1);
  std::vector<std::string> kept;
  std::vector<DebugSite> keptSites;
  const bool noted = debugSites.size() == lines.size();
  kept.reserve(lines.size());
  for (std::size_t index = 0; index < lines.size(); index += 1) {
    if (stackAdjust(lines[index])) continue;
    stackMap[index] = static_cast<int>(kept.size());
    kept.push_back(lines[index]);
    if (noted) keptSites.push_back(debugSites[index]);
  }
  for (std::string& line : kept) rewriteJump(line, stackMap);
  /* place 的标号立即数与跳转表/方法表表项也是代码步号（M2 记录链的析构标签、
     清扫入口标号）：和跳转目标一样要从删行前步号改到删行后的真指令上。
     跳转行由 rewriteJump 改，这里只管 place/switch.table/itable.call 这些非跳转行。 */
  for (const LabelOperand& item : image.labelOperands) {
    if (item.line >= lines.size()) fail("标号立即数越出映像");
    const int keptIndex = stackMap[item.line];
    if (keptIndex < 0) fail("标号立即数行被删掉");
    std::string& line = kept[static_cast<std::size_t>(keptIndex)];
    std::vector<std::string> parts = tokensOf(line);
    if (item.token >= parts.size()) fail("标号立即数越出指令 " + line);
    parts[item.token] = std::to_string(landed(stackMap, item.target));
    std::string rebuilt = parts[0];
    for (std::size_t index = 1; index < parts.size(); index += 1) {
      rebuilt += (index == 1 ? " " : ", ") + parts[index];
    }
    line = rebuilt;
  }
  for (LinkSite& item : exports) item.index = static_cast<uint32_t>(landed(stackMap, item.index));
  for (LinkSite& item : imports) item.index = static_cast<uint32_t>(landed(stackMap, item.index));
  for (LinkReloc& item : relocs) {
    item.index = static_cast<uint32_t>(landed(stackMap, item.index));
    if (item.field == 1) item.addend = landed(stackMap, static_cast<uint32_t>(item.addend));
  }
  lines = std::move(kept);
  if (noted) debugSites = std::move(keptSites);
  std::vector<uint8_t> payload;
  for (const std::string& line : lines) encodeLine(payload, line);
  std::vector<uint8_t> bytes;
  bytes.push_back(kMagic0);
  bytes.push_back(kMagic1);
  bytes.push_back(kMagic2);
  bytes.push_back(kMagic3);
  append16(bytes, linked ? 3 : 1);
  append16(bytes, 1);
  append32(bytes, static_cast<uint32_t>(lines.size()));
  if (linked) append32(bytes, static_cast<uint32_t>(payload.size()));
  bytes.insert(bytes.end(), payload.begin(), payload.end());
  if (linked) {
    append16(bytes, unit.shared ? 2 : 1);
    append16(bytes, 0);
    append32(bytes, static_cast<uint32_t>(exports.size()));
    append32(bytes, static_cast<uint32_t>(imports.size()));
    append32(bytes, static_cast<uint32_t>(relocs.size()));
    for (const LinkSite& item : exports) {
      writeName(bytes, item.name);
      append32(bytes, item.index);
    }
    for (const LinkSite& item : imports) {
      if (item.module.empty()) fail("导入没有模块 " + item.name);
      writeName(bytes, item.name);
      writeName(bytes, item.module);
      append32(bytes, item.index);
    }
    for (const LinkReloc& item : relocs) {
      append32(bytes, item.index);
      appendByte(bytes, item.field);
      appendByte(bytes, 0);
      append64(bytes, static_cast<uint64_t>(item.addend));
    }
  }
  std::ofstream output(path, std::ios::binary);
  if (!output) fail("写不出 " + path);
  output.write(reinterpret_cast<const char*>(bytes.data()), static_cast<std::streamsize>(bytes.size()));
  if (!output) fail("写不出 " + path);
  if (sites != nullptr) writeDebug(path + ".debug", debugSites);
}

}  // namespace obr
