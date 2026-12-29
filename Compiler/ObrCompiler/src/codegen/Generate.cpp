#include "Generator.hpp"
#include "Peephole.hpp"
#include "../type/Type.hpp"

#include <cctype>
#include <cstdint>
#include <cstring>
#include <map>

namespace obr {

/* 标号和链接目录都不能带冒号。obr::print::out 的符号是 obr_print_out。
   同一个导出名有多份时，后面再接参数类型，避免两份重载写成同一个 .zdll 符号。 */
std::string linkSymbol(const std::string& name) {
  std::string symbol;
  for (std::size_t index = 0; index < name.size(); index += 1) {
    if (name[index] == ':' && index + 1 < name.size() && name[index + 1] == ':') {
      symbol.push_back('_');
      index += 1;
      continue;
    }
    symbol.push_back(name[index]);
  }
  return symbol;
}

/* 参数类型收成符号里允许的字符。没有参数时是空串。
   M-C：out/ref 修饰词与 pointee 都进符号（修 `long*`/`string*` 同符号碰撞）。 */
std::string paramSymbol(const Function& function) {
  std::string text;
  for (const Param& param : function.params) {
    if (!text.empty()) text.push_back('_');
    const std::string part = typeText(param.type, param.typeName, param.alt, param.altName, param.pointee, param.volatilePointee, param.mode, param.constPointee, param.ptrDepth);
    for (const char unit : part) {
      const unsigned char byte = static_cast<unsigned char>(unit);
      text.push_back(std::isalnum(byte) ? static_cast<char>(byte) : '_');
    }
  }
  return text;
}

Generated Generator::run(Unit& unit) {
    keepAll_ = unit.compileOnly;
    live_.clear();
    inlineOk_.clear();
    unit.exports.clear();
    unit.imports.clear();
    int mainIndex = -1;
    std::map<std::string, int> sharedNames;
    /* `obrc -c` 的对象是分离编译单元：同文件里所有非 private 顶层函数都必须能被
       别的对象按头文件符号解析，不能只导出写了 `export` 的函数。 */
    /* 对象文件只导出显式 `export` 的函数；跨对象定义由 obrld 按完整程序
       重算，不靠对象符号表扩大可见性。 */
    const bool separateMode = unit.compileOnly || unit.linking;
    auto separateExport = [&](const Function& function) {
      return unit.linking && function.separateExport && !function.imported && function.opcode.empty() && !function.isPrivate && function.name != "main";
    };
    for (const Function& function : unit.functions) {
      const bool exported = function.exported || separateExport(function);
      if (!function.imported && !(exported && function.opcode.empty())) continue;
      sharedNames[linkSymbol(function.name)] += 1;
    }
    for (std::size_t index = 0; index < unit.functions.size(); index += 1) {
      Function& function = unit.functions[index];
      std::string symbol = linkSymbol(function.name);
      /* 只有同名导出或导入多于一份时才带上参数。单独一份仍是原来的符号。
         M-J：符号长度上限 64 是文档承诺，只约束真正进链接目录的符号。 */
      const bool exported = function.exported || separateExport(function);
      const bool linked = function.imported || (exported && function.opcode.empty());
      if (linked && sharedNames[symbol] > 1) {
        symbol += "__";
        symbol += paramSymbol(function);
      }
      if (linked && symbol.size() > 64) fail("符号名超出范围");
      if (function.imported) {
        function.label = "z" + symbol;
        if (!separateMode || function.used) unit.imports.push_back(LinkName{symbol, function.label, function.module});
      } else if (exported && function.opcode.empty()) {
        function.label = symbol;
        unit.exports.push_back(LinkName{symbol, function.label, ""});
      } else {
        function.label = "f" + std::to_string(index);
      }
      if (function.name == "main") mainIndex = static_cast<int>(index);
    }
    mainArgs_ = false;
    if (mainIndex >= 0) {
      const Function& entry = unit.functions[static_cast<std::size_t>(mainIndex)];
      const bool one = entry.params.size() == 1 && entry.params[0].mode == ParamMode::None;
      mainArgs_ = one && entry.params[0].type == TypeKind::Array && entry.params[0].pointee == TypeKind::String
        && entry.params[0].typeName == "string";
    }
    for (std::size_t left = 0; left < unit.functions.size(); left += 1) {
      for (std::size_t right = left + 1; right < unit.functions.size(); right += 1) {
        if (unit.functions[left].label == unit.functions[right].label) fail("标号重复 " + unit.functions[left].label);
      }
    }
    if (unit.shared && unit.exports.empty()) fail("动态库没有导出");
    jumpTables_ = !unit.shared && !unit.pie && unit.imports.empty();
    itables_ = jumpTables_;
    explicitReloc_ = unit.pie || unit.shared;
    failChecks_ = unit.version >= 2;
    /* M-H：panic 的收尾口径。`-pie` 是 build-guest 给每个用户程序（含 /bin）的标记，
       有内核就有 fd 2 与服务 28：写诊断后按服务 28 交出退出码 255（= -1 的八位组口径），
       核上的普通 halt 会被 schedSweep 固定成 exit 0，靠 halt 表达不了非 0 退出。
       内核自身（-slot 2，无 -pie）与裸映像/纯 CPU 仿真不做 svc（内核自己就是服务分发，
       不能在自己的突发上再发 svc）：只 halt，rax = -1。 */
    panicHost_ = !unit.shared && unit.pie;
    functions_ = &unit.functions;
    classes_ = &unit.classes;
    interfaces_ = &unit.interfaces;
    strings_ = &unit.strings;
    structConstants_ = &unit.structConstants;
    classConstants_ = &unit.classConstants;
    structs_ = &unit.structs;
    unions_ = &unit.unions;
    layoutConstStrings();
    prepareInline();
    if (!keepAll_) {
      std::vector<LinkName> reachableImports;
      reachableImports.reserve(unit.imports.size());
      for (const LinkName& item : unit.imports) {
        bool keep = false;
        for (int index = 0; index < static_cast<int>(unit.functions.size()); index += 1) {
          const Function& function = unit.functions[static_cast<std::size_t>(index)];
          if (!function.imported || function.label != item.label) continue;
          if (separateMode && !function.used) break;
          keep = kept(index);
          break;
        }
        if (keep) reachableImports.push_back(item);
      }
      unit.imports = std::move(reachableImports);
    }
    /* 过滤之后才知道这份程序会不会进原生映像。版本 3 不写 load.scale。 */
    scaleMemory_ = !unit.shared && !unit.pie && unit.imports.empty();
    auto finish = [&]() {
      Generated result{out_.str(), std::move(sites_), kConstBase, stringHeapEnd_ - kHeap};
      /* 窥孔编出来的内核停在 Starting，自检画面被固件盖住。先关掉，等内核能到提示符再开。 */
      return result;
    };
    auto emitStubs = [&]() {
      for (const Function& function : unit.functions) {
        if (!function.imported || (separateMode && !function.used)) continue;
        if (!kept(functionIndex(function))) continue;
        DebugSite next;
        next.file = function.origin;
        next.function = function.name;
        next.line = function.line;
        const SiteGuard guard(*this, next);
        emit(function.label + ":");
        emit("halt");
      }
    };
    /* M2 触发点 (d)：先扫有没有影子析构记录——入口前导比函数先发射，只能先扫一遍。
       没有记录的程序零代码（无析构零开销）。 */
    {
      std::vector<const Stmt*> stack;
      for (int index = 0; index < static_cast<int>(unit.functions.size()); index += 1) {
        if (!kept(index)) continue;
        for (const Stmt& stmt : unit.functions[static_cast<std::size_t>(index)].body) stack.push_back(&stmt);
      }
      while (!stack.empty()) {
        const Stmt* stmt = stack.back();
        stack.pop_back();
        /* M-H：defer 也压影子记录链——映像要带清扫入口与链根清零。 */
        if ((stmt->kind == Stmt::Kind::Decl && stmt->recordSlot >= 0) || stmt->kind == Stmt::Kind::Defer) hasDtorRecords_ = true;
        for (const Stmt& inner : stmt->body) stack.push_back(&inner);
        for (const Stmt& inner : stmt->other) stack.push_back(&inner);
      }
    }
    auto emitTails = [&]() {
      emitStubs();
      /* 运行时例程没有源行。清掉上一个函数，避免把它们记成用户函数。 */
      const SiteGuard guard(*this, DebugSite{});
      /* M-H：defer 清扫桩先发——表达式里点到字符串/集合/panic 时先点亮 need 标志。 */
      emitDeferThunks();
      if (needString_) {
        emitCopyRoutine();
        emitConcatRoutine();
      }
      if (needStringEq_) emitStringEqRoutine();
      if (needFrom_) emitFromRoutine();
      if (needCollect_) emitCollectRoutines();
      if (needFailHalt_) emitFailHaltRoutine();
      if (hasDtorRecords_) emitDtorSweepRoutines();
      if (needPanic_) emitPanicRoutine();
      if (mainArgs_) emitMainArgs();
      emitUiRoutines();
    };
    if (unit.shared) {
      if (mainIndex >= 0) fail("动态库不能有 main");
      for (Function& function : unit.functions) {
        if (!standalone(function)) continue;
        emitFunction(function);
      }
      emitTails();
      return finish();
    }
    if (unit.compileOnly) {
      /* 对象级链接需要每个对象自己初始化常量区（字符串/结构体/类常量），
         因为源码级入口的 emitConstStringInit 不在对象 CODE 里。 */
      if (!stringAddresses_.empty() || !structAddresses_.empty() || !classAddresses_.empty()) {
        emit("__const_init:");
        emitConstStringInit();
        emit("iret");
      }
      for (Function& function : unit.functions) {
        if (!standalone(function)) continue;
        emitFunction(function);
      }
      emitTails();
      return finish();
    }
    if (mainIndex < 0) fail("没有 main");
    const Function& entry = unit.functions[static_cast<std::size_t>(mainIndex)];
    site_.file = entry.origin;
    site_.function = entry.name;
    site_.line = entry.line;
    if (!mainArgs_ && entry.body.size() == 1 && entry.body[0].kind == Stmt::Kind::Zap) {
      {
        const SiteGuard guard(*this, DebugSite{});
        emitConstStringInit();
        /* M2 触发点 (d)：任务入口把影子记录链根清零（每任务一个字，窗口私有），
           并把 __dtor_sweep 的标号存进清扫入口单元（reap(task) 钩子读它换恢复 PC）。
           清扫入口单元恒写：没有记录的映像写 0。窗口可能留着上一个任务的残值，
           钩子只把 0 认作“没得扫”，不写就会把续跑点换到垃圾标号上。 */
        if (hasDtorRecords_) {
          emit("place r0, 0");
          emit("store.64 r0, " + std::to_string(kUi + kDtorRootCell * 64));
          emit("place r0, __dtor_sweep");
        } else {
          emit("place r0, 0");
        }
        emit("store.64 r0, " + std::to_string(kUi + kDtorSweepCell * 64));
      }
      emitZap(entry.body[0].name, entry.body[0].line);
      for (Function& function : unit.functions) {
        if (&function == &entry || !standalone(function)) continue;
        emitFunction(function);
      }
      emitTails();
      return finish();
    }
    {
      /* main 外面的启动指令没有语句。不把它们记到 deRfun 那一行。 */
      const SiteGuard guard(*this, DebugSite{});
      emitAddressValue(0, kStack);
      emit("store.64 r0, " + std::to_string(kSp));
      /* M2 触发点 (d)：任务入口把影子记录链根清零（每任务一个字，窗口私有），
         并把 __dtor_sweep 的标号存进清扫入口单元（reap(task) 钩子读它换恢复 PC）。
         清扫入口单元恒写：没有记录的映像写 0。窗口可能留着上一个任务的残值，
         钩子只把 0 认作“没得扫”，不写就会把续跑点换到垃圾标号上。 */
      if (hasDtorRecords_) {
        emit("place r0, 0");
        emit("store.64 r0, " + std::to_string(kUi + kDtorRootCell * 64));
        emit("place r0, __dtor_sweep");
      } else {
        emit("place r0, 0");
      }
      emit("store.64 r0, " + std::to_string(kUi + kDtorSweepCell * 64));
      emitConstStringInit();
      if (mainArgs_) {
        emit("call __main_args");
        emit("or r1, r0, r0");
      }
      emit("call " + unit.functions[static_cast<std::size_t>(mainIndex)].label);
      emit("halt");
    }
    for (Function& function : unit.functions) {
      if (!standalone(function)) continue;
      emitFunction(function);
    }
    emitTails();
    return finish();
  }

Generated generate(Unit& unit) {
  Generator generator;
  return generator.run(unit);
}

}  // namespace obr
