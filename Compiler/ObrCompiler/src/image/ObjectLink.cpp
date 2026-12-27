#include "ObjectLink.hpp"

#include "Archive.hpp"
#include "Object.hpp"
#include "Write.hpp"
#include "../Diagnostic.hpp"
#include "../Codegen.hpp"
#include "../codegen/Layout.hpp"

#include <cctype>
#include <fstream>
#include <map>
#include <set>
#include <sstream>
#include <string>
#include <vector>

namespace obr {
namespace {

struct CodeLine {
  std::string text;
  std::size_t offset = 0;
};

struct ObjectView {
  const ObjectData* data = nullptr;
  std::vector<CodeLine> lines;
  std::map<std::string, std::size_t> labelAt;
  std::map<std::size_t, std::string> labelByOffset;
};

std::string trimText(const std::string& text) {
  std::size_t first = 0;
  while (first < text.size() && (text[first] == ' ' || text[first] == '\t')) first += 1;
  std::size_t last = text.size();
  while (last > first && (text[last - 1] == ' ' || text[last - 1] == '\t' || text[last - 1] == '\r')) last -= 1;
  return text.substr(first, last - first);
}

bool isIdentChar(char item) {
  return std::isalnum(static_cast<unsigned char>(item)) != 0 || item == '_' || item == '.' || item == '$';
}

std::string replaceIdentifiers(const std::string& line, const std::map<std::string, std::string>& table) {
  std::string out;
  std::size_t index = 0;
  while (index < line.size()) {
    if (!isIdentChar(line[index])) {
      out.push_back(line[index]);
      index += 1;
      continue;
    }
    const std::size_t start = index;
    while (index < line.size() && isIdentChar(line[index])) index += 1;
    const std::string token = line.substr(start, index - start);
    const auto found = table.find(token);
    out += found == table.end() ? token : found->second;
  }
  return out;
}

struct NumberShift {
  long long low = 0;
  long long high = -1;
  long long delta = 0;
  bool active = false;
};

std::string replaceNumbers(const std::string& line, const std::map<int64_t, int64_t>& table,
                           const NumberShift& first, const NumberShift& second) {
  std::string out;
  std::size_t index = 0;
  while (index < line.size()) {
    const bool negative = line[index] == '-' && index + 1 < line.size()
      && std::isdigit(static_cast<unsigned char>(line[index + 1])) != 0;
    if (std::isdigit(static_cast<unsigned char>(line[index])) == 0 && !negative) {
      out.push_back(line[index]);
      index += 1;
      continue;
    }
    const std::size_t start = index;
    if (negative) index += 1;
    while (index < line.size() && std::isdigit(static_cast<unsigned char>(line[index])) != 0) index += 1;
    const std::string token = line.substr(start, index - start);
    long long value = 0;
    try {
      value = std::stoll(token);
    } catch (...) {
      out += token;
      continue;
    }
    const auto found = table.find(value);
    if (found != table.end()) {
      out += std::to_string(found->second);
      continue;
    }
    const NumberShift* shift = nullptr;
    if (first.active && value >= first.low && value <= first.high) shift = &first;
    else if (second.active && value >= second.low && value <= second.high) shift = &second;
    out += shift == nullptr ? token : std::to_string(value + shift->delta);
  }
  return out;
}

ObjectView viewOf(const ObjectData& object) {
  ObjectView view;
  view.data = &object;
  std::size_t start = 0;
  while (start < object.code.size()) {
    const std::size_t end = object.code.find('\n', start);
    const std::size_t stop = end == std::string::npos ? object.code.size() : end;
    CodeLine line;
    line.offset = start;
    line.text = trimText(object.code.substr(start, stop - start));
    view.lines.push_back(std::move(line));
    if (end == std::string::npos) break;
    start = end + 1;
  }
  for (std::size_t index = 0; index < view.lines.size(); index += 1) {
    const std::string& text = view.lines[index].text;
    if (text.size() < 2 || text.back() != ':') continue;
    const std::string label = trimText(text.substr(0, text.size() - 1));
    if (label.empty()) continue;
    if (view.labelAt.contains(label)) fail("对象内标号重复 " + label);
    view.labelAt[label] = index;
    view.labelByOffset[view.lines[index].offset] = label;
  }
  return view;
}

struct ObjectDataPlan {
  std::vector<NumberShift> constShift;
  std::vector<NumberShift> staticShift;
};

/* 带布局元信息的新对象：链接器统一分配常量区和 static 区，再按对象区间
   重定位 CODE 里的绝对地址。旧对象没有元信息，由调用方走精确基址映射。 */
ObjectDataPlan planObjectData(const std::vector<ObjectData>& objects) {
  constexpr int kObjectConstGap = 65536;
  auto alignUp = [](long long value, long long align) { return (value + align - 1) / align * align; };
  ObjectDataPlan plan;
  plan.constShift.resize(objects.size());
  plan.staticShift.resize(objects.size());
  long long constCursor = static_cast<long long>(kHeap) + kObjectConstGap;
  long long staticCursor = 0;
  for (std::size_t index = 0; index < objects.size(); index += 1) {
    if (!objects[index].hasLayout) continue;
    const ObjectLayout& layout = objects[index].layout;
    if (layout.sp != kSp || layout.stack != kStack || layout.frame != kFrame ||
        layout.staticBase != kStatic || layout.heapPtr != kHeapPtr ||
        layout.heap != kHeap || layout.ui != kUi) {
      fail("对象 " + std::to_string(index) + " 的布局与链接布局不一致；"
           "请用相同的 -slot/-pie/-shared/-flat 重新编译对象");
    }
    const long long constSize = static_cast<long long>(layout.constEnd) - layout.constStart;
    if (constSize < 0) fail("对象 " + std::to_string(index) + " 的常量区范围非法");
    if (constSize > 0) {
      if (layout.constStart <= 0) {
        fail("对象 " + std::to_string(index) + " 的常量区没有非零基址；请用当前 obrc -c 重新编译");
      }
      const long long low = static_cast<long long>(kHeap) + layout.constStart;
      const long long high = static_cast<long long>(kHeap) + layout.constEnd;
      plan.constShift[index] = NumberShift{low, high, constCursor - low, true};
      constCursor = alignUp(constCursor + constSize, 64);
    }
    if (layout.staticCount > 0) {
      const long long low = kStatic;
      const long long high = static_cast<long long>(kStatic) + static_cast<long long>(layout.staticCount) * 128;
      plan.staticShift[index] = NumberShift{low, high, staticCursor, true};
      staticCursor += static_cast<long long>(layout.staticCount) * 128;
    }
  }
  return plan;
}

std::size_t dtorSweepObject(const std::vector<ObjectView>& views) {
  for (std::size_t index = 0; index < views.size(); index += 1) {
    if (views[index].labelAt.contains("__dtor_sweep")) return index;
  }
  return views.size();
}

template <typename FinalName>
void emitEntry(std::ostringstream& text, std::vector<DebugSite>& sites, bool shared, bool explicitReloc,
               const std::string& mainLabel, std::size_t mainObject, const std::string& dtorSweep,
               const std::vector<ObjectView>& views, FinalName finalName) {
  if (shared) return;
  auto emitText = [&](const std::string& line, const DebugSite& site = DebugSite{}) {
    text << line << '\n';
    sites.push_back(site);
  };
  emitText(std::string(explicitReloc ? "place.addr r0, " : "place r0, ") + std::to_string(kStack));
  emitText("store.64 r0, " + std::to_string(kSp));
  /* 与 Generate 的启动前导一致：有析构记录才清影子链根；清扫入口恒写 0。 */
  if (!dtorSweep.empty()) {
    emitText("place r0, 0");
    emitText("store.64 r0, " + std::to_string(kUi + kDtorRootCell * 64));
  }
  emitText("place r0, " + (dtorSweep.empty() ? "0" : dtorSweep));
  emitText("store.64 r0, " + std::to_string(kUi + kDtorSweepCell * 64));
  /* 每个对象的常量区/static 区由链接器统一重排；按对象顺序初始化。 */
  for (std::size_t index = 0; index < views.size(); index += 1) {
    if (!views[index].labelAt.contains("__const_init")) continue;
    emitText("link r6, " + finalName(index, "__const_init"));
  }
  if (mainObject < views.size() && views[mainObject].labelAt.contains("__main_args")) {
    emitText("call " + finalName(mainObject, "__main_args"));
    emitText("or r1, r0, r0");
  }
  emitText("call " + finalName(mainObject, mainLabel));
  emitText("halt");
}

}  // namespace

int linkObjectProgram(const std::vector<ObjectData>& objects, const std::string& output,
                      int slot, bool shared, bool pie, bool flat, bool writeZap, bool debug,
                      bool dynamicAll, const std::vector<std::string>& dynamicModules) {
  if (objects.empty()) fail("对象级链接没有输入");
  std::vector<ObjectView> views;
  views.reserve(objects.size());
  for (const ObjectData& object : objects) {
    if (object.code.empty()) {
      fail("对象没有 CODE（可能由 obrc -c -S 生成；对象级链接需要不带 -S 的 -c）");
    }
    if (object.formatVersion != 1 || object.abiVersion != 1) {
      fail("对象格式或 ABI 版本不支持");
    }
    views.push_back(viewOf(object));
  }

  std::map<std::string, std::size_t> exportObject;
  std::map<std::string, std::string> exportLabel;
  std::map<std::string, std::vector<std::pair<std::size_t, std::string>>> localDefs;
  std::map<std::string, std::string> importModule;
  std::map<std::string, std::string> dynamicImports;
  std::set<std::string> allowedModules(dynamicModules.begin(), dynamicModules.end());
  auto allowsDynamic = [&](const std::string& module) {
    return shared || dynamicAll || allowedModules.contains(module);
  };
  for (std::size_t index = 0; index < objects.size(); index += 1) {
    const ObjectView& view = views[index];
    for (const ObjectSymbol& symbol : objects[index].symbols) {
      if (symbol.binding == 2) {
        importModule[symbol.name] = symbol.module;
        continue;
      }
      if (symbol.binding == 0) {
        /* 本文件里定义的普通函数：对象级链接可以按名字解析其他对象的导入。
           value 是 CODE 里标签的字节偏移，用 labelByOffset 换回真正标号。 */
        const auto found = view.labelByOffset.find(static_cast<std::size_t>(symbol.value));
        if (found != view.labelByOffset.end()) {
          localDefs[linkSymbol(symbol.name)].push_back({index, found->second});
        }
        continue;
      }
      if (symbol.binding != 1) continue;
      if (exportObject.contains(symbol.name)) fail("重复强符号 " + symbol.name);
      if (!view.labelAt.contains(symbol.name)) fail("导出 " + symbol.name + " 在 CODE 中没有标号");
      exportObject[symbol.name] = index;
      exportLabel[symbol.name] = symbol.name;
    }
  }

  auto finalName = [&](std::size_t objectIndex, const std::string& label) {
    const auto found = exportObject.find(label);
    if (found != exportObject.end() && found->second == objectIndex) return label;
    return "o" + std::to_string(objectIndex) + "_" + label;
  };
  auto resolveImport = [&](const std::string& name) -> std::string {
    const auto exported = exportLabel.find(name);
    if (exported != exportLabel.end()) return exported->second;
    const auto local = localDefs.find(name);
    if (local == localDefs.end() || local->second.empty()) return std::string();
    if (local->second.size() > 1) {
      std::string detail;
      for (const auto& [owner, label] : local->second) {
        if (!detail.empty()) detail += "、";
        detail += "对象 " + std::to_string(owner) + " 的 " + label;
      }
      fail("导入 " + name + " 有多个本地定义：" + detail + "；对象级链接无法消歧");
    }
    return finalName(local->second.front().first, local->second.front().second);
  };

  std::string mainLabel;
  std::size_t mainObject = 0;
  for (std::size_t index = 0; index < objects.size(); index += 1) {
    for (const ObjectSymbol& symbol : objects[index].symbols) {
      if (symbol.binding != 0 || symbol.name != "main") continue;
      const auto found = views[index].labelByOffset.find(static_cast<std::size_t>(symbol.value));
      if (found == views[index].labelByOffset.end()) continue;
      mainLabel = found->second;
      mainObject = index;
    }
  }
  if (!shared && mainLabel.empty()) {
    fail("对象里没有 main 本地符号；请用当前 obrc -c 重新编译");
  }
  if (shared && !mainLabel.empty()) fail("动态库不能有 main");

  const int64_t oldSp = kSp;
  const int64_t oldStack = kStack;
  const int64_t oldFrame = kFrame;
  const int64_t oldStatic = kStatic;
  const int64_t oldHeapPtr = kHeapPtr;
  const int64_t oldHeap = kHeap;
  const int64_t oldUi = kUi;
  if (flat) {
    applyFlat();
  } else if (pie || shared) {
    applyUser();
  } else {
    applySlot(slot);
  }
  std::map<int64_t, int64_t> rebase;
  if (oldSp != kSp) rebase[oldSp] = kSp;
  if (oldStack != kStack) rebase[oldStack] = kStack;
  if (oldFrame != kFrame) rebase[oldFrame] = kFrame;
  if (oldStatic != kStatic) rebase[oldStatic] = kStatic;
  if (oldHeapPtr != kHeapPtr) rebase[oldHeapPtr] = kHeapPtr;
  if (oldHeap != kHeap) rebase[oldHeap] = kHeap;
  if (oldUi != kUi) rebase[oldUi] = kUi;

  const ObjectDataPlan dataPlan = planObjectData(objects);
  const auto& constShift = dataPlan.constShift;
  const auto& staticShift = dataPlan.staticShift;


  const std::size_t sweepObject = dtorSweepObject(views);
  const std::string dtorSweep = sweepObject < views.size() ? finalName(sweepObject, "__dtor_sweep") : std::string();
  std::ostringstream text;
  std::vector<DebugSite> sites;
  emitEntry(text, sites, shared, pie || shared, mainLabel, mainObject, dtorSweep, views, finalName);
  auto emitText = [&](const std::string& line, const DebugSite& site = DebugSite{}) {
    text << line << '\n';
    sites.push_back(site);
  };

  for (std::size_t index = 0; index < objects.size(); index += 1) {
    const ObjectView& view = views[index];
    std::map<std::string, std::string> rename;
    std::vector<bool> skipped(view.lines.size(), false);
    for (const auto& [label, lineIndex] : view.labelAt) {
      if (exportObject.contains(label) && exportObject[label] == index) continue;
      const std::string stub = label.size() > 1 && label.front() == 'z' ? label.substr(1) : std::string();
      if (!stub.empty() && importModule.contains(stub)) {
        const std::string target = resolveImport(stub);
        if (target.empty()) {
          if (!allowsDynamic(importModule[stub])) {
            fail("对象级链接未解析导入 " + stub + "（模块 " + importModule[stub] + "）");
          }
          if (dynamicImports.find(stub) == dynamicImports.end()) {
            /* 保留第一个对象里的 z<symbol> 桩，作为动态导入的唯一定义。 */
            dynamicImports[stub] = importModule[stub];
            rename[label] = label;
          } else {
            /* 其他对象的同名桩丢弃，调用继续指向保留的 z<symbol>。 */
            skipped[lineIndex] = true;
            if (lineIndex + 1 < view.lines.size() && view.lines[lineIndex + 1].text == "halt") {
              skipped[lineIndex + 1] = true;
            }
          }
          continue;
        }
        rename[label] = target;
        skipped[lineIndex] = true;
        if (lineIndex + 1 < view.lines.size() && view.lines[lineIndex + 1].text == "halt") {
          skipped[lineIndex + 1] = true;
        }
        continue;
      }
      rename[label] = finalName(index, label);
    }
    for (std::size_t lineIndex = 0; lineIndex < view.lines.size(); lineIndex += 1) {
      if (skipped[lineIndex]) continue;
      if (view.lines[lineIndex].text.empty()) continue;
      std::string line = replaceNumbers(view.lines[lineIndex].text, rebase, constShift[index], staticShift[index]);
      line = replaceIdentifiers(line, rename);
      const DebugSite& site = objects[index].debug.size() == view.lines.size()
        ? objects[index].debug[lineIndex] : DebugSite{};
      emitText(line, site);
    }
  }

  Unit unit;
  unit.version = 2;
  unit.shared = shared;
  unit.pie = pie;
  for (const auto& [name, label] : exportLabel) {
    unit.exports.push_back(LinkName{name, label, ""});
  }
  for (const auto& [name, module] : dynamicImports) {
    unit.imports.push_back(LinkName{name, "z" + name, module});
  }

  const bool namedZap = output.size() >= 4 && output.compare(output.size() - 4, 4, ".zap") == 0;
  std::string binaryPath = namedZap ? output.substr(0, output.size() - 4) : output;
  const std::string zapPath = namedZap ? output : output + ".zap";
  if (shared && (binaryPath.size() < 5 || binaryPath.compare(binaryPath.size() - 5, 5, ".zdll") != 0)) {
    binaryPath += ".zdll";
  }
  if (namedZap || writeZap) {
    std::ofstream zap(zapPath, std::ios::binary);
    if (!zap) fail("写不出 " + zapPath);
    zap << publicZap(text.str());
  }
  writeProgramBinary(binaryPath, text.str(), unit, debug ? &sites : nullptr);
  return 0;
}

int linkObjectInputs(const std::vector<std::string>& inputs, const std::string& output,
                     int slot, bool shared, bool pie, bool flat, bool writeZap, bool debug,
                     bool dynamicAll, const std::vector<std::string>& dynamicModules) {
  std::vector<ObjectData> objects;
  for (const std::string& input : inputs) {
    if (input.size() >= 5 && input.compare(input.size() - 4, 4, ".zla") == 0) {
      for (const ArchiveMember& member : readArchive(input)) {
        objects.push_back(readObjectBytes(member.data, input + "(" + member.name + ")"));
      }
      continue;
    }
    if (input.size() < 5 || input.compare(input.size() - 4, 4, ".zlo") != 0) {
      fail("只接受 .zlo 或 .zla 输入 " + input);
    }
    objects.push_back(readObject(input));
  }
  return linkObjectProgram(objects, output, slot, shared, pie, flat, writeZap, debug, dynamicAll, dynamicModules);
}

}  // namespace obr
