/**
 * @module ZerOS.Hardware.DeviceBus.DefaultVirtualInput
 * @description Default virtual keyboard/pointer devices on dynamic DeviceBus slots.
 *
 * Slot 0 exposes input.keyboard / ZKP2 and slot 1 exposes input.pointer / ZPP2
 * with resourceMask=1. Host input continues to fill the legacy ZKP2/ZPP2 rings
 * for firmware/no-driver fallback while the same wire frames are streamed into
 * the corresponding H2G mailbox rings. Large keyboard frames are split across
 * mailbox capacity and flushed as the guest driver drains the ring.
 */
import { ZerOS as DeviceBusPageRoot } from "./DeviceBusPage";
import { type ZerOS as DeviceBusPageTypesRoot } from "./DeviceBusPage";
import { ZerOS as InputProtocolRoot } from "../../Keyboard/Structure/InputProtocol";

export namespace ZerOS {
  export namespace Hardware {
    export namespace DeviceBus {
      const Bus = DeviceBusPageRoot.Hardware.DeviceBus;
      const parseKeyboardEvent = InputProtocolRoot.Hardware.Keyboard.parseKeyboardEvent;
      const parsePointerEvent = InputProtocolRoot.Hardware.Pointer.parsePointerEvent;
      const Zkp2Status = InputProtocolRoot.Hardware.Keyboard.Zkp2Status;
      const Zpp2Status = InputProtocolRoot.Hardware.Pointer.Zpp2Status;
      const EmptyState = 0;
      const PresentState = 1;
      const MailboxBit = 1n;
      const MaxPendingBytes = 8 * 1024 * 1024;
      const KeyboardMaxTextBytes = 65536;
      const KeyboardHeaderBytes = 56;
      const ByteEncoder = new TextEncoder();

      export const DefaultVirtualKeyboardSlotId = 0;
      export const DefaultVirtualPointerSlotId = 1;
      export const DefaultVirtualKeyboardClass = "input.keyboard";
      export const DefaultVirtualKeyboardProtocol = "ZKP2";
      export const DefaultVirtualPointerClass = "input.pointer";
      export const DefaultVirtualPointerProtocol = "ZPP2";
      const DefaultVirtualKeyboardClassBytes = ByteEncoder.encode(DefaultVirtualKeyboardClass);
      const DefaultVirtualKeyboardProtocolBytes = ByteEncoder.encode(DefaultVirtualKeyboardProtocol);
      const DefaultVirtualPointerClassBytes = ByteEncoder.encode(DefaultVirtualPointerClass);
      const DefaultVirtualPointerProtocolBytes = ByteEncoder.encode(DefaultVirtualPointerProtocol);

      export const DefaultVirtualKeyboardDescriptor: DeviceBusPageTypesRoot.Hardware.DeviceBus.DeviceBusDeviceDescriptor = {
        className: DefaultVirtualKeyboardClass,
        vendor: "ZerOS",
        device: "VirtualKeyboard",
        protocol: DefaultVirtualKeyboardProtocol,
        resourceMask: MailboxBit,
        state: PresentState,
      };

      export const DefaultVirtualPointerDescriptor: DeviceBusPageTypesRoot.Hardware.DeviceBus.DeviceBusDeviceDescriptor = {
        className: DefaultVirtualPointerClass,
        vendor: "ZerOS",
        device: "VirtualPointer",
        protocol: DefaultVirtualPointerProtocol,
        resourceMask: MailboxBit,
        state: PresentState,
      };

      interface PendingFrame {
        readonly frame: Uint8Array;
        sent: number;
      }

      interface VirtualChannel {
        readonly kind: "keyboard" | "pointer";
        readonly slotId: number;
        readonly classBytes: Uint8Array;
        readonly protocolBytes: Uint8Array;
        pending: PendingFrame[];
        pendingBytes: number;
        pendingGeneration: bigint | null;
      }

      const keyboardChannel: VirtualChannel = {
        kind: "keyboard",
        slotId: DefaultVirtualKeyboardSlotId,
        classBytes: DefaultVirtualKeyboardClassBytes,
        protocolBytes: DefaultVirtualKeyboardProtocolBytes,
        pending: [],
        pendingBytes: 0,
        pendingGeneration: null,
      };

      const pointerChannel: VirtualChannel = {
        kind: "pointer",
        slotId: DefaultVirtualPointerSlotId,
        classBytes: DefaultVirtualPointerClassBytes,
        protocolBytes: DefaultVirtualPointerProtocolBytes,
        pending: [],
        pendingBytes: 0,
        pendingGeneration: null,
      };

      function clearChannel(channel: VirtualChannel): void {
        channel.pending = [];
        channel.pendingBytes = 0;
        channel.pendingGeneration = null;
      }

      export function resetDefaultVirtualInput(): void {
        clearChannel(keyboardChannel);
        clearChannel(pointerChannel);
      }

      /* 热路径只返回匹配的 generation，避免每次发布解码/分配描述字符串。 */
      function slotMatches(channel: VirtualChannel): bigint | null {
        return Bus.deviceBusSlotGenerationMatch(
          channel.slotId,
          channel.classBytes,
          channel.protocolBytes,
          MailboxBit,
        );
      }

