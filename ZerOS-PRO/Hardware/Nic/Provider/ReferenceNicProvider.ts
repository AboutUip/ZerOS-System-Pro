/**
 * @module ZerOS.Hardware.Nic.ReferenceNicProvider
 * @description 官方网卡插头
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 把 ZNC2 装成扩展口能 Bind 的插头。
 * Load 与 Boot 不连接 Rust。服务没启动时，交换返回未就绪。
 * 不解析以太网帧，也不管理连接。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. ReferenceNicProvider
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import type { ZerOS as ExpansionProviderRoot } from "../../Motherboard/Slot/Expansion/ExpansionProvider";
import { ZerOS as ConfigRoot } from "../Config/NicConfig";
import { ZerOS as StatusRoot } from "../Enum/NicStatus";
import { ZerOS as RuntimeRoot } from "../Bootstrap/NicRuntime";
import { ChannelCancel, ChannelPoll, ChannelReady, ChannelSubmit, NicChannelPort } from "./NicChannelPort";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Nic {
      const Protocol = ConfigRoot.Hardware.Nic.NicConfig.Protocol;
      const ExchangeProtocol = ConfigRoot.Hardware.Nic.NicConfig.ExchangeProtocol;
      const WordOctets = ConfigRoot.Hardware.Nic.NicConfig.WordOctets;
      const FrameMax = ConfigRoot.Hardware.Nic.NicConfig.FrameMax;
      const CarryBatchFlag = ConfigRoot.Hardware.Nic.NicConfig.CarryBatchFlag;
      const NicStatusOk = StatusRoot.Hardware.Nic.NicStatusOk;
      const NicStatusBadArgument = StatusRoot.Hardware.Nic.NicStatusBadArgument;
      const channel = new NicChannelPort();
      const control = RuntimeRoot.Hardware.Nic.control;
      const offeredRadioText = RuntimeRoot.Hardware.Nic.offeredRadioText;
      const offeredVirtualText = RuntimeRoot.Hardware.Nic.offeredVirtualText;
      const virtualSegmentAllowed = RuntimeRoot.Hardware.Nic.virtualSegmentAllowed;
      const configureWire = RuntimeRoot.Hardware.Nic.configureWire;
      const txSelection = RuntimeRoot.Hardware.Nic.txSelection;
      const sendRawFrame = RuntimeRoot.Hardware.Nic.sendRawFrame;
      const sendBatchBytes = RuntimeRoot.Hardware.Nic.sendBatchBytes;
      const receiveFrameQueue = RuntimeRoot.Hardware.Nic.receiveFrameQueue;
      const receiveBatch = RuntimeRoot.Hardware.Nic.receiveBatch;

      function emptyBytes(): Uint8Array {
        return new Uint8Array(0);
      }

      /** 官方参考网卡。启动时不访问网络。 */
      export const ReferenceNicProvider: ExpansionProviderRoot.Hardware.Motherboard.Slot.ExpansionProvider = {
        ProviderId: "ZerOS-Reference-Nic",
        ProviderVendor: "ZerOS-Team",
        ActiveProtocol: ExchangeProtocol,
        DeviceProtocol: Protocol,
        Load(): void {
          channel.reset();
        },
        Boot(): void {
          return;
        },
        Exchange(direction: number, payload: Uint8Array): Uint8Array | Promise<Uint8Array> {
          if (direction !== 0 || payload.length !== WordOctets) {
            throw new Error("[ZerOS.Hardware.Nic.ReferenceNicProvider] 控制字方向或长度不合法");
          }
          if (payload[0] === ChannelCancel || payload[0] === ChannelReady) {
            const generation = Number(new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getBigUint64(0, true) >> 8n);
            const reply = new Uint8Array(WordOctets);
            if (payload[0] === ChannelCancel) channel.cancel(generation);
            else new DataView(reply.buffer).setBigUint64(0, BigInt(channel.ready(generation)), true);
            return reply;
          }
          return control(direction, payload);
        },
        Offer(request: Uint8Array, replyMax: number): Promise<{ readonly status: number; readonly bytes: Uint8Array }> {
          if (replyMax === ChannelSubmit) {
            const status = channel.submit(request) ? NicStatusOk : NicStatusBadArgument;
            return Promise.resolve({ status, bytes: emptyBytes() });
          }
          if (!Number.isInteger(replyMax) || replyMax < 0 || replyMax > FrameMax) {
            return Promise.resolve({ status: NicStatusBadArgument, bytes: emptyBytes() });
          }
          const radioText = offeredRadioText(request);
          if (radioText !== null) {
            return Promise.resolve({ status: configureWire(radioText), bytes: emptyBytes() });
          }
          const wireOffer = offeredVirtualText(request);
          if (wireOffer !== null) {
            if (!virtualSegmentAllowed(wireOffer)) {
              return Promise.resolve({ status: NicStatusBadArgument, bytes: emptyBytes() });
            }
            return Promise.resolve({ status: configureWire(wireOffer), bytes: emptyBytes() });
          }
          const selection = txSelection();
          if (selection.mode === 1) {
            return sendBatchBytes(request, selection.queue).then((reply) => {
              if (reply.status !== NicStatusOk) {
                return { status: reply.status, bytes: emptyBytes() };
              }
              if (replyMax < 8) {
                return { status: NicStatusOk, bytes: emptyBytes() };
              }
              const bytes = new Uint8Array(8);
              new DataView(bytes.buffer).setBigUint64(0, reply.sent, true);
              return { status: NicStatusOk, bytes };
            });
          }
          return sendRawFrame(request, selection.queue).then((status) => ({
            status,
            bytes: emptyBytes(),
          }));
        },
        Carry(handle: number, offset: number, count: number): Promise<{ readonly status: number; readonly bytes: Uint8Array }> {
          if (handle === ChannelPoll) {
            return Promise.resolve({ status: NicStatusOk, bytes: channel.take(offset, count) });
          }
          /* niccore passes waitMs (optionally OR CarryBatchFlag) in handle,
             and the RX queue number in offset; 0/1 both mean queue 1. */
          if (!Number.isInteger(handle) || handle < 0 || !Number.isInteger(offset) || offset < 0
            || !Number.isInteger(count) || count < 0) {
            return Promise.resolve({ status: NicStatusBadArgument, bytes: emptyBytes() });
          }
          const batch = handle >= CarryBatchFlag;
          const wait = batch ? handle - CarryBatchFlag : handle;
          if (wait < 0 || wait > 60000) {
            return Promise.resolve({ status: NicStatusBadArgument, bytes: emptyBytes() });
          }
          const queue = offset === 0 ? 1 : offset;
          const pending = batch
            ? receiveBatch(queue, count, wait > 0 ? wait : undefined)
            : receiveFrameQueue(queue, count, wait > 0 ? wait : undefined);
          return pending.then((reply) => ({
            status: reply.status === NicStatusOk ? NicStatusOk : reply.status,
            bytes: reply.bytes,
          }));
        },
      };
    }
  }
}
