/**
 * @module ZerOS.Hardware.DeviceBus.DeviceBusPage
 * @description Host-side DeviceBus v1 shared supervisor page API.
 *
 * The DeviceBus lives directly after the legacy ZKP2/ZPP2 input rings inside
 * the same SharedArrayBuffer owned by InputRingPage. All metadata and mailbox
 * headers use 64-bit Atomics on the shared page; ring payloads are ordinary
 * shared bytes published with a final atomic producer/consumer update.
 */
import { ZerOS as LayoutRoot } from "../Config/DeviceBusLayout";
import { ZerOS as InputLayoutRoot } from "../../Input/Config/InputWireLayout";
import { ZerOS as PageRoot } from "../../Input/Host/InputRingPage";

export namespace ZerOS {
  export namespace Hardware {
    export namespace DeviceBus {
      const Config = LayoutRoot.Hardware.DeviceBus;
      const InputLayout = InputLayoutRoot.Hardware.Input;
      const Decoder = new TextDecoder();

      const PageBaseBit = InputLayout.SharedPageBaseBit;
      const BaseBit = InputLayout.DeviceBusBaseBit;
      const BaseOffsetBytes = InputLayout.DeviceBusBaseOffsetBytes;
      const RegionBytes = InputLayout.DeviceBusBytes;
      const HeaderByte = Config.DeviceBusHeaderByte;
      const SlotByte = Config.DeviceBusSlotByte;
      const MailboxByte = Config.DeviceBusMailboxByte;
      const Magic = Config.DeviceBusMagic;
      const Version = Config.DeviceBusVersion;
      const MaxSlots = Config.DeviceBusMaxSlots;
      const States = Config.DeviceBusState;
      const MailboxResourceBit = BigInt(Config.DeviceBusResource.Mailbox);
      /* 以下 local offset 均相对 DeviceBusBaseBit；页内绝对字节偏移由 BaseOffsetBytes 补上。 */
      const SlotTableOffset = SlotByte.TableBase;
      const SlotStride = SlotByte.Stride;
      const MailboxOffset = MailboxByte.Base;
      const MailboxStride = MailboxByte.SlotStride;
      const RingHeaderBytes = MailboxByte.HeaderBytes;
      const RingDataBase = MailboxByte.DataBase;
      const RingCapacity = MailboxByte.CapacityBytes;
      const U64Max = (1n << 64n) - 1n;

      type PageApi = typeof PageRoot.Hardware.Input;

      function page(): PageApi {
        return PageRoot.Hardware.Input;
      }

      function busBytes(): Uint8Array {
        return page().inputRingBytes();
      }

      function busWords(): BigInt64Array {
        return page().inputRingWords();
      }

      function wordIndex(localByte: number): number {
        return (BaseOffsetBytes + localByte) >>> 3;
      }

      function loadU64(localByte: number): bigint {
        return BigInt.asUintN(64, Atomics.load(busWords(), wordIndex(localByte)));
      }

      function storeU64(localByte: number, value: bigint): void {
        Atomics.store(busWords(), wordIndex(localByte), BigInt.asIntN(64, value));
      }

      function incrementU64(localByte: number): bigint {
        const index = wordIndex(localByte);
        let current = BigInt.asUintN(64, Atomics.load(busWords(), index));
        for (;;) {
          const next = current === U64Max ? 0n : current + 1n;
          const seen = Atomics.compareExchange(
            busWords(),
            index,
            BigInt.asIntN(64, current),
            BigInt.asIntN(64, next),
          );
          if (BigInt.asUintN(64, seen) === current) {
            return next;
          }
          current = BigInt.asUintN(64, seen);
        }
      }

      function slotBaseOffset(slotId: number): number {
        return SlotTableOffset + slotId * SlotStride;
      }

      function ringBaseOffset(slotId: number, direction: DeviceBusRingDirection): number {
        return MailboxOffset + slotId * MailboxStride + (direction === "h2g" ? 0 : MailboxByte.SecondRing);
      }

      /** 无分配 UTF-8 字节长度（非法代理项按 TextEncoder 一样计 3 字节替换符）。 */
      function utf8Length(text: string): number {
        let length = 0;
        for (let index = 0; index < text.length; index += 1) {
          let code = text.charCodeAt(index);
          if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
            const next = text.charCodeAt(index + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
              code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
              index += 1;
            }
          }
          if (code >= 0xd800 && code <= 0xdfff) {
            code = 0xfffd;
          }
          if (code < 0x80) {
            length += 1;
          } else if (code < 0x800) {
            length += 2;
          } else if (code < 0x10000) {
            length += 3;
          } else {
            length += 4;
          }
        }
        return length;
      }

