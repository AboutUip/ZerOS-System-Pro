#pragma once

#include "../Ast.hpp"
#include "../image/Debug.hpp"
#include "../image/ZbinEmitter.hpp"
#include "Zcp3Optimizer.hpp"

#include <cstddef>
#include <cstdint>
#include <map>
#include <set>
#include <string>
#include <vector>

namespace obr {

struct Zcp3UnitResult {
  ZbinProgramSpec spec;
  std::vector<uint8_t> bytes;
  ZbinImage image;
  uint64_t entryOffset = 0;
  std::string entrySymbol;
};

struct Zcp3DebugSiteRecord {
  std::size_t instruction = 0;
  int line = 0;
  std::string file;
  std::string function;
};

namespace zcp3 {

bool isPlatformSkippedFunction(const Function& function);

namespace op {
inline constexpr uint16_t kNop = 0;
inline constexpr uint16_t kConst = 1;
inline constexpr uint16_t kMov = 2;
inline constexpr uint16_t kAdd = 3;
inline constexpr uint16_t kSub = 4;
inline constexpr uint16_t kMul = 5;
inline constexpr uint16_t kUdiv = 6;
inline constexpr uint16_t kSdiv = 7;
inline constexpr uint16_t kRem = 8;
inline constexpr uint16_t kAnd = 9;
inline constexpr uint16_t kOr = 10;
inline constexpr uint16_t kXor = 11;
inline constexpr uint16_t kShl = 12;
inline constexpr uint16_t kShr = 13;
inline constexpr uint16_t kSar = 14;
inline constexpr uint16_t kEq = 15;
inline constexpr uint16_t kLt = 16;
inline constexpr uint16_t kUlt = 17;
inline constexpr uint16_t kLoad = 18;
inline constexpr uint16_t kStore = 19;
inline constexpr uint16_t kCas = 20;
inline constexpr uint16_t kFetchadd = 21;
inline constexpr uint16_t kFence = 22;
inline constexpr uint16_t kJz = 23;
inline constexpr uint16_t kJnz = 24;
inline constexpr uint16_t kJump = 25;
inline constexpr uint16_t kCall = 26;
inline constexpr uint16_t kSvc = 27;
inline constexpr uint16_t kYield = 28;
inline constexpr uint16_t kMove = 29;
inline constexpr uint16_t kRepeat = 30;
inline constexpr uint16_t kMovev = 31;
inline constexpr uint16_t kCompare = 32;
inline constexpr uint16_t kLocate = 33;
inline constexpr uint16_t kScanv = 34;
inline constexpr uint16_t kTranscode = 35;
inline constexpr uint16_t kSubmit = 36;
inline constexpr uint16_t kComplete = 37;
inline constexpr uint16_t kWaitany = 38;
inline constexpr uint16_t kTrapret = 39;
inline constexpr uint16_t kHalt = 40;
inline constexpr uint16_t kFadd = 41;
inline constexpr uint16_t kFsub = 42;
inline constexpr uint16_t kFmul = 43;
inline constexpr uint16_t kFdiv = 44;
inline constexpr uint16_t kFlt = 45;
inline constexpr uint16_t kItof = 46;
inline constexpr uint16_t kFtoi = 47;
inline constexpr uint16_t kSpread = 48;
inline constexpr uint16_t kSpan = 49;
inline constexpr uint16_t kScan = 50;
inline constexpr uint16_t kVector = 51;
inline constexpr uint16_t kTrapset = 52;
inline constexpr uint16_t kSum16 = 53;
inline constexpr uint16_t kF32Op = 54;
inline constexpr uint16_t kF128Op = 55;
inline constexpr uint16_t kPlatform = 56;
/* f32op / f128op I sub-operations */
inline constexpr uint64_t kFloatAdd = 0;
inline constexpr uint64_t kFloatSub = 1;
inline constexpr uint64_t kFloatMul = 2;
inline constexpr uint64_t kFloatDiv = 3;
inline constexpr uint64_t kFloatEq = 4;
inline constexpr uint64_t kFloatLt = 5;
inline constexpr uint64_t kFloatLe = 6;
inline constexpr uint64_t kFloatFromI64 = 7;
inline constexpr uint64_t kFloatFromU64 = 8;
inline constexpr uint64_t kFloatToI64 = 9;
inline constexpr uint64_t kFloatToU64 = 10;
inline constexpr uint64_t kFloatFromF64 = 11;
inline constexpr uint64_t kFloatToF64 = 12;
inline constexpr uint64_t kFloatFromF32 = 13;
inline constexpr uint64_t kFloatToF32 = 14;
}  // namespace op

/* Dedicated zero register: every emitted function initializes r32 to 0 and
   no generated instruction or helper writes it.  Unconditional jumps and
   comparisons against zero can read it directly. */
inline constexpr uint8_t kZeroReg = 32;

// All eight memory::scan modes share this byte-addressed helper.
inline constexpr char kScanHelper[] = "__zcp3_scan";

class Generator {
 public:
  Generator(Unit& unit, ZbinKind kind, uint64_t stackBytes, bool freestanding = false,
            uint64_t heapBytes = kDefaultHeapBytes,
            bool optimize = true);
  Zcp3UnitResult run();

