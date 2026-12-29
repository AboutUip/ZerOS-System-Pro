#include "Generator.hpp"
#include "../type/Type.hpp"

#include <cstdint>
#include <cstring>

namespace obr {

namespace {
std::string legacyIntegerText(const Expr& expr) {
  if (isUnsigned(expr.type)) {
    unsigned long long value = static_cast<unsigned long long>(expr.integer);
    if (expr.type == TypeKind::UShort) value &= 65535ULL;
    else if (expr.type == TypeKind::UInt) value &= 4294967295ULL;
    return std::to_string(value);
  }
  return std::to_string(expr.integer);
}
}  // namespace

void Generator::gen(const Expr& expr) {
    if (expr.kind == Expr::Kind::LitInt) {
      emit("place r0, " + legacyIntegerText(expr));
      return;
    }
    if (expr.kind == Expr::Kind::LitFloat) {
      emit("place r0, " + floatBits(expr.number));
      return;
    }
    if (expr.kind == Expr::Kind::LitBool || expr.kind == Expr::Kind::LitChar) {
      emit("place r0, " + std::to_string(expr.integer));
      return;
    }
    if (expr.kind == Expr::Kind::LitString) {
      emitString(expr.text);
      return;
    }
    if (expr.kind == Expr::Kind::LitStringStatic) {
      if (expr.integer < 0 || expr.integer >= static_cast<long long>(stringAddresses_.size())) fail("字符串常量编号越界");
      emitAddressValue(0, stringAddresses_[static_cast<std::size_t>(expr.integer)]);
      return;
    }
    if (expr.kind == Expr::Kind::LitNull || expr.kind == Expr::Kind::LitUndefined) {
      emit("place r0, 0");
      return;
    }
    if (expr.kind == Expr::Kind::StructConst) {
      if (expr.integer < 0 || expr.integer >= static_cast<long long>(structAddresses_.size())) fail("结构体常量编号越界");
      emitAddressValue(0, structAddresses_[static_cast<std::size_t>(expr.integer)]);
      return;
    }
    if (expr.kind == Expr::Kind::ClassConst) {
      if (expr.integer < 0 || expr.integer >= static_cast<long long>(classAddresses_.size())) fail("类常量编号越界");
      emitAddressValue(0, classAddresses_[static_cast<std::size_t>(expr.integer)]);
      return;
    }
    if (expr.kind == Expr::Kind::Await) {
      gen(expr.kids[0]);
      /* 调用已经把结果留在 r0。yield 停住这颗核心，寄存器和栈都保留。 */
      emit("yield");
      return;
    }
    /* M-F：&函数名 → 代码地址（不可失败函数给适配地址）。 */
    if (expr.kind == Expr::Kind::FnAddr) {
      genFnAddress(expr);
      return;
    }
    if (expr.kind == Expr::Kind::Dispatch || expr.kind == Expr::Kind::VirtualCall) {
      emitDispatch(expr);
      return;
    }
    if (expr.kind == Expr::Kind::New) {
      genNew(expr);
      return;
    }
    if (expr.kind == Expr::Kind::Member) {
      if (expr.type == TypeKind::Struct || expr.type == TypeKind::Union || expr.type == TypeKind::Span) {
        /* 结构体/union/span 成员值：给出字段地址（值语义由拷贝点完成）。 */
        emitAddress(expr);
        return;
      }
      /* M-G：packed 结构体 / union 的成员按字节密度读（宽度 = 成员值宽）。 */
      if (expr.packedAccess) {
        emitAddress(expr);
        copy(5, 0);
        emitPackedLoad(expr.type, expr.fieldWidth);
        return;
      }
      /* 非零位移直接 lea 进 r5。偏移 0 时基址已经在 r0，仍要拷到 r5 再读。 */
      if (expr.prefix) emitAddress(expr.kids[0]);
      else gen(expr.kids[0]);
      if (expr.integer != 0) emitLea(5, 0, expr.integer);
      else copy(5, 0);
      emit("ldi.64 r0, r5");
      if (isUnsigned(expr.type)) narrow(expr.type);
      return;
    }
    if (expr.kind == Expr::Kind::Cast) {
      genCast(expr);
      return;
    }
    if (expr.kind == Expr::Kind::Name) {
      /* M-C：out/ref 形参取值经槽里的地址字（out 的取值已被 Sema 拒绝，防御同形；
         结构体/span 的「值」是块地址）。 */
      if (outModeOf(static_cast<int>(expr.integer)) != ParamMode::None) {
        emitIndirectLoad(static_cast<int>(expr.integer), expr.type);
        return;
      }
      const auto known = knownAddr_.find(locate(static_cast<int>(expr.integer)));
      if (known != knownAddr_.end()) {
        emitAddressValue(0, known->second);
        return;
      }
      loadSlot(static_cast<int>(expr.integer), expr.type);
      return;
    }
    if (expr.kind == Expr::Kind::Unary) {
      genUnary(expr);
      return;
    }
    if (expr.kind == Expr::Kind::Update) {
      genUpdate(expr);
      return;
    }
    if (expr.kind == Expr::Kind::Assign) {
      genAssign(expr);
      return;
    }
    if (expr.kind == Expr::Kind::Ternary) {
      gen(expr.kids[0]);
      truth(expr.kids[0].type);
      const std::string other = fresh("e");
      const std::string end = fresh("e");
      emit("jz r0, " + other);
      gen(expr.kids[1]);
      emit("place r1, 1");
      emit("jnz r1, " + end);
      emit(other + ":");
      gen(expr.kids[2]);
      emit(end + ":");
      return;
    }
    if (expr.kind == Expr::Kind::Call) {
      genCall(expr);
      return;
    }
    if (expr.op == Tok::And || expr.op == Tok::Or) {
      const std::string end = fresh("e");
      gen(expr.kids[0]);
      truth(expr.kids[0].type);
      emit(expr.op == Tok::And ? "jz r0, " + end : "jnz r0, " + end);
      gen(expr.kids[1]);
      truth(expr.kids[1].type);
      emit(end + ":");
      return;
    }
    /* 右边是整数立即数时直接 place 进 r2。两边都安静时也直接进 r1/r2，不再经 r0 拷一次。 */
    if (expr.op != Tok::LBracket && expr.kids.size() >= 2 && expr.kids[1].kind == Expr::Kind::LitInt
      && expr.kids[0].type != TypeKind::Float && expr.kids[0].type != TypeKind::Double
      && expr.kids[1].type != TypeKind::Float && expr.kids[1].type != TypeKind::Double
      && expr.type != TypeKind::Float && expr.type != TypeKind::Double
      && expr.type != TypeKind::String && expr.kids[0].type != TypeKind::String) {
      if (!tryEmitInto(expr.kids[0], 1)) {
        gen(expr.kids[0]);
        copy(1, 0);
      }
      emit("place r2, " + legacyIntegerText(expr.kids[1]));
      arith(expr.op, expr.kids[0].type, expr.kids[1].type, expr.type);
      return;
    }
    if (expr.op != Tok::LBracket && expr.kids.size() >= 2 && calm(expr.kids[0]) && calm(expr.kids[1])) {
      if (!tryEmitInto(expr.kids[0], 1)) {
        gen(expr.kids[0]);
        copy(1, 0);
      }
      if (!tryEmitInto(expr.kids[1], 2)) {
        gen(expr.kids[1]);
        copy(2, 0);
      }
      arith(expr.op, expr.kids[0].type, expr.kids[1].type, expr.type);
      return;
    }
    if (expr.op == Tok::LBracket && expr.kids[0].type == TypeKind::Map) {
      emitMapSubscript(expr.kids[0], expr.kids[1], nullptr);
      if (isUnsigned(expr.type)) narrow(expr.type);
      return;
    }
    if (expr.op == Tok::LBracket && expr.kids[0].type == TypeKind::Set) fail("集合没有下标");
    if (expr.op == Tok::LBracket && collection(expr.kids[0].type)) {
      emitElementAddress(expr.kids[0], expr.kids[1]);
      emit("ldi.64 r0, r0");
      if (isUnsigned(expr.type)) narrow(expr.type);
      return;
    }
    /* M-B：span 下标取元素（八位组密度，步长 = 值宽度），越界失败值。 */
    if (expr.op == Tok::LBracket && expr.kids[0].type == TypeKind::Span) {
      emitSpanIndexAddress(expr.kids[0], expr.kids[1]);
      copy(5, 0);
      emitSpanLoad(expr.type);
      frameHeld_ = false;
      return;
    }
    /* 字符串下标：一个标量。越界和 sub 同一条路。 */
    if (expr.op == Tok::LBracket) {
      emitStringCharAt(expr.kids[0], expr.kids[1]);
      return;
    }
    gen(expr.kids[0]);
    const int saved = words_ + temp_;
    hold();
    storeSlot(saved, expr.kids[0].type == TypeKind::Float || expr.kids[0].type == TypeKind::Double ? expr.kids[0].type : TypeKind::Long);
    gen(expr.kids[1]);
    copy(2, 0);
    loadSlot(saved, expr.kids[0].type == TypeKind::Float || expr.kids[0].type == TypeKind::Double ? expr.kids[0].type : TypeKind::Long);
    copy(1, 0);
    release();
    arith(expr.op, expr.kids[0].type, expr.kids[1].type, expr.type);
  }

void Generator::genCallDeref(const Expr& expr) {
        gen(expr.kids[0]);
        if (collection(expr.kids[0].type)) {
          markCollect();
          emit("place r1, 0");
          emit("eq r1, r0, r1");
          emit("jnz r1, obrhalt");
        }
        emit("ldi.64 r0, r0");
        return;
      }

void Generator::genCallFailOf(const Expr& expr) {
        /* fail.of(status[, note])（M3）：堆上构造 fail 对象。 */
        gen(expr.kids[0]);
        emitFailAlloc();
        if (expr.kids.size() > 1) {
          const int ref = words_ + temp_;
          hold();
          storeSlot(ref, TypeKind::Long);
          gen(expr.kids[1]);
          const int note = words_ + temp_;
          hold();
          storeSlot(note, TypeKind::Long);
          loadSlot(note, TypeKind::Long);
          emit("or r1, r0, r0");
          loadSlot(ref, TypeKind::Long);
          emit("place r5, 192");
          emit("add r5, r0, r5");
          emit("sti.64 r1, r5");
          loadSlot(ref, TypeKind::Long);
          release();
          release();
          frameHeld_ = false;
        }
        return;
      }

void Generator::genCallStruct(const Expr& expr, const Function& target) {
        if (!target.opcode.empty()) fail("指令函数不能收结构体参数或返回结构体");
        std::vector<int> slots;
        std::vector<TypeKind> kinds;
        int held = 0;
        int scratchWords = 0;
        int scratchAddr = -1;
        if (target.ret == TypeKind::Struct || target.ret == TypeKind::Union || target.ret == TypeKind::Span) {
          /* 调用方没给落点（单独一条语句、只要失败值）时，自己留一块临时字，调用完就丢掉。 */
          int dest = structDestSlot_;
          if (dest < 0) {
            const int count = target.ret == TypeKind::Span ? 2
              : target.ret == TypeKind::Union ? unionWords(target.retName) : structWords(target.retName);
            const int block = words_ + temp_;
            for (int j = 0; j < count; j += 1) hold();
            scratchAddr = words_ + temp_;
            hold();
            address(block);
            copy(0, 5);
            storeSlot(scratchAddr, TypeKind::Long);
            dest = scratchAddr;
            scratchWords = count;
          }
          slots.push_back(dest);
          kinds.push_back(TypeKind::Long);
        }
        for (std::size_t index = 0; index < expr.kids.size(); index += 1) {
          const Expr& argument = expr.kids[index];
          const Param& param = target.params[index];
          /* M-C：out/ref 实参是一个地址字（结构体/span 出参也一样），不展平。 */
          if (param.mode != ParamMode::None) {
            emitArgAddress(argument);
            const int saved = words_ + temp_;
            hold();
            storeSlot(saved, TypeKind::Long);
            slots.push_back(saved);
            kinds.push_back(TypeKind::Long);
            held += 1;
            continue;
          }
          if (argument.type == TypeKind::Struct || argument.type == TypeKind::Union || argument.type == TypeKind::Span) {
            const std::size_t before = slots.size();
            pushStructArgWords(argument, slots, kinds);
            held += static_cast<int>(slots.size() - before);
            continue;
          }
          const TypeKind want = param.type;
          const TypeKind kind = want == TypeKind::Float || want == TypeKind::Double ? want : TypeKind::Long;
          gen(argument);
          if ((want == TypeKind::Float || want == TypeKind::Double) && argument.type != TypeKind::Float && argument.type != TypeKind::Double) {
            emit("itof r0, r0");
          }
          const int saved = words_ + temp_;
          hold();
          storeSlot(saved, kind);
          slots.push_back(saved);
          kinds.push_back(kind);
          held += 1;
        }
        emitIntegerCall(target.label, slots, kinds);
        temp_ -= held;
        if (target.fails) emitFailCheck(expr.ctorChain);
        if (scratchAddr >= 0) {
          loadSlot(scratchAddr, TypeKind::Long);
          release();
          for (int j = 0; j < scratchWords; j += 1) release();
        }
        return;
      }

void Generator::emitMoveBytes(const Expr& expr, const Function& target) {
  (void)target;
  int slots[3] = {-1, -1, -1};
  for (std::size_t index = 0; index < 3; index += 1) {
    gen(expr.kids[index]);
    const int slot = words_ + temp_;
    hold();
    storeSlot(slot, TypeKind::Long);
    slots[index] = slot;
  }
  const std::string bad = fresh("mbad");
  const std::string done = fresh("mbdone");
  auto checkAddress = [&](int slot, int reg) {
    loadSlot(slot, TypeKind::Long);
    copy(reg, 0);
    emit("place r5, 0");
    emit("lt r6, r" + std::to_string(reg) + ", r5");
    emit("jnz r6, " + bad);
    emit("place r5, 1152921504606846975");
    emit("gt r6, r" + std::to_string(reg) + ", r5");
    emit("jnz r6, " + bad);
  };
  checkAddress(slots[0], 1);
  checkAddress(slots[1], 2);
  emit("place r5, 3");
  emit("shl r1, r1, r5");
  emit("shl r2, r2, r5");
  loadSlot(slots[2], TypeKind::Long);
  copy(3, 0);
  /* 地址已在 u64 半区内折成位地址，未溢出；count 的既有范围/重叠语义交给 move。 */
  emit("move r0, r1, r2, r3");
  emit("place r6, 1");
  emit("jnz r6, " + done);
  emit(bad + ":");
  emit("place r0, -22");
  emit(done + ":");
  temp_ -= 3;
  frameHeld_ = false;
}

void Generator::genCall(const Expr& expr) {
      if (expr.integer == -2) {
        genCallDeref(expr);
        return;
      }
      if (expr.integer == -7) {
        genCallFailOf(expr);
        return;
      }
      /* M-F：函数指针间接调用（-30；kids[0] 是被调值，其余是实参）。 */
      if (expr.integer == -30) {
        genCallFn(expr);
        return;
      }
      /* M-B：span 构造/子切片裸值位置（赋值/传参/返回都走 emitStructValueTo 的直写）：
         这里落临时块，值 = 块地址（与结构体值同一约定）。 */
      if (expr.integer == -12) {
        emitStringSub(expr);
        return;
      }
      if (expr.integer == -10 || expr.integer == -11) {
        const int block = words_ + temp_;
        hold();
        hold();
        const int dst = words_ + temp_;
        hold();
        address(block);
        copy(0, 5);
        storeSlot(dst, TypeKind::Long);
        if (expr.integer == -10) emitSpanCtorTo(expr, dst);
        else emitSpanSubTo(expr, dst);
        release();
        address(block);
        copy(0, 5);
        release();
        release();
        frameHeld_ = false;
        return;
      }
      if (expr.integer <= -20 && expr.integer >= -26) {
        emitCollectMethod(expr);
        if (isUnsigned(expr.type)) narrow(expr.type);
        return;
      }
      const Function& target = (*functions_)[static_cast<std::size_t>(expr.integer)];
      if (target.name == "memory::moveBytes") {
        emitMoveBytes(expr, target);
        return;
      }
      /* 结构体值传递（缺口 1/2/3 收口）：结构体实参展平成字；结构体返回走隐藏目的地址。
         M-B：span 两字值同一路（值语义 = 结构体值语义）。
         M-C：out/ref 实参是一个地址字，不参与展平判定。 */
      bool structCall = target.ret == TypeKind::Struct || target.ret == TypeKind::Union || target.ret == TypeKind::Span;
      for (std::size_t index = 0; index < expr.kids.size(); index += 1) {
        const Expr& argument = expr.kids[index];
        if (target.params[index].mode == ParamMode::None && (argument.type == TypeKind::Struct || argument.type == TypeKind::Union || argument.type == TypeKind::Span)) structCall = true;
      }
      if (structCall) {
        genCallStruct(expr, target);
        return;
      }
      if (target.opcode == "library") {
        emitLibrary(expr, target);
        return;
      }
      if (target.opcode.empty() && inlineable(static_cast<int>(expr.integer))) {
        emitInline(expr, target);
        return;
      }
      if (target.opcode == "inbox" || target.opcode == "take") {
        gen(expr.kids[0]);
        copy(2, 0);
        emit(target.opcode + " r0, r1");
        emit("sti.64 r1, r2");
        frameHeld_ = false;
        return;
      }
      std::vector<int> slots(expr.kids.size(), -1);
      std::vector<TypeKind> kinds(expr.kids.size(), TypeKind::Long);
      std::vector<int> direct(expr.kids.size(), 0);
      for (std::size_t index = 0; index < expr.kids.size(); index += 1) {
        const Expr& argument = expr.kids[index];
        const TypeKind want = target.params[index].type;
        kinds[index] = want == TypeKind::Float || want == TypeKind::Double ? want : TypeKind::Long;
        /* M-C：out/ref 实参传位置（地址字），与 `T*` + `&x` 同槽。 */
        if (target.params[index].mode != ParamMode::None) {
          emitArgAddress(argument);
          const int saved = words_ + temp_;
          hold();
          storeSlot(saved, TypeKind::Long);
          slots[index] = saved;
          continue;
        }
        if (!target.opcode.empty() && argument.kind == Expr::Kind::LitInt && want != TypeKind::Float && want != TypeKind::Double) {
          direct[index] = 1;
          continue;
        }
        if (!target.opcode.empty() && calm(argument)) continue;
        gen(argument);
        if ((want == TypeKind::Float || want == TypeKind::Double) && argument.type != TypeKind::Float && argument.type != TypeKind::Double) {
          emit("itof r0, r0");
        }
        const int saved = words_ + temp_;
        hold();
        storeSlot(saved, kinds[index]);
        slots[index] = saved;
      }
      auto materialize = [&](int index, int dest) {
        if (direct[static_cast<std::size_t>(index)] == 1) return;
        const std::size_t at = static_cast<std::size_t>(index);
        if (slots[at] < 0) {
          const Expr& argument = expr.kids[at];
          gen(argument);
          if ((kinds[at] == TypeKind::Float || kinds[at] == TypeKind::Double) && argument.type != TypeKind::Float && argument.type != TypeKind::Double) {
            emit("itof r0, r0");
          }
        } else {
          loadSlot(slots[at], kinds[at]);
        }
        copy(dest, 0);
      };
      auto plant = [&](int count) {
        for (int index = 0; index < count; index += 1) {
          if (direct[static_cast<std::size_t>(index)] != 1) continue;
          const int reg = target.opcode.empty() ? index + 1 : target.opcodeArg0 + index;
          emit("place r" + std::to_string(reg) + ", " + legacyIntegerText(expr.kids[static_cast<std::size_t>(index)]));
        }
      };
      if (!target.opcode.empty()) {
        std::vector<int> early;
        std::vector<int> late;
        for (int index = 0; index < static_cast<int>(slots.size()); index += 1) {
          const int reg = target.opcodeArg0 + index;
          if (reg == 1 || reg == 2 || reg == 3) early.push_back(index);
          else late.push_back(index);
        }
        for (const int index : early) materialize(index, target.opcodeArg0 + index);
        std::vector<int> parked;
        int spare = 6;
        for (int index = 0; index + 1 < static_cast<int>(late.size()); index += 1) {
          const int arg = late[static_cast<std::size_t>(index)];
          if (direct[static_cast<std::size_t>(arg)] == 1) {
            parked.push_back(-1);
            continue;
          }
          materialize(arg, spare);
          parked.push_back(spare);
          spare += 1;
        }
        if (!late.empty() && direct[static_cast<std::size_t>(late.back())] != 1) {
          const int arg = late.back();
          materialize(arg, target.opcodeArg0 + arg);
        }
        for (int index = 0; index < static_cast<int>(parked.size()); index += 1) {
          const int from = parked[static_cast<std::size_t>(index)];
          if (from < 0) continue;
          const int arg = late[static_cast<std::size_t>(index)];
          copy(target.opcodeArg0 + arg, from);
        }
        plant(static_cast<int>(slots.size()));
        std::string line = target.opcode;
        bool first = true;
        auto add = [&](const std::string& reg) {
          line += first ? " " + reg : ", " + reg;
          first = false;
        };
        if (target.opcodeResultR6) add("r6");
        else if (target.opcodeArg0 == 1 && !target.opcodeCopyLast) add("r0");
        for (int index = 0; index < static_cast<int>(slots.size()); index += 1) {
          add("r" + std::to_string(target.opcodeArg0 + index));
        }
        emit(line);
        if (target.opcodeResultR6) copy(0, 6);
        else if (target.opcodeCopyLast && !slots.empty()) copy(0, target.opcodeArg0 + static_cast<int>(slots.size()) - 1);
        int spilled = 0;
        for (const int slot : slots) {
          if (slot >= 0) spilled += 1;
        }
        temp_ -= spilled;
        frameHeld_ = false;
        return;
      }
      emitIntegerCall((*functions_)[static_cast<std::size_t>(expr.integer)].label, slots, kinds);
      temp_ -= static_cast<int>(slots.size());
      if (target.fails) emitFailCheck(expr.ctorChain);
      return;
    }

void Generator::genNew(const Expr& expr) {
      if (expr.integer == -6) {
        emitCollectNew(expr);
        return;
      }
      const ClassDecl* decl = nullptr;
      if (classes_ != nullptr) {
        for (const ClassDecl& item : *classes_) {
          if (item.name == expr.text) decl = &item;
        }
      }
      if (decl == nullptr) fail("没有类 " + expr.text);
      const int words = decl->headerWords + static_cast<int>(decl->fields.size());
      const int allocated = words < 1 ? 1 : words;
      const int bits = allocated * 64;
      const std::string ready = fresh("e");
      emit("load.64 r4, " + std::to_string(kHeapPtr));
      emit("place r5, 0");
      emit("eq r0, r4, r5");
      emit("jz r0, " + ready);
      emitAddressValue(4, kHeap);
      emit(ready + ":");
      copy(0, 4);
      emit("place r1, " + std::to_string(bits));
      emit("add r4, r4, r1");
      emit("store.64 r4, " + std::to_string(kHeapPtr));
      const int base = words_ + temp_;
      hold();
      storeSlot(base, TypeKind::Long);
      for (int index = 0; index < allocated; index += 1) {
        loadSlot(base, TypeKind::Long);
        emit("place r1, 0");
        emit("place r5, " + std::to_string(index * 64));
        emit("add r5, r0, r5");
        emit("sti.64 r1, r5");
      }
      if (decl->headerWords > 0) {
        loadSlot(base, TypeKind::Long);
        emit("place r1, " + std::to_string(decl->id));
        emit("sti.64 r1, r0");
      }
      if (expr.integer >= 0) {
        const Function& target = (*functions_)[static_cast<std::size_t>(expr.integer)];
        std::vector<int> params;
        std::vector<TypeKind> paramKinds;
        params.push_back(base);
        paramKinds.push_back(TypeKind::Long);
        int held = 0;
        for (std::size_t index = 0; index < expr.kids.size(); index += 1) {
          const Expr& argument = expr.kids[index];
          /* M-C：构造的 out/ref 实参传位置（params[0] 是 this）。 */
          if (target.params[index + 1].mode != ParamMode::None) {
            emitArgAddress(argument);
            const int saved = words_ + temp_;
            hold();
            storeSlot(saved, TypeKind::Long);
            params.push_back(saved);
            paramKinds.push_back(TypeKind::Long);
            held += 1;
            continue;
          }
          if (argument.type == TypeKind::Struct || argument.type == TypeKind::Union || argument.type == TypeKind::Span) {
            const std::size_t before = params.size();
            pushStructArgWords(argument, params, paramKinds);
            held += static_cast<int>(params.size() - before);
            continue;
          }
          gen(argument);
          const int saved = words_ + temp_;
          hold();
          storeSlot(saved, TypeKind::Long);
          params.push_back(saved);
          paramKinds.push_back(TypeKind::Long);
          held += 1;
        }
        emitIntegerCall(target.label, params, paramKinds);
        temp_ -= held;
        /* 可失败构造（M3 收口）：new 是可失败操作，失败时 r0 = 0、r1 = fail。 */
        if (target.fails) emitFailCheck();
      }
      loadSlot(base, TypeKind::Long);
      release();
      frameHeld_ = false;
      return;
    }

void Generator::genCast(const Expr& expr) {
      if (expr.type == TypeKind::Ptr && !expr.kids.empty() && expr.kids[0].kind == Expr::Kind::LitInt) {
        emitAddressValue(0, expr.kids[0].integer);
        return;
      }
      gen(expr.kids[0]);
      /* -5 是 Sema 标的类引用向下强转：按对象头 class ID 做运行时检查。
         检查失败先 halt；M3 落地失败值后这里改抛出，不再停机。 */
      if (expr.integer == -5) {
        const int refSlot = words_ + temp_;
        hold();
        storeSlot(refSlot, TypeKind::Long);
        const std::string done = fresh("e");
        emit("jz r0, " + done);
        bool emitted = false;
        for (const ClassDecl& decl : *classes_) {
          if (decl.id <= 0) continue;
          if (decl.name != expr.typeName && !classDerivesFrom(decl.name, expr.typeName)) continue;
          const std::string next = fresh("e");
          loadSlot(refSlot, TypeKind::Long);
          emit("ldi.64 r0, r0");
          emit("place r1, " + std::to_string(decl.id));
          emit("eq r0, r0, r1");
          emit("jz r0, " + next);
          emit("place r1, 1");
          emit("jnz r1, " + done);
          emit(next + ":");
          emitted = true;
        }
        if (!emitted) fail("强转检查没有可比的 class ID " + expr.typeName);
        /* 检查失败停机，rax 是 -1 与成功区分（M3 后改为抛失败值）。 */
        emit("place r0, -1");
        emit("halt");
        emit(done + ":");
        loadSlot(refSlot, TypeKind::Long);
        release();
        frameHeld_ = false;
      }
      castValue(expr.kids[0].type, expr.type);
      return;
    }

void Generator::genUnary(const Expr& expr) {
      if (expr.op == Tok::BitAnd) {
        /* M-C：&x 对 out/ref 形参给出它指向的位置（槽里的地址字），与 `T*` + `&x` 互调。 */
        if (outModeOf(static_cast<int>(expr.integer)) != ParamMode::None) {
          loadSlot(static_cast<int>(expr.integer), TypeKind::Long);
          return;
        }
        emitSlotAddress(static_cast<int>(expr.integer));
        return;
      }
      if (expr.op == Tok::Star) {
        if (expr.type == TypeKind::Struct || expr.type == TypeKind::Union || expr.type == TypeKind::Span) {
          /* *指针 的结构体/span 值：指针值就是两字块地址。 */
          gen(expr.kids[0]);
          return;
        }
        if (tryScaled(expr.kids[0], nullptr, expr.type)) return;
        /* M-D：volatile 指针不折叠常量地址（Fold 已关），经 vld. 面逐条读。 */
        long long addr = 0;
        if (constantPtr(expr.kids[0], addr)) {
          emit(std::string(loadAbs(expr.type)) + " r0, " + std::to_string(addr));
          return;
        }
        gen(expr.kids[0]);
        copy(5, 0);
        emitLoad(expr.type, expr.kids[0].volatilePointee);
        return;
      }
      gen(expr.kids[0]);
      if (expr.op == Tok::Not) {
        truth(expr.kids[0].type);
        emit("place r1, 0");
        emit("eq r0, r0, r1");
        return;
      }
      if (expr.op == Tok::Plus) return;
      if (expr.op == Tok::Minus) {
        if (expr.type == TypeKind::Float || expr.type == TypeKind::Double) {
          emit("place r1, " + floatBits(0));
          emit("fsub r0, r1, r0");
        } else {
          emit("place r1, 0");
          emit("sub r0, r1, r0");
          if (isUnsigned(expr.type)) narrow(expr.type);
        }
        return;
      }
      if (isUnsigned(expr.type)) {
        emit("not r0, r0");
        narrow(expr.type);
        return;
      }
      emit("place r1, 4294967295");
      emit("and r0, r0, r1");
      emit("place r1, 2147483648");
      emit("lt r2, r0, r1");
      const std::string done = fresh("e");
      emit("jnz r2, " + done);
      emit("place r1, 4294967296");
      emit("sub r0, r0, r1");
      emit(done + ":");
      emit("not r0, r0");
      return;
    }

void Generator::genUpdate(const Expr& expr) {
      const Expr& target = expr.kids[0];
      if (target.kind == Expr::Kind::Name) {
        /* M-C：ref 形参的 ++ / -- 经地址字读改写（out 已被 Sema 拒——要读旧值）。 */
        const ParamMode mode = outModeOf(static_cast<int>(target.integer));
        if (mode != ParamMode::None) emitIndirectLoad(static_cast<int>(target.integer), target.type);
        else loadSlot(static_cast<int>(target.integer), target.type);
        if (!expr.prefix) {
          const int saved = words_ + temp_;
          hold();
          storeSlot(saved, target.type);
        }
        if (target.type == TypeKind::Float || target.type == TypeKind::Double) {
          emit("place r1, " + floatBits(1));
          emit(expr.op == Tok::PlusPlus ? "fadd r0, r0, r1" : "fsub r0, r0, r1");
        } else {
          emit("place r1, 1");
          emit(expr.op == Tok::PlusPlus ? "add r0, r0, r1" : "sub r0, r0, r1");
          narrow(target.type);
        }
        if (mode != ParamMode::None) emitIndirectStore(static_cast<int>(target.integer), target.type);
        else storeSlot(static_cast<int>(target.integer), target.type);
        knownAddr_.erase(locate(static_cast<int>(target.integer)));
        if (!expr.prefix) {
          loadSlot(words_ + temp_ - 1, target.type);
          release();
        }
        return;
      }

      const bool pointer = target.kind == Expr::Kind::Unary && target.op == Tok::Star;
      const bool span = target.kind == Expr::Kind::Binary && target.op == Tok::LBracket
        && !target.kids.empty() && target.kids[0].type == TypeKind::Span;
      const int address = words_ + temp_;
      hold();
      /* 下标的 base/index 先各算一次，再定位列表元素；index 内 push 扩容不会让缓存地址失效。 */
      if (target.kind == Expr::Kind::Binary && target.op == Tok::LBracket) {
        if (span) emitSpanIndexAddress(target.kids[0], target.kids[1]);
        else emitElementAddress(target.kids[0], target.kids[1]);
      } else {
        emitAddress(target);
      }
      storeSlot(address, TypeKind::Long);
      copy(5, 0);
      if (pointer) emitLoad(target.type, target.kids[0].volatilePointee);
      else if (span) emitSpanLoad(target.type);
      else if (target.packedAccess) emitPackedLoad(target.type, target.fieldWidth);
      else emit("ldi.64 r0, r5");

      int saved = 0;
      if (!expr.prefix) {
        saved = words_ + temp_;
        hold();
        storeSlot(saved, target.type);
      }
      if (target.type == TypeKind::Float || target.type == TypeKind::Double) {
        emit("place r1, " + floatBits(1));
        emit(expr.op == Tok::PlusPlus ? "fadd r0, r0, r1" : "fsub r0, r0, r1");
      } else {
        emit("place r1, 1");
        emit(expr.op == Tok::PlusPlus ? "add r0, r0, r1" : "sub r0, r0, r1");
        truncate(target.type);
      }
      copy(1, 0);
      loadSlot(address, TypeKind::Long);
      copy(5, 0);
      copy(0, 1);
      if (pointer) emitStore(target.type, target.kids[0].volatilePointee);
      else if (span) emitSpanStore(target.type);
      else if (target.packedAccess) emitPackedStore(target.type, target.fieldWidth);
      else emit("sti.64 r0, r5");
      if (!expr.prefix) {
        loadSlot(saved, target.type);
        release();
      }
      release();
      frameHeld_ = false;
    }

namespace {
Tok compoundOperator(Tok op) {
  switch (op) {
    case Tok::PlusEq: return Tok::Plus;
    case Tok::MinusEq: return Tok::Minus;
    case Tok::StarEq: return Tok::Star;
    case Tok::SlashEq: return Tok::Slash;
    case Tok::PercentEq: return Tok::Percent;
    default: fail("不支持的复合赋值运算符");
  }
}
}

// 字段、集合槽和解引用都不是局部变量。先确定目标并读取旧值，再计算右侧；
// 右侧可以调用函数或改动同一对象，不能在写回时再次求值左侧表达式。
void Generator::genCompoundLocation(const Expr& expr) {
  const Expr& lhs = expr.kids[0];
  const Expr& rhs = expr.kids[1];
  const bool pointer = lhs.kind == Expr::Kind::Unary;
  const bool vol = pointer && lhs.kids[0].volatilePointee;
  const bool list = lhs.kind == Expr::Kind::Binary && lhs.kids[0].type == TypeKind::List;
  const int target = words_ + temp_;
  hold();
  if (list) {
    // push 可能搬迁列表数据，因此保留对象和下标，而非即将失效的元素地址。
    hold();
    gen(lhs.kids[0]);
    storeSlot(target, TypeKind::Long);
    gen(lhs.kids[1]);
    storeSlot(target + 1, TypeKind::Long);
    copy(1, 0);
    loadSlot(target, TypeKind::Long);
    emitListElementAddress();
  } else {
    if (lhs.kind == Expr::Kind::Binary) emitElementAddress(lhs.kids[0], lhs.kids[1]);
    else emitAddress(lhs);
    storeSlot(target, TypeKind::Long);
  }
  copy(5, 0);
  if (pointer) emitLoad(lhs.type, vol);
  else if (lhs.packedAccess) emitPackedLoad(lhs.type, lhs.fieldWidth);
  else emit("ldi.64 r0, r5");

  const int saved = words_ + temp_;
  hold();
  storeSlot(saved, TypeKind::Long);
  gen(rhs);
  copy(2, 0);
  loadSlot(saved, TypeKind::Long);
  copy(1, 0);
  arith(compoundOperator(expr.op), lhs.type, rhs.type, expr.type);
  // 先按目标位宽落位，保证表达式结果与随后从同一字段读到的值一致。
  storeSlot(saved, expr.type);
  if (list) {
    loadSlot(target + 1, TypeKind::Long);
    copy(1, 0);
  }
  loadSlot(target, TypeKind::Long);
  if (list) emitListElementAddress();
  copy(1, 0);
  loadSlot(saved, expr.type);
  copy(5, 1);
  release();
  if (list) release();
  release();
  if (pointer) emitStore(lhs.type, vol);
  else if (lhs.packedAccess) emitPackedStore(lhs.type, lhs.fieldWidth);
  else emit("sti.64 r0, r5");
  frameHeld_ = false;
}

void Generator::genAssign(const Expr& expr) {
      if (expr.kids[0].kind == Expr::Kind::Binary && expr.kids[0].op == Tok::LBracket
        && !expr.kids[0].kids.empty() && expr.kids[0].kids[0].type == TypeKind::Set) {
        fail("集合没有下标");
      }
      /* 映射下标赋值就是 put：已有的键换值，没有的键放进去。要放在结构体整值赋值之前，
         否则会把映射当成数组去算元素地址。 */
      if (expr.kids[0].kind == Expr::Kind::Binary && expr.kids[0].op == Tok::LBracket
        && !expr.kids[0].kids.empty() && expr.kids[0].kids[0].type == TypeKind::Map) {
        if (expr.op != Tok::Assign) fail("map 下标赋值只支持 =");
        emitMapSubscript(expr.kids[0].kids[0], expr.kids[0].kids[1], &expr.kids[1]);
        return;
      }
      if (expr.op != Tok::Assign && expr.kids[0].kind != Expr::Kind::Name) {
        genCompoundLocation(expr);
        return;
      }
      if (expr.type == TypeKind::Struct || expr.type == TypeKind::Union || expr.type == TypeKind::Span) {
        const int words = valueWordsOf(expr.kids[0]);
        (void)words;
        if (expr.kids[0].kind == Expr::Kind::Binary && expr.kids[0].op == Tok::LBracket) {
          /* 集合槽存装箱引用（缺口 1 收口）：值拷到堆上副本，槽里放引用。
             照普通下标赋值的槽形态：引用停 r1、元素地址停 r5，中间不用 loadSlot 覆盖。 */
          emitStructBoxValue(expr.kids[1]);
          const int ref = words_ + temp_;
          hold();
          storeSlot(ref, TypeKind::Long);
          emitElementAddress(expr.kids[0].kids[0], expr.kids[0].kids[1]);
          const int address = words_ + temp_;
          hold();
          storeSlot(address, TypeKind::Long);
          loadSlot(ref, TypeKind::Long);
          copy(1, 0);
          loadSlot(address, TypeKind::Long);
          copy(5, 0);
          copy(0, 1);
          release();
          release();
          emit("sti.64 r0, r5");
          frameHeld_ = false;
          return;
        }
        /* 结构体整值赋值 = 值拷贝（缺口 2 收口）：变量/字段/指针目标都按地址拷。 */
        emitAddress(expr.kids[0]);
        const int dst = words_ + temp_;
        hold();
        storeSlot(dst, TypeKind::Long);
        emitStructValueTo(expr.kids[1], dst);
        release();
        frameHeld_ = false;
        return;
      }
      if (expr.kids[0].kind == Expr::Kind::Binary && expr.kids[0].op == Tok::LBracket) {
        /* M-B：span 下标写元素（八位组密度，步长 = 值宽度），越界失败值。 */
        if (expr.kids[0].kids[0].type == TypeKind::Span) {
          gen(expr.kids[1]);
          if ((expr.type == TypeKind::Float || expr.type == TypeKind::Double)
            && expr.kids[1].type != TypeKind::Float && expr.kids[1].type != TypeKind::Double) {
            emit("itof r0, r0");
          }
          const int saved = words_ + temp_;
          hold();
          storeSlot(saved, TypeKind::Long);
          emitSpanIndexAddress(expr.kids[0].kids[0], expr.kids[0].kids[1]);
          copy(1, 0);
          loadSlot(saved, TypeKind::Long);
          copy(5, 1);
          release();
          emitSpanStore(expr.type);
          frameHeld_ = false;
          return;
        }
        gen(expr.kids[1]);
        const int saved = words_ + temp_;
        hold();
        storeSlot(saved, TypeKind::Long);
        emitElementAddress(expr.kids[0].kids[0], expr.kids[0].kids[1]);
        const int address = words_ + temp_;
        hold();
        storeSlot(address, TypeKind::Long);
        loadSlot(saved, TypeKind::Long);
        copy(1, 0);
        loadSlot(address, TypeKind::Long);
        copy(5, 0);
        copy(0, 1);
        release();
        release();
        emit("sti.64 r0, r5");
        frameHeld_ = false;
        return;
      }
      if (expr.kids[0].kind == Expr::Kind::Member) {
        const Expr& field = expr.kids[0];
        gen(expr.kids[1]);
        if (field.packedAccess && (expr.type == TypeKind::Float || expr.type == TypeKind::Double)
          && expr.kids[1].type != TypeKind::Float && expr.kids[1].type != TypeKind::Double) {
          emit("itof r0, r0");
        }
        const int saved = words_ + temp_;
        hold();
        storeSlot(saved, TypeKind::Long);
        emitAddress(field);
        copy(1, 0);
        loadSlot(saved, TypeKind::Long);
        release();
        copy(5, 1);
        /* M-G：packed 结构体 / union 的成员按字节密度写（宽度 = 成员值宽）。 */
        if (field.packedAccess) emitPackedStore(field.type, field.fieldWidth);
        else emit("sti.64 r0, r5");
        frameHeld_ = false;
        return;
      }
      if (expr.kids[0].kind == Expr::Kind::Unary && expr.kids[0].op == Tok::Star) {
        /* M-D：volatile 解引用经 vld./vst. 面读写（Peephole 全屏蔽）。 */
        const bool vol = expr.kids[0].kids[0].volatilePointee;
        if (tryScaled(expr.kids[0].kids[0], &expr.kids[1], expr.kids[0].type)) return;
        long long addr = 0;
        if (constantPtr(expr.kids[0].kids[0], addr)) {
          gen(expr.kids[1]);
          if ((expr.type == TypeKind::Float || expr.type == TypeKind::Double) && expr.kids[1].type != TypeKind::Float && expr.kids[1].type != TypeKind::Double) {
            emit("itof r0, r0");
          }
          emit(std::string(storeAbs(expr.type)) + " r0, " + std::to_string(addr));
          return;
        }
        gen(expr.kids[1]);
        const int saved = words_ + temp_;
        hold();
        storeSlot(saved, TypeKind::Long);
        gen(expr.kids[0].kids[0]);
        copy(1, 0);
        loadSlot(saved, TypeKind::Long);
        release();
        copy(5, 1);
        emitStore(expr.type, vol);
        return;
      }
      if (expr.op == Tok::Assign) {
        gen(expr.kids[1]);
        if ((expr.type == TypeKind::Float || expr.type == TypeKind::Double) && expr.kids[1].type != TypeKind::Float && expr.kids[1].type != TypeKind::Double) {
          emit("itof r0, r0");
        }
        if (integerNarrowing(expr.kids[1].type, expr.type)) truncate(expr.type);
        if (expr.kids[0].kind == Expr::Kind::Name) {
          /* M-C：out/ref 形参目标经槽里的地址字写（与 `*p = v` 同一指令形状）。 */
          if (outModeOf(static_cast<int>(expr.kids[0].integer)) != ParamMode::None) {
            emitIndirectStore(static_cast<int>(expr.kids[0].integer), expr.type);
            return;
          }
          long long addr = 0;
          if (constantPtr(expr.kids[1], addr)) {
            remember(static_cast<int>(expr.kids[0].integer), expr.kids[1]);
            return;
          }
          remember(static_cast<int>(expr.kids[0].integer), expr.kids[1]);
        }
        storeSlot(static_cast<int>(expr.kids[0].integer), expr.type);
        return;
      }
      /* 复合赋值：读旧值、算、写回。ref 形参经地址字读改写（out 已被 Sema 拒）。
         旧值装载进 r1（arith 的左操作数位）、右值进 r2。 */
      const ParamMode compound = outModeOf(static_cast<int>(expr.kids[0].integer));
      if (compound != ParamMode::None) emitIndirectLoad(static_cast<int>(expr.kids[0].integer), expr.kids[0].type);
      else loadSlot(static_cast<int>(expr.kids[0].integer), expr.kids[0].type);
      const int saved = words_ + temp_;
      hold();
      storeSlot(saved, TypeKind::Long);
      gen(expr.kids[1]);
      copy(2, 0);
      loadSlot(saved, TypeKind::Long);
      copy(1, 0);
      release();
      arith(compoundOperator(expr.op), expr.kids[0].type, expr.kids[1].type, expr.type);
      if (compound != ParamMode::None) emitIndirectStore(static_cast<int>(expr.kids[0].integer), expr.type);
      else storeSlot(static_cast<int>(expr.kids[0].integer), expr.type);
      return;
    }

void Generator::arith(Tok op, TypeKind left, TypeKind right, TypeKind result) {
    if (result == TypeKind::String && op == Tok::Plus) {
      // boxChar 和堆分配都会借用 r1、r2。每次装箱前保存另一侧，
      // 两边都是 char 时第二次保存的是刚刚装好的左串。
      if (left == TypeKind::Char) {
        const int saved = keep(2);
        copy(0, 1);
        boxChar();
        copy(1, 0);
        loadSlot(saved, TypeKind::Long);
        copy(2, 0);
        release();
      }
      if (right == TypeKind::Char) {
        const int saved = keep(1);
        copy(0, 2);
        boxChar();
        copy(2, 0);
        loadSlot(saved, TypeKind::Long);
        copy(1, 0);
        release();
      }
      concat();
      return;
    }
    const bool floating = result == TypeKind::Float || result == TypeKind::Double || left == TypeKind::Float || left == TypeKind::Double || right == TypeKind::Float || right == TypeKind::Double;
    if (op == Tok::Eq || op == Tok::Ne) {
      if (left == TypeKind::String) {
        /* 两侧都是 string：同一引用快路径，其余按标量内容。类引用和整数仍走下面的 eq。 */
        emitStringEq();
        if (op == Tok::Ne) {
          emit("place r1, 0");
          emit("eq r0, r0, r1");
        }
        return;
      }
      if (left == TypeKind::Float || left == TypeKind::Double) emit("feq r0, r1, r2");
      else emit("eq r0, r1, r2");
      if (op == Tok::Ne) {
        emit("place r1, 0");
        emit("eq r0, r0, r1");
      }
      return;
    }
    if (op == Tok::Lt || op == Tok::Le || op == Tok::Gt || op == Tok::Ge) {
      const bool unsigned64 = (isUnsigned(left) || isUnsigned(right))
        && ((isUnsigned(left) && intBits(left) == 64) || (isUnsigned(right) && intBits(right) == 64));
      if (unsigned64) {
        emit("place r3, 9223372036854775808");
        emit("xor r1, r1, r3");
        emit("xor r2, r2, r3");
      }
    }
    if (op == Tok::Lt) emit("lt r0, r1, r2");
    else if (op == Tok::Le) emit("le r0, r1, r2");
    else if (op == Tok::Gt) emit("gt r0, r1, r2");
    else if (op == Tok::Ge) emit("ge r0, r1, r2");
    else if (op == Tok::Pow) {
      if (left != TypeKind::Float && left != TypeKind::Double) {
        emit("itof r1, r1");
      }
      if (right != TypeKind::Float && right != TypeKind::Double) {
        emit("itof r2, r2");
      }
      emit("fpow r0, r1, r2");
    } else if (op == Tok::Percent) {
      if (floating || result == TypeKind::Float || result == TypeKind::Double) emit("fmod r0, r1, r2");
      else if (isUnsigned(left) || isUnsigned(right)) emit("umod r0, r1, r2");
      else emit("mod r0, r1, r2");
      narrow(result);
    } else if (floating || result == TypeKind::Float || result == TypeKind::Double) {
      if (left != TypeKind::Float && left != TypeKind::Double) emit("itof r1, r1");
      if (right != TypeKind::Float && right != TypeKind::Double) emit("itof r2, r2");
      if (op == Tok::Plus) emit("fadd r0, r1, r2");
      else if (op == Tok::Minus) emit("fsub r0, r1, r2");
      else if (op == Tok::Star) emit("fmul r0, r1, r2");
      else if (op == Tok::Slash) emit("fdiv r0, r1, r2");
      else emit("fdiv r0, r1, r2");
    } else if (op == Tok::Plus) {
      emit("add r0, r1, r2");
      narrow(result);
    } else if (op == Tok::Minus) {
      emit("sub r0, r1, r2");
      narrow(result);
    } else if (op == Tok::Star) {
      emit("mul r0, r1, r2");
      narrow(result);
    } else if (op == Tok::Slash) {
      if (isUnsigned(left) || isUnsigned(right)) emit("udiv r0, r1, r2");
      else emit("div r0, r1, r2");
      narrow(result);
    } else if (op == Tok::BitAnd) {
      emit("and r0, r1, r2");
      if (isUnsigned(result)) narrow(result);
    } else if (op == Tok::BitOr) {
      emit("or r0, r1, r2");
      if (isUnsigned(result)) narrow(result);
    } else if (op == Tok::BitXor) {
      emit("xor r0, r1, r2");
      if (isUnsigned(result)) narrow(result);
    } else if (op == Tok::Shl || op == Tok::Shr || op == Tok::UShr) {
      const int shiftMod = isUnsigned(left) && left == TypeKind::ULong ? 64 : 32;
      emit("place r0, " + std::to_string(shiftMod));
      emit("umod r2, r2, r0");
      if (isUnsigned(result)) {
        if (op == Tok::Shl) emit("shl r0, r1, r2");
        else emit("shr r0, r1, r2");
        narrow(result);
      } else if (op == Tok::UShr) {
        emit("place r0, 4294967295");
        emit("and r1, r1, r0");
        emit("shr r0, r1, r2");
      } else if (op == Tok::Shr) {
        emit("shr r0, r1, r2");
      } else {
        emit("shl r0, r1, r2");
      }
    } else {
      fail("还不能生成这个运算符");
    }
  }

bool Generator::wordLeaf(const Expr& expr) const {
  if (expr.kind == Expr::Kind::LitInt || expr.kind == Expr::Kind::LitBool || expr.kind == Expr::Kind::LitChar
      || expr.kind == Expr::Kind::LitNull || expr.kind == Expr::Kind::LitUndefined) {
    return expr.type != TypeKind::Float && expr.type != TypeKind::Double && expr.type != TypeKind::String;
  }
  if (expr.kind != Expr::Kind::Name) return false;
  if (outModeOf(static_cast<int>(expr.integer)) != ParamMode::None) return false;
  if (expr.type == TypeKind::Struct || expr.type == TypeKind::Union || expr.type == TypeKind::Span) return false;
  return true;
}

bool Generator::regLeaf(const Expr& expr) const {
  if (expr.type == TypeKind::Float || expr.type == TypeKind::Double || expr.type == TypeKind::String) return false;
  if (wordLeaf(expr)) return true;
  if (expr.kind == Expr::Kind::Unary && expr.op == Tok::Plus && !expr.kids.empty()) return regLeaf(expr.kids[0]);
  if (expr.kind != Expr::Kind::Binary || expr.kids.size() < 2) return false;
  switch (expr.op) {
    case Tok::Plus:
    case Tok::Minus:
    case Tok::Star:
    case Tok::BitAnd:
    case Tok::BitOr:
    case Tok::BitXor:
    case Tok::Eq:
    case Tok::Ne:
    case Tok::Lt:
    case Tok::Le:
    case Tok::Gt:
    case Tok::Ge:
      return regLeaf(expr.kids[0]) && regLeaf(expr.kids[1]);
    default:
      return false;
  }
}

bool Generator::tryEmitInto(const Expr& expr, int dest) {
  if (!wordLeaf(expr)) return false;
  const std::string reg = "r" + std::to_string(dest);
  if (expr.kind == Expr::Kind::LitNull || expr.kind == Expr::Kind::LitUndefined) {
    emit("place " + reg + ", 0");
    return true;
  }
  if (expr.kind != Expr::Kind::Name) {
    emit("place " + reg + ", " + legacyIntegerText(expr));
    return true;
  }
  const auto known = knownAddr_.find(locate(static_cast<int>(expr.integer)));
  if (known != knownAddr_.end()) {
    emitAddressValue(dest, known->second);
    return true;
  }
  address(static_cast<int>(expr.integer));
  emitLoad(expr.type, false, dest);
  return true;
}

bool Generator::emitRelJump(const Expr& expr, const std::string& label, bool whenTrue) {
  if (expr.kind != Expr::Kind::Binary || expr.kids.size() < 2) return false;
  Tok op = expr.op;
  if (op != Tok::Eq && op != Tok::Ne && op != Tok::Lt && op != Tok::Le && op != Tok::Gt && op != Tok::Ge) return false;
  const Expr& left = expr.kids[0];
  const Expr& right = expr.kids[1];
  if (left.type == TypeKind::Float || left.type == TypeKind::Double || right.type == TypeKind::Float || right.type == TypeKind::Double) return false;
  if (left.type == TypeKind::String || right.type == TypeKind::String || expr.type == TypeKind::String) return false;
  /* 比较结果直接当跳转条件。不等于就看相等的反面，不再把 0/1 反过来再测一次。 */
  bool leftInR0 = false;
  if (wordLeaf(left) && wordLeaf(right)) {
    tryEmitInto(left, 1);
    tryEmitInto(right, 2);
  } else if (wordLeaf(right)) {
    gen(left);
    tryEmitInto(right, 2);
    leftInR0 = true;
  } else if (wordLeaf(left) && regLeaf(right)) {
    tryEmitInto(left, 3);
    gen(right);
    copy(2, 0);
    copy(1, 3);
  } else {
    gen(left);
    const int saved = words_ + temp_;
    hold();
    storeSlot(saved, TypeKind::Long);
    gen(right);
    copy(2, 0);
    loadSlot(saved, TypeKind::Long);
    copy(1, 0);
    release();
  }
  if (op == Tok::Ne) {
    op = Tok::Eq;
    whenTrue = !whenTrue;
  }
  const char* mnemonic = "eq";
  if (op == Tok::Lt) mnemonic = "lt";
  else if (op == Tok::Le) mnemonic = "le";
  else if (op == Tok::Gt) mnemonic = "gt";
  else if (op == Tok::Ge) mnemonic = "ge";
  const bool unsigned64 = op != Tok::Eq && (isUnsigned(left.type) || isUnsigned(right.type))
    && ((isUnsigned(left.type) && intBits(left.type) == 64)
      || (isUnsigned(right.type) && intBits(right.type) == 64));
  if (unsigned64) {
    emit("place r3, 9223372036854775808");
    if (leftInR0) {
      emit("xor r0, r0, r3");
      emit("xor r2, r2, r3");
    } else {
      emit("xor r1, r1, r3");
      emit("xor r2, r2, r3");
    }
  }
  if (leftInR0) emit(std::string(mnemonic) + " r0, r0, r2");
  else emit(std::string(mnemonic) + " r0, r1, r2");
  emit(std::string(whenTrue ? "jnz r0, " : "jz r0, ") + label);
  return true;
}

bool Generator::branchOn(const Expr& expr, const std::string& label, bool whenTrue) {
  if (expr.kind == Expr::Kind::Binary && expr.kids.size() >= 2 && (expr.op == Tok::And || expr.op == Tok::Or)) {
    const Expr& left = expr.kids[0];
    const Expr& right = expr.kids[1];
    if (expr.op == Tok::And) {
      if (!whenTrue) {
        if (!branchOn(left, label, false)) return false;
        if (!branchOn(right, label, false)) {
          gen(right);
          truth(right.type);
          emit("jz r0, " + label);
        }
        return true;
      }
      const std::string skip = fresh("e");
      if (!branchOn(left, skip, false)) return false;
      if (!branchOn(right, label, true)) {
        gen(right);
        truth(right.type);
        emit("jnz r0, " + label);
      }
      emit(skip + ":");
      return true;
    }
    if (!whenTrue) {
      const std::string skip = fresh("e");
      if (!branchOn(left, skip, true)) return false;
      if (!branchOn(right, label, false)) {
        gen(right);
        truth(right.type);
        emit("jz r0, " + label);
      }
      emit(skip + ":");
      return true;
    }
    if (!branchOn(left, label, true)) return false;
    if (!branchOn(right, label, true)) {
      gen(right);
      truth(right.type);
      emit("jnz r0, " + label);
    }
    return true;
  }
  return emitRelJump(expr, label, whenTrue);
}

void Generator::emitCondJump(const Expr& expr, const std::string& label) {
  if (branchOn(expr, label, false)) return;
  gen(expr);
  truth(expr.type);
  emit("jz r0, " + label);
}

}  // namespace obr