      /** 直接把 UTF-8 写进共享页固定 64 字节字段，尾部补 NUL（无临时数组）。 */
      function writeFixedString(localByte: number, text: string): void {
        const start = BaseOffsetBytes + localByte;
        const target = busBytes();
        target.fill(0, start, start + SlotByte.StringBytes);
        let offset = 0;
        for (let index = 0; index < text.length; index += 1) {
          let code = text.charCodeAt(index);
          if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
            const next = text.charCodeAt(index + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
              code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
              index += 1;
            }
          }
          if (code >= 0xd800 && code <= 0xdfff) {
            code = 0xfffd;
          }
          if (code < 0x80) {
            if (offset < SlotByte.StringBytes) {
              target[start + offset] = code;
            }
            offset += 1;
          } else if (code < 0x800) {
            if (offset + 1 < SlotByte.StringBytes) {
              target[start + offset] = 0xc0 | (code >> 6);
              target[start + offset + 1] = 0x80 | (code & 0x3f);
            }
            offset += 2;
          } else if (code < 0x10000) {
            if (offset + 2 < SlotByte.StringBytes) {
              target[start + offset] = 0xe0 | (code >> 12);
              target[start + offset + 1] = 0x80 | ((code >> 6) & 0x3f);
              target[start + offset + 2] = 0x80 | (code & 0x3f);
            }
            offset += 3;
          } else {
            if (offset + 3 < SlotByte.StringBytes) {
              target[start + offset] = 0xf0 | (code >> 18);
              target[start + offset + 1] = 0x80 | ((code >> 12) & 0x3f);
              target[start + offset + 2] = 0x80 | ((code >> 6) & 0x3f);
              target[start + offset + 3] = 0x80 | (code & 0x3f);
            }
            offset += 4;
          }
        }
      }

      function fixedStringEqualsBytes(localByte: number, expected: Uint8Array): boolean {
        if (expected.length > SlotByte.StringBytes) {
          return false;
        }
        const start = BaseOffsetBytes + localByte;
        const source = busBytes();
        for (let index = 0; index < expected.length; index += 1) {
          if ((source[start + index] ?? 0) !== (expected[index] ?? 0)) {
            return false;
          }
        }
        for (let index = expected.length; index < SlotByte.StringBytes; index += 1) {
          if ((source[start + index] ?? 0) !== 0) {
            return false;
          }
        }
        return true;
      }

      function readFixedString(localByte: number): string {
        const start = BaseOffsetBytes + localByte;
        const source = busBytes();
        let length = 0;
        while (length < SlotByte.StringBytes && (source[start + length] ?? 0) !== 0) {
          length += 1;
        }
        if (length === 0) {
          return "";
        }
        /* TextDecoder 拒绝共享内存视图，先抄到普通数组再解码。 */
        const copy = new Uint8Array(length);
        for (let index = 0; index < length; index += 1) {
          copy[index] = source[start + index] ?? 0;
        }
        return Decoder.decode(copy);
      }

      function validSlotId(slotId: number): boolean {
        return Number.isInteger(slotId) && slotId >= 0 && slotId < MaxSlots;
      }

      export type DeviceBusRingDirection = "h2g" | "g2h";

      export type DeviceBusMutationCode = "ok" | "invalid" | "occupied" | "absent";
      export type DeviceBusIoCode = "ok" | "partial" | "empty" | "full" | "invalid" | "absent" | "stale" | "overflow";

      export interface DeviceBusDeviceDescriptor {
        readonly className?: string;
        readonly class?: string;
        readonly vendor?: string;
        readonly device?: string;
        readonly protocol?: string;
        readonly resourceMask?: number | bigint;
        readonly state?: number;
      }

      export interface DeviceBusHeaderInfo {
        readonly magic: bigint;
        readonly version: bigint;
        readonly slotCount: number;
        readonly hotplugSeq: bigint;
      }

      export interface DeviceBusSlotInfo {
        readonly slotId: number;
        readonly generation: bigint;
        readonly state: number;
        readonly resourceMask: bigint;
        readonly class: string;
        readonly className: string;
        readonly vendor: string;
        readonly device: string;
        readonly protocol: string;
      }

      export interface DeviceBusRingInfo {
        readonly producer: bigint;
        readonly consumer: bigint;
        readonly generation: bigint;
        readonly overflow: bigint;
      }

      export interface DeviceBusMailboxInfo {
        readonly slotId: number;
        readonly h2g: DeviceBusRingInfo;
        readonly g2h: DeviceBusRingInfo;
      }