  static constexpr uint64_t kDefaultHeapBytes = 1048576u;  // 1 MiB zero-fill heap in DATA
  static constexpr uint64_t kMaxHeapBytes = 536870912u;    // 512 MiB hard compiler ceiling
  static constexpr uint64_t kBlockLimit = 268435456u;
  static constexpr uint64_t kCompareFastScalars = 16777216u;

 private:
  struct LoopTarget {
    int breakLabel = 0;
    int continueLabel = 0;
    bool isLoop = false;
    std::size_t scopeDepth = 0;
  };
  struct DeferEntry {
    const Expr* expr = nullptr;
    int flagSlot = -1;
    int line = 0;
  };
  struct CleanupEntry {
    enum class Kind { Defer, Dtor } kind = Kind::Defer;
    const Expr* expr = nullptr;
    int flagSlot = -1;
    int line = 0;
    int slot = -1;
    std::string typeName;
    bool isInterface = false;
  };
  struct ScopeFrame {
    std::vector<CleanupEntry> cleanups;
  };
  struct StaticSlot {
    std::size_t symbol = 0;
  };
  struct FailTarget {
    int label = 0;
    std::size_t scopeDepth = 0;
  };
  struct InlineFrame {
    const Function* fn = nullptr;
    std::size_t tempBase = 0;
    int returnLabel = 0;
  };

  Unit& unit_;
  ZbinKind kind_;
  uint64_t stackBytes_;
  uint64_t heapBytes_ = kDefaultHeapBytes;
  bool freestanding_ = false;
  bool optimize_ = true;
  bool blockLowerDisabled_ = false;
  std::vector<char> liveFunctions_;
  std::vector<std::pair<std::size_t, std::size_t>> noMemoryOptRanges_;
  std::string currentCtorBase_;
  std::vector<std::size_t> rawPanicBytesSymbols_;
  std::map<int, std::size_t> rawPanicByString_;

  std::vector<Zcp3Instruction> code_;
  std::vector<DebugSite> sites_;
  std::vector<ZbinSymbolSpec> symbols_;
  std::vector<BranchFixup> branches_;
  std::vector<LabelInfo> labels_;
  std::vector<PendingReloc> pendingRelocs_;
  std::map<int, std::size_t> functionSymbols_;
  std::map<std::string, std::size_t> importSymbols_;

  std::vector<uint8_t> ro_;
  std::vector<uint8_t> data_;
  uint64_t dataMemorySize_ = 0;
  bool heapPrepared_ = false;
  uint64_t heapPtrOffset_ = 0;
  std::size_t heapPtrSymbol_ = 0;
  std::size_t heapBaseSymbol_ = 0;
  bool memHeapPrepared_ = false;
  std::size_t memFreeHeadSymbol_ = 0;
  bool heapScopesPrepared_ = false;
  std::size_t heapScopesSymbol_ = 0;
  std::map<std::string, std::size_t> roLiteralSymbols_;
  std::map<std::pair<uint64_t, uint64_t>, std::size_t> longDoubleConstants_;
  std::vector<std::size_t> unitStringSymbols_;
  std::map<int, StaticSlot> staticSlots_;
  std::map<int, std::size_t> structConstSymbols_;
  std::map<int, std::size_t> classConstSymbols_;
  std::map<std::string, std::size_t> helperSymbols_;
  std::set<std::string> helpersWanted_;
  std::set<std::string> helpersEmitted_;
  std::size_t panicPtrSymbol_ = 0;
  std::size_t panicLenSymbol_ = 0;
  bool panicSymbolsReady_ = false;

