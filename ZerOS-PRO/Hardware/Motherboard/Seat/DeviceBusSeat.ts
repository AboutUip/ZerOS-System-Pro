/**
 * @module ZerOS.Hardware.Motherboard.DeviceBusSeat
 * @description Motherboard/expansion runtime DeviceBus registration and hotplug API.
 *
 * The motherboard owns the shared supervisor page. These helpers keep the
 * generic DeviceBus runtime independent from any fixed provider or protocol
 * catalogue: virtual hardware can insert, update, replace or remove arbitrary
 * class/protocol devices on slots 0..15 at runtime.
 */
import { ZerOS as BusRoot } from "../../DeviceBus/Host/DeviceBusPage";
import { type ZerOS as BusTypesRoot } from "../../DeviceBus/Host/DeviceBusPage";
import { ZerOS as VirtualInputRoot } from "../../DeviceBus/Host/DefaultVirtualInput";
import { ZerOS as CpuSeatRoot } from "./CpuSeat";
import { ZerOS as ClipboardRoot } from "../../Clipboard/Host/ClipboardDevice";
import { ZerOS as ClipboardProtocolRoot } from "../../Clipboard/Structure/ClipboardProtocol";
import { ZerOS as InputRoot } from "../../Input/Host/InputRingPage";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      const Bus = BusRoot.Hardware.DeviceBus;
      const VirtualInput = VirtualInputRoot.Hardware.DeviceBus;
      const notifyCpuAttention = CpuSeatRoot.Hardware.Motherboard.notifyCpuAttention;
      const Input = InputRoot.Hardware.Input;
      const Clipboard = ClipboardProtocolRoot.Hardware.Clipboard;
      let clipboardAttached = false;

      function wakeDeviceBusGuest(): void {
        notifyCpuAttention();
      }

      export function attachClipboardDevice(port: MessagePort, focus: SharedArrayBuffer): void {
        if (clipboardAttached || focus.byteLength !== 4 || typeof Atomics.waitAsync !== "function") {
          port.close();
          return;
        }
        bootDeviceBus();
        const inserted = hotplugExpansionDevice(Clipboard.ClipboardDescriptor);
        if (!inserted.ok) {
          port.close();
          return;
        }
        clipboardAttached = true;
        new ClipboardRoot.Hardware.Clipboard.ClipboardDevice(
          inserted.slotId, inserted.generation, port, new Int32Array(focus), wakeDeviceBusGuest,
        );
      }

      /** Generic wake for host writes into any DeviceBus mailbox. */
      export function notifyDeviceBusHostActivity(): void {
        wakeDeviceBusGuest();
      }

      export type ExpansionDeviceDescriptor = BusTypesRoot.Hardware.DeviceBus.DeviceBusDeviceDescriptor;
      export type ExpansionDeviceResult = BusTypesRoot.Hardware.DeviceBus.DeviceBusMutationResult;
      export type ExpansionDeviceSlot = BusTypesRoot.Hardware.DeviceBus.DeviceBusSlotInfo;

      /** 初始化 DeviceBus 并补上默认虚拟键盘/指针两个动态设备。 */
      export function bootDeviceBus(): void {
        Bus.initializeDeviceBus();
        VirtualInput.ensureDefaultVirtualInputDevices();
      }

      /** 通用运行时注册：在指定空 slot 插入任意 class/protocol 设备。 */
      export function registerExpansionDeviceSlot(
        slotId: number,
        descriptor: ExpansionDeviceDescriptor,
      ): ExpansionDeviceResult {
        Bus.initializeDeviceBus();
        const result = Bus.insertDevice(slotId, descriptor);
        if (result.ok) wakeDeviceBusGuest();
        return result;
      }

      /** 更新指定 slot 设备，generation/hotplugSeq 自动递增并清空旧邮箱。 */
      export function updateExpansionDeviceSlot(
        slotId: number,
        descriptor: ExpansionDeviceDescriptor,
      ): ExpansionDeviceResult {
        Bus.initializeDeviceBus();
        const result = Bus.updateDevice(slotId, descriptor);
        if (result.ok) {
          Input.notifyMailboxActivity();
          wakeDeviceBusGuest();
        }
        return result;
      }

      /** 更换指定 slot 设备（空则插入，占用则换代更新）。 */
      export function replaceExpansionDeviceSlot(
        slotId: number,
        descriptor: ExpansionDeviceDescriptor,
      ): ExpansionDeviceResult {
        Bus.initializeDeviceBus();
        const result = Bus.replaceDevice(slotId, descriptor);
        if (result.ok) {
          Input.notifyMailboxActivity();
          wakeDeviceBusGuest();
        }
        return result;
      }

      /** 运行期移除设备，等待中的默认输入帧不会再投递到新代次。 */
      export function removeExpansionDeviceSlot(slotId: number): ExpansionDeviceResult {
        Bus.initializeDeviceBus();
        const result = Bus.removeDevice(slotId);
        if (result.ok) {
          Input.notifyMailboxActivity();
          wakeDeviceBusGuest();
        }
        return result;
      }

      /** 选第一个空 slot 热插拔设备。 */
      export function hotplugExpansionDevice(descriptor: ExpansionDeviceDescriptor): ExpansionDeviceResult {
        Bus.initializeDeviceBus();
        const result = Bus.hotplugDevice(descriptor);
        if (result.ok) wakeDeviceBusGuest();
        return result;
      }

      export function expansionDeviceSlot(slotId: number): ExpansionDeviceSlot | null {
        return Bus.deviceBusSlot(slotId);
      }

      export function expansionDeviceSlots(): readonly ExpansionDeviceSlot[] {
        return Bus.deviceBusSlots();
      }

      /* 通用别名：主板/扩展层直接按 DeviceBus 动词调用。 */
      export function insertDevice(slotId: number, descriptor: ExpansionDeviceDescriptor): ExpansionDeviceResult {
        return registerExpansionDeviceSlot(slotId, descriptor);
      }

      export function updateDevice(slotId: number, descriptor: ExpansionDeviceDescriptor): ExpansionDeviceResult {
        return updateExpansionDeviceSlot(slotId, descriptor);
      }

      export function replaceDevice(slotId: number, descriptor: ExpansionDeviceDescriptor): ExpansionDeviceResult {
        return replaceExpansionDeviceSlot(slotId, descriptor);
      }

      export function removeDevice(slotId: number): ExpansionDeviceResult {
        return removeExpansionDeviceSlot(slotId);
      }

      export function hotplugDevice(descriptor: ExpansionDeviceDescriptor): ExpansionDeviceResult {
        return hotplugExpansionDevice(descriptor);
      }

      export function publishVirtualKeyboardFrame(frame: Uint8Array): boolean {
        return VirtualInput.publishVirtualKeyboardFrame(frame);
      }

      export function publishVirtualPointerFrame(frame: Uint8Array): boolean {
        return VirtualInput.publishVirtualPointerFrame(frame);
      }

      export function flushVirtualInputFrames(): number {
        return VirtualInput.flushDefaultVirtualInput();
      }

      export function pendingVirtualInputBytes(): number {
        return VirtualInput.defaultVirtualInputPendingBytes();
      }
    }
  }
}