      export interface DeviceBusSnapshot {
        readonly header: DeviceBusHeaderInfo;
        readonly slots: readonly DeviceBusSlotInfo[];
        readonly mailboxes: readonly DeviceBusMailboxInfo[];
      }

      export interface DeviceBusMutationResult {
        readonly ok: boolean;
        readonly code: DeviceBusMutationCode;
        readonly slotId: number;
        readonly generation: bigint;
        readonly hotplugSeq: bigint;
        readonly message: string;
      }

      export interface DeviceBusIoResult {
        readonly ok: boolean;
        readonly code: DeviceBusIoCode;
        readonly count: number;
        readonly bytes: Uint8Array;
        readonly message: string;
      }

      /* ------------------------------------------------------------------ */
      /* 页绑定与初始化                                                      */
      /* ------------------------------------------------------------------ */

      export function deviceBusBuffer(): SharedArrayBuffer {
        return page().inputRingBuffer();
      }

      export function bindDeviceBusBuffer(buffer: SharedArrayBuffer): boolean {
        return page().bindInputRingBuffer(buffer);
      }

      /** 初始化 DeviceBus v1 头；已初始化时只校正合法 header，不覆盖已有设备。 */
      export function initializeDeviceBus(): boolean {
        const magic = loadU64(HeaderByte.Magic);
        if (magic === Magic) {
          if (loadU64(HeaderByte.Version) !== Version) {
            storeU64(HeaderByte.Version, Version);
          }
          const slots = loadU64(HeaderByte.SlotCount);
          if (slots === 0n || slots > BigInt(MaxSlots)) {
            storeU64(HeaderByte.SlotCount, BigInt(MaxSlots));
          }
          return false;
        }
        storeU64(HeaderByte.Magic, 0n);
        busBytes().fill(0, BaseOffsetBytes, BaseOffsetBytes + RegionBytes);
        storeU64(HeaderByte.Version, Version);
        storeU64(HeaderByte.SlotCount, BigInt(MaxSlots));
        storeU64(HeaderByte.HotplugSeq, 0n);
        storeU64(HeaderByte.Magic, Magic);
        return true;
      }

      export function ensureDeviceBus(): boolean {
        return initializeDeviceBus();
      }

      /* ------------------------------------------------------------------ */
      /* 快照与查询                                                          */
      /* ------------------------------------------------------------------ */

      export function deviceBusHeader(): DeviceBusHeaderInfo {
        const rawSlots = loadU64(HeaderByte.SlotCount);
        const slotCount = rawSlots > BigInt(MaxSlots) ? MaxSlots : Number(rawSlots);
        return {
          magic: loadU64(HeaderByte.Magic),
          version: loadU64(HeaderByte.Version),
          slotCount,
          hotplugSeq: loadU64(HeaderByte.HotplugSeq),
        };
      }