  bool memClockReady_ = false;
  std::size_t memClockHertzSymbol_ = 0;
  std::size_t memClockExecutedSymbol_ = 0;
  bool scanvScratchReady_ = false;
  std::size_t scanvScratchSymbol_ = 0;
  std::size_t roStringCounter_ = 0;
  std::size_t staticSymbolCounter_ = 0;

  const Function* currentFn_ = nullptr;
  std::string currentFile_;
  std::string currentFunction_;
  DebugSite site_;
  std::size_t nextTemp_ = 0;
  std::size_t maxTemp_ = 0;
  std::size_t frameWords_ = 1;
  std::vector<std::size_t> frameConsts_;
  int mainReturnLabel_ = -1;
  std::vector<std::size_t> blockFrameGuardConsts_;
  std::map<int, ParamMode> slotModes_;
  std::vector<LoopTarget> loops_;
  std::vector<ScopeFrame> scopes_;
  std::vector<int> fallthroughLabels_;
  std::map<std::string, int> gotoLabels_;
  std::vector<FailTarget> failTargets_;
  std::size_t failValueTemp_ = 0;
  bool currentFails_ = false;
  bool currentAddressed_ = false;
  bool helperMode_ = false;
  int emittingFunctionIndex_ = -1;
  std::vector<InlineFrame> inlineFrames_;
  std::vector<int> activeInline_;
  std::vector<char> inlineEligible_;
  std::vector<int> inlineCallSites_;

  [[noreturn]] void failAt(const std::string& message) const;
  void setSiteLine(int line);
  std::string symbolNameFor(const Function& function) const;
  bool functionLive(int index) const;
  void buildSymbols();
  void emitFunction(Function& function, std::size_t symbolIndex);
  void emitHelpers();
  void emitHelper(const std::string& name);

  std::size_t addSymbol(const std::string& name, ZbinSymbolBinding binding, ZbinSectionType section,
                        uint64_t offset, uint64_t size, const std::string& module = std::string());
  std::size_t ensureRoString(const std::string& text);
  std::size_t ensureUnitString(int index);
  std::size_t ensureStaticSlot(int slot);
  std::size_t ensureConstStruct(int index);
  std::size_t ensureConstClass(int index);
  void writeConstAggregateWord(uint64_t offset, const Expr& value);
  std::size_t ensureRawPanicBytes(int index);
  void emitProcessService(bool write);
  void ensureMemClockSymbols();
  std::size_t ensureScanvScratch();
  void ensureHeap();
  void ensureMemoryHeap();
  void ensurePanicSymbols();
  void finalizeData();
  std::size_t requestHelper(const std::string& name);
  std::size_t helperCallSymbol(const std::string& name, uint8_t linkReg = 62);
  void emitSymbolCall(uint8_t linkReg, std::size_t symbol, uint8_t targetReg);
  void emitInvokeWithWords(std::size_t symbol, const std::vector<std::size_t>& wordTemps);
  void emitInvokeWithWords(const std::vector<std::size_t>& wordTemps, uint8_t targetReg);
  std::size_t emitSymbolAddress(uint8_t reg, std::size_t symbol, int64_t addend = 0);
  void addCodeReloc(std::size_t instruction, std::size_t symbol, int64_t addend = 0);
  void addDataReloc(uint64_t offset, std::size_t symbol, int64_t addend = 0);
  void emitRetReg(uint8_t reg);
  void emitCallReg(uint8_t linkReg, uint8_t targetReg);