      function validateKeyboardFrame(frame: Uint8Array): boolean {
        if (frame.length < KeyboardHeaderBytes || frame.length > KeyboardHeaderBytes + KeyboardMaxTextBytes) {
          return false;
        }
        return parseKeyboardEvent(frame).status === Zkp2Status.Ok;
      }

      function validatePointerFrame(frame: Uint8Array): boolean {
        return frame.length === 96 && parsePointerEvent(frame).status === Zpp2Status.Ok;
      }

      function flushChannel(channel: VirtualChannel): number {
        if (channel.pending.length === 0) {
          return 0;
        }
        const generation = slotMatches(channel);
        if (generation === null) {
          clearChannel(channel);
          return 0;
        }
        if (channel.pendingGeneration !== null && channel.pendingGeneration !== generation) {
          clearChannel(channel);
          return 0;
        }
        channel.pendingGeneration = generation;
        let delivered = 0;
        while (channel.pending.length > 0) {
          const head = channel.pending[0];
          if (head === undefined) {
            break;
          }
          const remaining = head.frame.subarray(head.sent);
          const result = Bus.deviceBusHostSendPartial(channel.slotId, remaining);
          if (!result.ok) {
            if (result.code === "full") {
              break;
            }
            clearChannel(channel);
            break;
          }
          if (result.count <= 0) {
            break;
          }
          head.sent += result.count;
          channel.pendingBytes -= result.count;
          delivered += result.count;
          if (head.sent >= head.frame.length) {
            channel.pending.shift();
          }
        }
        if (channel.pending.length === 0) {
          channel.pendingBytes = 0;
          channel.pendingGeneration = null;
        }
        return delivered;
      }

      function publishFrame(channel: VirtualChannel, frame: Uint8Array, valid: (value: Uint8Array) => boolean): boolean {
        if (!(frame instanceof Uint8Array) || !valid(frame)) {
          return false;
        }
        const generation = slotMatches(channel);
        if (generation === null) {
          clearChannel(channel);
          return false;
        }
        if (channel.pendingGeneration !== null && channel.pendingGeneration !== generation) {
          clearChannel(channel);
        }
        if (channel.pending.length === 0) {
          /* 常规 <4 KiB 帧同步直写，不复制、不排队、不依赖定时器。 */
          const direct = Bus.deviceBusHostSendPartial(channel.slotId, frame);
          if (direct.ok) {
            if (direct.count === frame.length) {
              return true;
            }
            if (direct.count > 0) {
              const rest = frame.slice(direct.count);
              channel.pendingGeneration = generation;
              channel.pending.push({ frame: rest, sent: 0 });
              channel.pendingBytes += rest.length;
              return true;
            }
          } else if (direct.code !== "full") {
            clearChannel(channel);
            return false;
          }
        }
        if (channel.pendingBytes + frame.length > MaxPendingBytes) {
          return false;
        }
        const copy = frame.slice();
        channel.pendingGeneration ??= generation;
        channel.pending.push({ frame: copy, sent: 0 });
        channel.pendingBytes += copy.length;
        flushChannel(channel);
        return true;
      }

      /** 确保默认动态虚拟键盘/指针设备已坐上 DeviceBus 的固定 slot。 */
      export function ensureDefaultVirtualInputDevices(): void {
        if (Bus.initializeDeviceBus()) {
          resetDefaultVirtualInput();
        }
        const ensure = (
          channel: VirtualChannel,
          descriptor: DeviceBusPageTypesRoot.Hardware.DeviceBus.DeviceBusDeviceDescriptor,
        ): void => {
          const slot = Bus.deviceBusSlot(channel.slotId);
          if (slot === null) {
            return;
          }
          /* 只补从未使用过的空 slot；运行期被移除/换别的设备的 slot 不自动抢回。 */
          if (slot.state === EmptyState && slot.generation === 0n) {
            Bus.insertDevice(channel.slotId, descriptor);
          }
        };
        ensure(keyboardChannel, DefaultVirtualKeyboardDescriptor);
        ensure(pointerChannel, DefaultVirtualPointerDescriptor);
      }

      /** 投递一条 ZKP2 键盘帧到默认虚拟键盘 slot 的 H2G mailbox。 */
      export function publishVirtualKeyboardFrame(frame: Uint8Array): boolean {
        return publishFrame(keyboardChannel, frame, validateKeyboardFrame);
      }

      /** 投递一条 ZPP2 指针帧到默认虚拟指针 slot 的 H2G mailbox。 */
      export function publishVirtualPointerFrame(frame: Uint8Array): boolean {
        return publishFrame(pointerChannel, frame, validatePointerFrame);
      }

      /** 把因环满暂存的大帧/积压按当前空闲容量继续推入 H2G 环。返回本次写入字节数。 */
      export function flushDefaultVirtualInput(): number {
        return flushChannel(keyboardChannel) + flushChannel(pointerChannel);
      }

      export function defaultVirtualInputPendingBytes(): number {
        return keyboardChannel.pendingBytes + pointerChannel.pendingBytes;
      }
    }
  }
}