      function readSlot(slotId: number): DeviceBusSlotInfo {
        const base = slotBaseOffset(slotId);
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const generation = loadU64(base + SlotByte.Generation);
          const state = Number(loadU64(base + SlotByte.State));
          const resourceMask = loadU64(base + SlotByte.ResourceMask);
          const className = readFixedString(base + SlotByte.ClassName);
          const vendor = readFixedString(base + SlotByte.Vendor);
          const device = readFixedString(base + SlotByte.Device);
          const protocol = readFixedString(base + SlotByte.Protocol);
          const generationAfter = loadU64(base + SlotByte.Generation);
          const stateAfter = Number(loadU64(base + SlotByte.State));
          if (generation === generationAfter && state === stateAfter) {
            return {
              slotId,
              generation,
              state,
              resourceMask,
              class: className,
              className,
              vendor,
              device,
              protocol,
            };
          }
        }
        return {
          slotId,
          generation: loadU64(base + SlotByte.Generation),
          state: Number(loadU64(base + SlotByte.State)),
          resourceMask: loadU64(base + SlotByte.ResourceMask),
          class: readFixedString(base + SlotByte.ClassName),
          className: readFixedString(base + SlotByte.ClassName),
          vendor: readFixedString(base + SlotByte.Vendor),
          device: readFixedString(base + SlotByte.Device),
          protocol: readFixedString(base + SlotByte.Protocol),
        };
      }

      export function deviceBusSlot(slotId: number): DeviceBusSlotInfo | null {
        if (!validSlotId(slotId)) {
          return null;
        }
        return readSlot(slotId);
      }

      export function deviceBusSlots(): readonly DeviceBusSlotInfo[] {
        const slots: DeviceBusSlotInfo[] = [];
        for (let slotId = 0; slotId < MaxSlots; slotId += 1) {
          slots.push(readSlot(slotId));
        }
        return slots;
      }

      /**
       * 热路径快速匹配：只读状态/代次/掩码并直接比字节串，不分配解码字符串。
       * 匹配时返回当前 generation，否则 null。
       */
      export function deviceBusSlotGenerationMatch(
        slotId: number,
        classBytes: Uint8Array,
        protocolBytes: Uint8Array,
        requiredMask: bigint = MailboxResourceBit,
      ): bigint | null {
        if (!validSlotId(slotId)) {
          return null;
        }
        const base = slotBaseOffset(slotId);
        let generation = 0n;
        let state = 0n;
        let mask = 0n;
        let stable = false;
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const generationBefore = loadU64(base + SlotByte.Generation);
          const stateNow = loadU64(base + SlotByte.State);
          const maskNow = loadU64(base + SlotByte.ResourceMask);
          const generationAfter = loadU64(base + SlotByte.Generation);
          if (generationBefore === generationAfter) {
            generation = generationBefore;
            state = stateNow;
            mask = maskNow;
            stable = true;
            break;
          }
        }
        if (!stable || state !== BigInt(States.Present) || (mask & requiredMask) !== requiredMask) {
          return null;
        }
        if (!fixedStringEqualsBytes(base + SlotByte.ClassName, classBytes)
          || !fixedStringEqualsBytes(base + SlotByte.Protocol, protocolBytes)) {
          return null;
        }
        if (loadU64(base + SlotByte.Generation) !== generation) {
          return null;
        }
        return generation;
      }

      // 运行时也接受来自消息队列的输入，先独立校验方向再计算邮箱地址。
      function validDirection(value: unknown): value is DeviceBusRingDirection {
        return value === "h2g" || value === "g2h";
      }

      export function deviceBusRingState(slotId: number, direction: DeviceBusRingDirection): DeviceBusRingInfo | null {
        if (!validSlotId(slotId) || !validDirection(direction)) {
          return null;
        }
        const base = ringBaseOffset(slotId, direction);
        return {
          producer: loadU64(base + MailboxByte.Producer),
          consumer: loadU64(base + MailboxByte.Consumer),
          generation: loadU64(base + MailboxByte.Generation),
          overflow: loadU64(base + MailboxByte.Overflow),
        };
      }

      export function deviceBusMailbox(slotId: number): DeviceBusMailboxInfo | null {
        if (!validSlotId(slotId)) {
          return null;
        }
        const h2g = deviceBusRingState(slotId, "h2g");
        const g2h = deviceBusRingState(slotId, "g2h");
        if (h2g === null || g2h === null) {
          return null;
        }
        return { slotId, h2g, g2h };
      }

      export function deviceBusSnapshot(): DeviceBusSnapshot {
        const mailboxes: DeviceBusMailboxInfo[] = [];
        for (let slotId = 0; slotId < MaxSlots; slotId += 1) {
          const mailbox = deviceBusMailbox(slotId);
          if (mailbox !== null) {
            mailboxes.push(mailbox);
          }
        }
        return {
          header: deviceBusHeader(),
          slots: deviceBusSlots(),
          mailboxes,
        };
      }

      /* ------------------------------------------------------------------ */
      /* 动态设备插拔                                                        */
      /* ------------------------------------------------------------------ */

      interface ValidatedDescriptor {
        readonly className: string;
        readonly vendor: string;
        readonly device: string;
        readonly protocol: string;
        readonly resourceMask: bigint;
        readonly state: number;
      }

      function validateDescriptor(
        descriptor: DeviceBusDeviceDescriptor | null,
      ): { readonly ok: true; readonly value: ValidatedDescriptor } | { readonly ok: false; readonly message: string } {
        if (typeof descriptor !== "object" || descriptor === null) {
          return { ok: false, message: "device descriptor must be an object" };
        }
        const className = descriptor.className ?? descriptor.class;
        if (typeof className !== "string" || className.length === 0) {
          return { ok: false, message: "class must be a non-empty string" };
        }
        const fields: readonly [string, unknown][] = [
          ["class", className],
          ["vendor", descriptor.vendor ?? ""],
          ["device", descriptor.device ?? ""],
          ["protocol", descriptor.protocol ?? ""],
        ];
        let encodedClass = "";
        let encodedVendor = "";
        let encodedDevice = "";
        let encodedProtocol = "";
        for (const [name, raw] of fields) {
          if (typeof raw !== "string") {
            return { ok: false, message: `${name} must be a string` };
          }
          if (utf8Length(raw) > SlotByte.StringBytes) {
            return { ok: false, message: `${name} exceeds ${String(SlotByte.StringBytes)} bytes` };
          }
          if (name === "class") {
            encodedClass = raw;
          } else if (name === "vendor") {
            encodedVendor = raw;
          } else if (name === "device") {
            encodedDevice = raw;
          } else {
            encodedProtocol = raw;
          }
        }
        const rawMask = descriptor.resourceMask ?? BigInt(Config.DeviceBusResource.Mailbox);
        let resourceMask: bigint;
        if (typeof rawMask === "bigint") {
          resourceMask = rawMask;
        } else if (typeof rawMask === "number" && Number.isSafeInteger(rawMask) && rawMask >= 0) {
          resourceMask = BigInt(rawMask);
        } else {
          return { ok: false, message: "resourceMask must be a non-negative 64-bit integer" };
        }
        if (resourceMask < 0n || resourceMask > U64Max) {
          return { ok: false, message: "resourceMask must fit in 64 bits" };
        }
        const state = descriptor.state ?? States.Present;
        if (state !== States.Present && state !== States.Error) {
          return { ok: false, message: "state must be 1 (present) or 2 (error)" };
        }
        return {
          ok: true,
          value: {
            className: encodedClass,
            vendor: encodedVendor,
            device: encodedDevice,
            protocol: encodedProtocol,
            resourceMask,
            state,
          },
        };
      }

      function mutation(
        ok: boolean,
        code: DeviceBusMutationCode,
        slotId: number,
        generation: bigint,
        message: string,
      ): DeviceBusMutationResult {
        return {
          ok,
          code,
          slotId,
          generation,
          hotplugSeq: loadU64(HeaderByte.HotplugSeq),
          message,
        };
      }

      function advanceGeneration(base: number): bigint {
        const index = wordIndex(base + SlotByte.Generation);
        let current = BigInt.asUintN(64, Atomics.load(busWords(), index));
        for (;;) {
          const candidate = current === U64Max ? 1n : current + 1n;
          const seen = Atomics.compareExchange(
            busWords(),
            index,
            BigInt.asIntN(64, current),
            BigInt.asIntN(64, candidate),
          );
          if (BigInt.asUintN(64, seen) === current) {
            return candidate;
          }
          current = BigInt.asUintN(64, seen);
        }
      }

      function initializeSlotRings(slotId: number, generation: bigint): void {
        const bytes = busBytes();
        for (const direction of ["h2g", "g2h"] as const) {
          const base = ringBaseOffset(slotId, direction);
          const start = BaseOffsetBytes + base;
          bytes.fill(0, start, start + RingHeaderBytes);
          storeU64(base + MailboxByte.Producer, 0n);
          storeU64(base + MailboxByte.Consumer, 0n);
          storeU64(base + MailboxByte.Generation, generation);
          storeU64(base + MailboxByte.Overflow, 0n);
        }
      }

      function writeSlotMetadata(slotId: number, descriptor: ValidatedDescriptor): void {
        const base = slotBaseOffset(slotId);
        storeU64(base + SlotByte.ResourceMask, descriptor.resourceMask);
        storeU64(base + SlotByte.Reserved, 0n);
        writeFixedString(base + SlotByte.ClassName, descriptor.className);
        writeFixedString(base + SlotByte.Vendor, descriptor.vendor);
        writeFixedString(base + SlotByte.Device, descriptor.device);
        writeFixedString(base + SlotByte.Protocol, descriptor.protocol);
      }

      function clearSlotMetadata(slotId: number): void {
        const base = slotBaseOffset(slotId);
        storeU64(base + SlotByte.ResourceMask, 0n);
        storeU64(base + SlotByte.Reserved, 0n);
        writeFixedString(base + SlotByte.ClassName, "");
        writeFixedString(base + SlotByte.Vendor, "");
        writeFixedString(base + SlotByte.Device, "");
        writeFixedString(base + SlotByte.Protocol, "");
      }

      /** 在空 slot 上插入设备；generation 自动递增，hotplugSeq 递增。 */
      export function insertDevice(slotId: number, descriptor: DeviceBusDeviceDescriptor): DeviceBusMutationResult {
        if (!validSlotId(slotId)) {
          return mutation(false, "invalid", slotId, 0n, `slotId must be an integer in 0..${String(MaxSlots - 1)}`);
        }
        const validated = validateDescriptor(descriptor);
        if (!validated.ok) {
          return mutation(false, "invalid", slotId, loadU64(slotBaseOffset(slotId) + SlotByte.Generation), validated.message);
        }
        const base = slotBaseOffset(slotId);
        const state = Number(loadU64(base + SlotByte.State));
        if (state !== States.Empty) {
          return mutation(false, "occupied", slotId, loadU64(base + SlotByte.Generation), "slot is already occupied");
        }
        storeU64(base + SlotByte.State, BigInt(States.Empty));
        const generation = advanceGeneration(base);
        writeSlotMetadata(slotId, validated.value);
        initializeSlotRings(slotId, generation);
        storeU64(base + SlotByte.State, BigInt(validated.value.state));
        incrementU64(HeaderByte.HotplugSeq);
        return mutation(true, "ok", slotId, generation, "");
      }

      export function registerDevice(slotId: number, descriptor: DeviceBusDeviceDescriptor): DeviceBusMutationResult {
        return insertDevice(slotId, descriptor);
      }

      /** 更新已存在设备的描述并强制换代；旧的 claim/generation 立即失效。 */
      export function updateDevice(slotId: number, descriptor: DeviceBusDeviceDescriptor): DeviceBusMutationResult {
        if (!validSlotId(slotId)) {
          return mutation(false, "invalid", slotId, 0n, `slotId must be an integer in 0..${String(MaxSlots - 1)}`);
        }
        const validated = validateDescriptor(descriptor);
        if (!validated.ok) {
          return mutation(false, "invalid", slotId, loadU64(slotBaseOffset(slotId) + SlotByte.Generation), validated.message);
        }
        const base = slotBaseOffset(slotId);
        const state = Number(loadU64(base + SlotByte.State));
        if (state === States.Empty) {
          return mutation(false, "absent", slotId, loadU64(base + SlotByte.Generation), "slot is empty");
        }
        storeU64(base + SlotByte.State, BigInt(States.Empty));
        const generation = advanceGeneration(base);
        writeSlotMetadata(slotId, validated.value);
        initializeSlotRings(slotId, generation);
        storeU64(base + SlotByte.State, BigInt(validated.value.state));
        incrementU64(HeaderByte.HotplugSeq);
        return mutation(true, "ok", slotId, generation, "");
      }

      /** 已占用时更新（换代），空 slot 时插入。 */
      export function replaceDevice(slotId: number, descriptor: DeviceBusDeviceDescriptor): DeviceBusMutationResult {
        if (!validSlotId(slotId)) {
          return mutation(false, "invalid", slotId, 0n, `slotId must be an integer in 0..${String(MaxSlots - 1)}`);
        }
        const state = Number(loadU64(slotBaseOffset(slotId) + SlotByte.State));
        return state === States.Empty ? insertDevice(slotId, descriptor) : updateDevice(slotId, descriptor);
      }

      /** 移除设备；generation 递增、state 归 0、邮箱环换代并清空计数。 */
      export function removeDevice(slotId: number): DeviceBusMutationResult {
        if (!validSlotId(slotId)) {
          return mutation(false, "invalid", slotId, 0n, `slotId must be an integer in 0..${String(MaxSlots - 1)}`);
        }
        const base = slotBaseOffset(slotId);
        const state = Number(loadU64(base + SlotByte.State));
        if (state === States.Empty) {
          return mutation(false, "absent", slotId, loadU64(base + SlotByte.Generation), "slot is empty");
        }
        storeU64(base + SlotByte.State, BigInt(States.Empty));
        const generation = advanceGeneration(base);
        clearSlotMetadata(slotId);
        initializeSlotRings(slotId, generation);
        storeU64(base + SlotByte.State, BigInt(States.Empty));
        incrementU64(HeaderByte.HotplugSeq);
        return mutation(true, "ok", slotId, generation, "");
      }

      /** 选第一个空 slot 热插拔设备。 */
      export function hotplugDevice(descriptor: DeviceBusDeviceDescriptor): DeviceBusMutationResult {
        for (let slotId = 0; slotId < MaxSlots; slotId += 1) {
          if (Number(loadU64(slotBaseOffset(slotId) + SlotByte.State)) === States.Empty) {
            return insertDevice(slotId, descriptor);
          }
        }
        return mutation(false, "occupied", -1, 0n, "no free device slot");
      }

      /* ------------------------------------------------------------------ */
      /* Mailbox 环                                                          */
      /* ------------------------------------------------------------------ */

      interface RingPrecheck {
        readonly ok: boolean;
        readonly code: DeviceBusIoCode;
        readonly message: string;
        readonly slotGeneration: bigint;
        readonly ringBase: number;
        readonly producer: bigint;
        readonly consumer: bigint;
      }

      function precheckRing(slotId: number, direction: DeviceBusRingDirection): RingPrecheck {
        if (!validSlotId(slotId) || !validDirection(direction)) {
          return {
            ok: false,
            code: "invalid",
            message: "invalid slotId or mailbox direction",
            slotGeneration: 0n,
            ringBase: 0,
            producer: 0n,
            consumer: 0n,
          };
        }
        const slotBase = slotBaseOffset(slotId);
        let slotGeneration = 0n;
        let state = 0n;
        let mask = 0n;
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const generationBefore = loadU64(slotBase + SlotByte.Generation);
          const stateNow = loadU64(slotBase + SlotByte.State);
          const maskNow = loadU64(slotBase + SlotByte.ResourceMask);
          const generationAfter = loadU64(slotBase + SlotByte.Generation);
          if (generationBefore === generationAfter) {
            slotGeneration = generationBefore;
            state = stateNow;
            mask = maskNow;
            break;
          }
        }
        if (state !== BigInt(States.Present) || (mask & MailboxResourceBit) === 0n) {
          return {
            ok: false,
            code: "absent",
            message: "device slot is not present or has no mailbox resource",
            slotGeneration,
            ringBase: 0,
            producer: 0n,
            consumer: 0n,
          };
        }
        const ringBase = ringBaseOffset(slotId, direction);
        if (loadU64(slotBase + SlotByte.Generation) !== slotGeneration) {
          return {
            ok: false,
            code: "stale",
            message: "device slot generation changed",
            slotGeneration,
            ringBase,
            producer: 0n,
            consumer: 0n,
          };
        }
        if (loadU64(ringBase + MailboxByte.Generation) !== slotGeneration) {
          return {
            ok: false,
            code: "stale",
            message: "mailbox generation does not match the device slot",
            slotGeneration,
            ringBase,
            producer: 0n,
            consumer: 0n,
          };
        }
        return {
          ok: true,
          code: "ok",
          message: "",
          slotGeneration,
          ringBase,
          producer: loadU64(ringBase + MailboxByte.Producer),
          consumer: loadU64(ringBase + MailboxByte.Consumer),
        };
      }

      function ioFailure(code: DeviceBusIoCode, message: string): DeviceBusIoResult {
        return { ok: false, code, count: 0, bytes: new Uint8Array(0), message };
      }

      function ringPush(
        slotId: number,
        direction: DeviceBusRingDirection,
        input: Uint8Array,
        allowPartial: boolean,
      ): DeviceBusIoResult {
        if (!(input instanceof Uint8Array)) {
          return ioFailure("invalid", "mailbox payload must be a Uint8Array");
        }
        const pre = precheckRing(slotId, direction);
        if (!pre.ok) {
          return ioFailure(pre.code, pre.message);
        }
        const base = pre.ringBase;
        if (pre.producer < pre.consumer) {
          return ioFailure("stale", "mailbox consumer is ahead of producer");
        }
        const used = pre.producer - pre.consumer;
        if (used > BigInt(RingCapacity)) {
          incrementU64(base + MailboxByte.Overflow);
          return ioFailure("overflow", "mailbox producer-consumer distance exceeds capacity");
        }
        const free = BigInt(RingCapacity) - used;
        if (!allowPartial && BigInt(input.length) > BigInt(RingCapacity)) {
          incrementU64(base + MailboxByte.Overflow);
          return ioFailure("overflow", "mailbox payload exceeds ring capacity");
        }
        let take = input.length;
        if (BigInt(take) > free) {
          if (!allowPartial) {
            incrementU64(base + MailboxByte.Overflow);
            return ioFailure("overflow", "mailbox ring is full");
          }
          take = Number(free);
          if (take === 0) {
            return ioFailure("full", "mailbox ring is full");
          }
        }
        if (take === 0) {
          return { ok: true, code: "ok", count: 0, bytes: new Uint8Array(0), message: "" };
        }
        const target = busBytes();
        const dataStart = BaseOffsetBytes + base + RingDataBase;
        const ringOffset = Number(pre.producer % BigInt(RingCapacity));
        const first = Math.min(take, RingCapacity - ringOffset);
        target.set(input.subarray(0, first), dataStart + ringOffset);
        if (take > first) {
          target.set(input.subarray(first, take), dataStart);
        }
        storeU64(base + MailboxByte.Producer, pre.producer + BigInt(take));
        return {
          ok: true,
          code: take === input.length ? "ok" : "partial",
          count: take,
          bytes: new Uint8Array(0),
          message: "",
        };
      }

      function ringPop(
        slotId: number,
        direction: DeviceBusRingDirection,
        maxBytes: number,
      ): DeviceBusIoResult {
        if (!Number.isInteger(maxBytes) || maxBytes < 0 || maxBytes > RingCapacity) {
          return ioFailure("invalid", `maxBytes must be an integer in 0..${String(RingCapacity)}`);
        }
        const pre = precheckRing(slotId, direction);
        if (!pre.ok) {
          return ioFailure(pre.code, pre.message);
        }
        const base = pre.ringBase;
        if (pre.producer < pre.consumer) {
          return ioFailure("stale", "mailbox consumer is ahead of producer");
        }
        const available = pre.producer - pre.consumer;
        if (available > BigInt(RingCapacity)) {
          incrementU64(base + MailboxByte.Overflow);
          return ioFailure("overflow", "mailbox producer-consumer distance exceeds capacity");
        }
        if (available === 0n) {
          return ioFailure("empty", "mailbox ring is empty");
        }
        if (maxBytes === 0) {
          return { ok: true, code: "ok", count: 0, bytes: new Uint8Array(0), message: "" };
        }
        const take = Math.min(maxBytes, Number(available));
        const source = busBytes();
        const dataStart = BaseOffsetBytes + base + RingDataBase;
        const ringOffset = Number(pre.consumer % BigInt(RingCapacity));
        const first = Math.min(take, RingCapacity - ringOffset);
        const out = new Uint8Array(take);
        for (let index = 0; index < first; index += 1) {
          out[index] = source[dataStart + ringOffset + index] ?? 0;
        }
        if (take > first) {
          for (let index = 0; index < take - first; index += 1) {
            out[first + index] = source[dataStart + index] ?? 0;
          }
        }
        storeU64(base + MailboxByte.Consumer, pre.consumer + BigInt(take));
        return { ok: true, code: "ok", count: take, bytes: out, message: "" };
      }

      export function deviceBusPush(
        slotId: number,
        direction: DeviceBusRingDirection,
        bytes: Uint8Array,
        allowPartial = false,
      ): DeviceBusIoResult {
        return ringPush(slotId, direction, bytes, allowPartial);
      }

      export function deviceBusPop(
        slotId: number,
        direction: DeviceBusRingDirection,
        maxBytes: number,
      ): DeviceBusIoResult {
        return ringPop(slotId, direction, maxBytes);
      }

      /** 宿主向设备 H2G 环投递一条完整消息；放不下按 overflow 处理且不移动 producer。 */
      export function deviceBusHostSend(slotId: number, bytes: Uint8Array): DeviceBusIoResult {
        return ringPush(slotId, "h2g", bytes, false);
      }

      /** 宿主向设备 H2G 环投递可接受前段（用于大帧分片流式投递）。 */
      export function deviceBusHostSendPartial(slotId: number, bytes: Uint8Array): DeviceBusIoResult {
        return ringPush(slotId, "h2g", bytes, true);
      }

      /** 宿主从设备 G2H 环读取一段字节并推进 consumer。 */
      export function deviceBusHostReceive(slotId: number, maxBytes: number): DeviceBusIoResult {
        return ringPop(slotId, "g2h", maxBytes);
      }

      export function deviceBusHostRecv(slotId: number, maxBytes: number): DeviceBusIoResult {
        return deviceBusHostReceive(slotId, maxBytes);
      }

      /** 测试/客机夹具：模拟内核向 G2H 环投递设备回复。 */
      export function deviceBusGuestSend(slotId: number, bytes: Uint8Array): DeviceBusIoResult {
        return ringPush(slotId, "g2h", bytes, false);
      }

      export function deviceBusGuestSendPartial(slotId: number, bytes: Uint8Array): DeviceBusIoResult {
        return ringPush(slotId, "g2h", bytes, true);
      }

      /** 测试/客机夹具：模拟内核驱动从 H2G 环接收数据。 */
      export function deviceBusGuestReceive(slotId: number, maxBytes: number): DeviceBusIoResult {
        return ringPop(slotId, "h2g", maxBytes);
      }

      export function deviceBusGuestRecv(slotId: number, maxBytes: number): DeviceBusIoResult {
        return deviceBusGuestReceive(slotId, maxBytes);
      }

      /* 原始位地址辅助，方便测试/工具按契约核对布局。 */
      export function deviceBusSlotBaseBit(slotId: number): number {
        return BaseBit + Config.DeviceBusSlotBit.TableBase + slotId * Config.DeviceBusSlotBit.Stride;
      }

      export function deviceBusMailboxBaseBit(slotId: number): number {
        return BaseBit + Config.DeviceBusMailboxBit.Base + slotId * Config.DeviceBusMailboxBit.SlotStride;
      }

      export function deviceBusRingBaseBit(slotId: number, direction: DeviceBusRingDirection): number {
        return deviceBusMailboxBaseBit(slotId)
          + (direction === "h2g" ? 0 : Config.DeviceBusMailboxBit.SecondRing);
      }

      export function deviceBusPageBaseBit(): number {
        return PageBaseBit;
      }
    }
  }
}