  uint64_t frameOffset(int slot) const;
  uint64_t tempOffset(std::size_t temp) const;
  int newLabel();
  void bindLabel(int label);
  std::size_t addInst(const Zcp3Instruction& instruction);
  std::size_t emitConst(uint8_t reg, uint64_t value);
  std::size_t emitRegOp(uint16_t opcode, uint8_t d, uint8_t a, uint8_t b);
  std::size_t emitBlockOp(uint16_t opcode, uint8_t d, uint8_t a, uint8_t b, uint8_t c);
  std::size_t emitMov(uint8_t d, uint8_t a);
  std::size_t emitLoad(uint8_t d, uint8_t base, uint8_t width, int64_t offset);
  std::size_t emitStore(uint8_t base, uint8_t src, uint8_t width, int64_t offset);
  std::size_t emitBranch(uint16_t opcode, uint8_t reg, int label);
  void emitJump(int label);
  void emitBranchIfZero(uint8_t reg, int label);
  void emitBranchIfNonZero(uint8_t reg, int label);
  void resolveBranches();
  std::size_t reserveTemp();
  std::size_t reserveTempBlock(std::size_t count);
  void storeTemp(std::size_t temp, uint8_t reg);
  void loadTemp(uint8_t reg, std::size_t temp);
  void storeSlot(int slot, uint8_t reg);
  void loadSlot(uint8_t reg, int slot);
  bool isOutRefSlot(int slot) const;
  bool supportedValueType(TypeKind type) const;
  bool aggregateType(TypeKind type) const;
  bool supportedType(TypeKind type, const std::string& typeName) const;
  bool supportedType(TypeKind type) const;
  int aggregateTypeBytes(TypeKind type, const std::string& typeName) const;
  bool floatingType(TypeKind type) const;
  bool longDoubleType(TypeKind type) const;
  std::size_t ensureLongDoubleConstant(uint64_t lo, uint64_t hi);
  void emitF32Op(uint64_t subop, uint8_t d, uint8_t a, uint8_t b = 0);
  void emitF128Op(uint64_t subop, uint8_t dPair, uint8_t aPair, uint8_t bPair = 0);
  void emitLoadF128(uint8_t pair, uint8_t addrReg, int64_t offset = 0);
  void emitStoreF128(uint8_t addrReg, uint8_t pair, int64_t offset = 0);
  void emitConstF128(uint8_t pair, uint64_t lo, uint64_t hi);
  void storeLongDoubleTempFromR0(std::size_t block);
  void emitFloat32Truth();
  void emitLongDoubleTruthFromR0();
  void emitScalarToLongDoubleTemp(TypeKind from);
  void emitLongDoubleToScalar(TypeKind to);
  void compileLongDoubleSource(const Expr& expr);
  void emitLongDoubleBinary(Tok op, const Expr& left, const Expr& right);
  void emitLongDoubleCompare(Tok op, const Expr& left, const Expr& right);
  int valueWords(TypeKind type, const std::string& typeName) const;
  int elementBytes(TypeKind type, const std::string& typeName) const;
  int layoutValueBytes(TypeKind type, const std::string& typeName) const;
  int fixedArrayWords(const std::string& typeName) const;
  long long fixedArrayLength(const std::string& typeName) const;
  int arrayStride(const std::string& typeName, bool& aggregate) const;
  int structWords(const std::string& name) const;
  int unionWords(const std::string& name) const;
  int packedBits(const std::string& name) const;
  int unionBits(const std::string& name) const;
  int aggregateBytes(const Expr& expr) const;
  int aggregateBytes(const Stmt& stmt) const;
  bool signedType(TypeKind type) const;
  uint8_t typeWidth(TypeKind type) const;
  void normalizeType(TypeKind type);
  void narrowArithmetic(TypeKind type);
  void emitConvertValue(TypeKind from, TypeKind to);
  void emitConditionValue(TypeKind type);
  void emitTruth();
  void emitFloatTruth();
  void emitInvertTruth();
  void emitLoadValue(TypeKind type);
  void emitStoreValue(TypeKind type);
  void emitEpilogue();
  void emitBinaryOp(Tok op, TypeKind left, TypeKind right, TypeKind result, uint8_t leftReg = 9, uint8_t rightReg = 0, int fixedFrac = 0);
  void emitBinaryComparison(Tok op, TypeKind left, uint8_t leftReg = 9, uint8_t rightReg = 0);
  bool isLeafExpr(const Expr& expr) const;
  bool compileLeafToReg(const Expr& expr, uint8_t reg);
  void emitBranchCondition(const Expr& expr, int label, bool jumpIfFalse);
  void emitCopyBytes(uint8_t dstReg, uint8_t srcReg, uint64_t bytes);
  void emitZeroBytes(uint8_t dstReg, uint64_t bytes);
  void emitHaltMinusOne();
  void emitCheckNotNull(uint8_t reg);
  void emitBoundsCheck(uint8_t indexReg, uint8_t lengthReg);
  void emitBoundsRoute(uint8_t indexReg, uint8_t lengthReg);

  void compileStmt(const Stmt& stmt);
  void compileStmtList(const std::vector<Stmt>& body);
  void compileDecl(const Stmt& stmt);
  void compileIf(const Stmt& stmt);
  void compileWhile(const Stmt& stmt);
  void compileFor(const Stmt& stmt);
  void compileForIn(const Stmt& stmt);
  void compileSpanForIn(const Stmt& stmt);
  void compileIterableForIn(const Stmt& stmt);
  void compileSwitch(const Stmt& stmt);
  void compileReturn(const Stmt& stmt);
  void compileDefer(const Stmt& stmt);
  void compileAssert(const Stmt& stmt);
  void compilePanic(const Stmt& stmt);
  void compileZap(const Stmt& stmt);
  void compileTry(const Stmt& stmt);
  void compileThrow(const Stmt& stmt);
  void emitFailureRoute(bool wrap, bool noObjectChain = false);
  void emitFailCheckFromR1(bool wrap, bool noObjectChain = false);
  void compileBreak();
  void compileContinue();
  void compileGoto(const Stmt& stmt);
  void compileLabel(const Stmt& stmt);
  void collectGotoLabels(const std::vector<Stmt>& body);
  void collectDeferSlots(const std::vector<Stmt>& body, std::vector<int>& out) const;
  void pushScope();
  void popScope(bool emitDefers);
  void emitFrameCleanups(const ScopeFrame& frame);
  void emitCleanupsAbove(std::size_t scopeDepth);
  void emitAllCleanups();
  void emitDeferCall(const DeferEntry& entry);
  void emitDtorCleanup(const CleanupEntry& entry);
  void emitDtorDispatch(int objectTemp, const std::string& typeName, bool isInterface);

  void compileExpr(const Expr& expr);
  void compileAddress(const Expr& expr);
  struct CompoundLocation {
    std::size_t target;
    std::size_t index = 0;
    int64_t memberOffset = 0;
    std::size_t indexedOffset = 0;
    bool list = false;
  };
  CompoundLocation captureCompoundLocation(const Expr& lhs);
  void loadCompoundAddress(const CompoundLocation& location);
  void emitIndexedAddress(std::size_t ptrTemp, std::size_t idxTemp, bool isList, int stride);
  void compileName(const Expr& expr);
  void compileUnary(const Expr& expr);
  void compileUpdate(const Expr& expr);
  void compileAssign(const Expr& expr);
  void compileAssignSimple(const Expr& expr, TypeKind lhsType);
  void compileAssignCompound(const Expr& expr, TypeKind lhsType);
  void compileStoreToLValue(const Expr& lhs, TypeKind type);
  void compileBinary(const Expr& expr);
  void compileLogical(const Expr& expr);
  void compileTernary(const Expr& expr);
  void compileCast(const Expr& expr);
  void compileCall(const Expr& expr);
  bool inlineEligibility(int index);
  bool tryInlineCall(const Expr& expr, const Function& target, int targetIndex);
  void compileFailOf(const Expr& expr);
  void resolveFnDesc(const std::string& desc, TypeKind& type, std::string& typeName) const;
  void compileIndirectCall(const Expr& expr);
  void compileClosureCall(const Expr& expr);
  void compileLambda(const Expr& expr);
  std::size_t compileAggregateSource(const Expr& expr, int bytes);
  void compileAggregateInit(const Expr& expr);
  void compileBuiltinCall(const Expr& expr, const Function& target);
  void compileMemoryBuiltin(const Expr& expr, const Function& target);
  void compileMemoryAlloc(const Expr& expr);
  void compileMemoryFree(const Expr& expr);
  int pointerElementBytes(const Expr& pointer) const;
  void compilePointerAddress(const Expr& expr);
  void compilePointerArithmetic(const Expr& expr);
  void compileNew(const Expr& expr);
  void emitClassNew(const Expr& expr);
  void emitDispatch(const Expr& expr);
  void emitVirtualCall(const Expr& expr);
  void emitDispatchCall(const Expr& expr, const std::string& ifaceName, int methodIndex);
  const ClassDecl* classDecl(const std::string& name) const;
  const InterfaceDecl* interfaceDecl(const std::string& name) const;
  bool classImplements(const std::string& className, const std::string& interfaceName) const;
  bool classDerivesFrom(const std::string& child, const std::string& parent) const;
  int findMethodIndex(const std::string& className, const Function& method) const;
  const Function* findDtor(const std::string& className) const;
  int classId(const std::string& name) const;
  bool isConstructor(const Function& fn) const;
  void compileSpanCtor(const Expr& expr);
  void compileSpanSub(const Expr& expr);
  void compileSpanElementAddress(const Expr& expr);
  void compileFixedArrayElementAddress(const Expr& expr);
  void compileFixedArrayForIn(const Stmt& stmt);
  void compileFixedCast(const Expr& expr);
  void compileVectorCtor(const Expr& expr);
  void compileVectorElementAddress(const Expr& expr);
  void compileVectorBinary(const Expr& expr);
  void compileVectorUnary(const Expr& expr);
  void compileVectorCompare(const Expr& expr);
  void compileVectorCompoundAssign(const Expr& expr);
  int vectorWordsOf(const std::string& typeName) const;
  int vectorStrideOf(const std::string& typeName) const;
  long long vectorLengthOf(const std::string& typeName) const;
  TypeKind vectorElemKindOf(const std::string& typeName) const;
  int spanStrideBytes(TypeKind elem, const std::string& elemName) const;
  void compileCollectionCall(const Expr& expr, int code);
  void compileMapSubscript(const Expr& expr, const Expr* value);
  void emitMapGetValue(const Expr& mapExpr, const Expr& keyExpr);
  void emitMapPutValue(const Expr& valueExpr, const Expr& keyExpr, const Expr& mapExpr, TypeKind valueType, const std::string& valueTypeName);
  bool tryCompileBlockLoop(const Stmt& stmt);
  bool tryCompileTranscodeLoop(const Stmt& stmt);
  bool tryCompileSpreadLoop(const Stmt& stmt);
  void compileMember(const Expr& expr);
  void compileArrayElementAddress(const Expr& expr);
  void compileStringLiteral(const std::string& text);
  void compileIntrinsicCall(const Expr& expr);
  bool tryCompilePlatformIntrinsic(const Expr& expr, const Function& target);
  bool compileGpuOrPortIntrinsic(const Expr& expr, const Function& target);
  bool compileOsIntrinsic(const Expr& expr, const Function& target);
  bool compileUiIntrinsic(const Expr& expr, const Function& target);
  void emitGpuColorService(uint64_t gpuOp, std::size_t colorTemp, std::size_t alphaTemp);
  void emitGpuAccelService(uint64_t gpuOp, const std::vector<std::size_t>& doubleTemps,
                           bool hasResult);
  std::size_t compileLongArgTemp(const Expr& expr);
  std::size_t toDoubleTemp(std::size_t longTemp);
  void emitUiQueryService(std::size_t fieldTemp, std::size_t slotTemp);
  void emitPortStoredService(uint64_t operation, const std::vector<std::size_t>& args,
                             std::size_t slotTemp);
  void emitPlatformCall(uint64_t group, uint64_t operation, const std::vector<std::size_t>& args,
                       bool hasResult);
  void emitMainArgsPrologue();
  void emitInterfaceCallOnTemp(const std::string& ifaceName, int methodIndex,
                               std::size_t objTemp, std::size_t resultTemp);
  bool isLvalue(const Expr& expr) const;
  bool isAggregateExpr(const Expr& expr) const;
  std::size_t functionSymbol(int index) const;
  std::size_t ensureImportSymbol(const Function& target);

  void emitHelperAlloc();
  void emitHelperMemAlloc();
  void emitHelperMemFree();
  void emitHelperHeapMark();
  void emitHelperHeapRewind();
  void emitHelperStrEq();
  void emitHelperStrAt();
  void emitHelperCharBox();
  void emitHelperStrConcat();
  void emitHelperStrSub();
  void emitHelperPanic();
  void emitHelperScanvCheck();
  void emitHelperScanvSafe();
  void emitHelperTranscodeGuardUtf8();
  void emitHelperTranscodeGuardU32();
  void emitHelperFailMake();
  void emitHelperFailWrap();
  void emitHelperFcmp();
  void emitHelperFmod();
  void emitHelperFixedMul();
  void emitHelperFixedDiv();
  void emitHelperFixedRescale();
  void emitHelperFixedFromF64();
  void emitHelperFixedFromF128();
  void emitHelperListPush();
  void emitHelperMapPut();
  void emitHelperMapGet();
  void emitHelperMapRemove();
  void emitHelperSetAdd();
  void emitHelperSetHas();
  void emitHelperSetRemove();
  void emitHelperScan();
  void emitHelperSpreadExpand();
  void emitHelperKeyEq();
  void emitHelperTextFrom();
  void emitHelperUtf8String();
  void emitHelperMainArgs();
};

}  // namespace zcp3
}  // namespace obr
