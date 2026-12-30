/**
 * @module ZerOS.Hardware.Nic.NicSelfCheck
 * @description ZNC2 宿主侧自检
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 核对协议常量、能力字的编解码、短答复，以及 virtual:NAME 的字符串配置。
 * configure(2) 的后 6 个八位组即使填满也不是段名。ARP、ICMP、UDP 帧仍走帧通道。
 * 不访问 Rust 服务。引导时调用，服务没启动也不许失败。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. runNicSelfCheck
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../Config/NicConfig";
import { ZerOS as StatusRoot } from "../Enum/NicStatus";
import { ZerOS as RuntimeRoot } from "../Bootstrap/NicRuntime";
import { ZerOS as WireRoot } from "../Structure/NicWire";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Nic {
      const Protocol: string = ConfigRoot.Hardware.Nic.NicConfig.Protocol;
      const FrameMax: number = ConfigRoot.Hardware.Nic.NicConfig.FrameMax;
      const QueueDepth: number = ConfigRoot.Hardware.Nic.NicConfig.QueueDepth;
      const WordOctets = ConfigRoot.Hardware.Nic.NicConfig.WordOctets;
      const NicStatusOk = StatusRoot.Hardware.Nic.NicStatusOk;
      const NicStatusNotReady = StatusRoot.Hardware.Nic.NicStatusNotReady;
      const decodeInfo = RuntimeRoot.Hardware.Nic.decodeInfo;
      const encodeInfo = RuntimeRoot.Hardware.Nic.encodeInfo;
      const controlConfigText = RuntimeRoot.Hardware.Nic.controlConfigText;
      const offeredVirtualText = RuntimeRoot.Hardware.Nic.offeredVirtualText;
      const virtualSegmentAllowed = RuntimeRoot.Hardware.Nic.virtualSegmentAllowed;
      const encodeNicConfig = WireRoot.Hardware.Nic.encodeNicConfig;
      const decodeNicConfig = WireRoot.Hardware.Nic.decodeNicConfig;
      const encodeNicBatch = WireRoot.Hardware.Nic.encodeNicBatch;
      const decodeNicBatch = WireRoot.Hardware.Nic.decodeNicBatch;
      const checkPrefix = "[ZerOS.Hardware.Nic.NicSelfCheck]";

      function fail(message: string): never {
        throw new Error(`${checkPrefix} ${message}`);
      }

      /** 引导时调用。只用内存里的字，不打开套接字。 */
      export function runNicSelfCheck(): void {
        if (Protocol !== "ZNC2") {
          fail("协议标识不是 ZNC2");
        }
        const exampleConfig = {
          endpoint: 1n,
          generation: 1n,
          frameBytes: 1048576n,
          batchBytes: 16777216n,
          packets: 1024n,
          rxQueues: 8n,
          txQueues: 8n,
        };
        const configBytes = encodeNicConfig(exampleConfig);
        const decodedConfig = decodeNicConfig(configBytes);
        if (decodedConfig.frameBytes !== exampleConfig.frameBytes
          || decodedConfig.batchBytes !== exampleConfig.batchBytes
          || decodedConfig.packets !== exampleConfig.packets
          || decodedConfig.rxQueues !== exampleConfig.rxQueues
          || decodedConfig.txQueues !== exampleConfig.txQueues) {
          fail("ZNC2 配置编码往返不一致");
        }
        const sampleFrame = new Uint8Array(14);
        const batchBytes = encodeNicBatch([sampleFrame], {
          frameBytes: exampleConfig.frameBytes,
          batchBytes: exampleConfig.batchBytes,
          packets: exampleConfig.packets,
        });
        if (decodeNicBatch(batchBytes).length !== 1) {
          fail("ZNC2 帧批编码往返不一致");
        }
        if (FrameMax < 1500) {
          fail("帧上界小于最小以太网帧");
        }
        if (QueueDepth < 1) {
          fail("接收队列深度不是正数");
        }
        const sample = encodeInfo({
          status: NicStatusOk,
          frameMax: 9000,
          queueDepth: 8,
          wireKind: 1,
        });
        if (sample.length !== WordOctets) {
          fail("能力字不是 8 个八位组");
        }
        const decoded = decodeInfo(sample);
        if (decoded.status !== NicStatusOk
          || decoded.frameMax !== 9000
          || decoded.queueDepth !== 8
          || decoded.wireKind !== 1) {
          fail("能力字来回不一致");
        }
        const short = decodeInfo(Uint8Array.of(NicStatusOk, 0, 0, 0));
        if (short.status !== NicStatusNotReady) {
          fail("短答复没有按未就绪处理");
        }
        const bare = controlWord(2, []);
        if (controlConfigText(bare) !== "virtual") {
          fail("裸 virtual 没有收成 virtual");
        }
        const stuffed = controlWord(2, [118, 105, 114, 116, 117, 97]);
        if (controlConfigText(stuffed) !== "virtual") {
          fail("段名进了控制字剩余字节");
        }
        if (controlConfigText(controlWord(0, [9, 9, 9, 9, 9, 9])) !== "loopback") {
          fail("回环控制字没有收成 loopback");
        }
        if (controlConfigText(controlWord(1, [10, 0, 0, 1, 0x1f, 0x90])) !== "udp:10.0.0.1:8080") {
          fail("UDP 控制字没有收成地址");
        }
        if (controlConfigText(controlWord(3, [])) !== "radio:link") {
          fail("radio 控制字没有收成 radio:link");
        }
        if (controlConfigText(controlWord(9, [])) !== null) {
          fail("不认识的线种类被收成了文本");
        }
        const named = offeredVirtualText(ascii("virtual:Lab"));
        if (named !== "virtual:Lab") {
          fail("virtual:NAME 没有原样留下");
        }
        if (!virtualSegmentAllowed("virtual:Lab") || !virtualSegmentAllowed("virtual:default") || !virtualSegmentAllowed("virtual:a_b-1")) {
          fail("合法段名被拒绝");
        }
        const letters = "abcdefghijklmnopqrstuvwxyz012345";
        if (!virtualSegmentAllowed(`virtual:${letters}`)) {
          fail("32 个字符的段名被拒绝");
        }
        if (virtualSegmentAllowed(`virtual:${letters}x`)) {
          fail("超长段名被接受");
        }
        if (virtualSegmentAllowed("virtual:") || virtualSegmentAllowed("virtual:bad name") || virtualSegmentAllowed("virtual:../x")) {
          fail("非法段名会送进 configureWire");
        }
        const emptyName = offeredVirtualText(ascii("virtual:"));
        if (emptyName !== "virtual:") {
          fail("空段名掉进了帧通道");
        }
        const spaced = offeredVirtualText(ascii("virtual:bad name"));
        if (spaced !== "virtual:bad name") {
          fail("带空格的段名没有留在字符串通道上");
        }
        if (virtualSegmentAllowed(spaced)) {
          fail("带空格的段名没有停在失败上");
        }
        if (offeredVirtualText(ascii("virtual")) !== null) {
          fail("裸 virtual 被当成了带段名的文本");
        }
        const frame = Uint8Array.of(255, 255, 255, 255, 255, 255, 2, 0, 0, 0, 0, 1, 8, 0, 78, 73, 67, 49);
        if (offeredVirtualText(frame) !== null) {
          fail("以太网帧被当成了段名配置");
        }
        if (offeredVirtualText(ascii(`virtual:${"a".repeat(89)}`)) !== null) {
          fail("超长文本仍走了字符串配置");
        }
        if (!virtualSegmentAllowed("virtual:lab-01")) {
          fail("对照段名 lab-01 本身不合法");
        }
        const namedTail = controlWord(2, [108, 97, 98, 45, 48, 49]);
        if (namedTail.length !== WordOctets || namedTail[0] !== 1 || namedTail[1] !== 2) {
          fail("configure(2) 控制字布局不对");
        }
        if (namedTail[2] !== 108 || namedTail[3] !== 97 || namedTail[4] !== 98
          || namedTail[5] !== 45 || namedTail[6] !== 48 || namedTail[7] !== 49) {
          fail("configure(2) 的后 6 个八位组没有留在控制字里");
        }
        if (controlConfigText(namedTail) !== "virtual") {
          fail("configure(2) 的后 6 个八位组被当成了段名");
        }
        const colonTail = controlWord(2, [58, 108, 97, 98, 120, 120]);
        if (controlConfigText(colonTail) !== "virtual") {
          fail("configure(2) 的后 6 个八位组被拼成了 virtual:NAME");
        }
        if (controlConfigText(controlWord(2, [255, 255, 255, 255, 255, 255])) !== "virtual") {
          fail("configure(2) 填满的后 6 个八位组改变了线");
        }
        if (controlConfigText(controlWord(2, [10, 0, 0, 1, 0x1f, 0x90])) !== "virtual") {
          fail("configure(2) 的地址和端口被当成了 UDP 或段名");
        }
        if (offeredVirtualText(namedTail) !== null || offeredVirtualText(colonTail) !== null) {
          fail("configure(2) 控制字走进了字符串段名通道");
        }
        const arp = Uint8Array.of(
          255, 255, 255, 255, 255, 255,
          2, 0, 0, 0, 0, 2,
          8, 6,
          0, 1, 8, 0, 6, 4, 0, 1,
          2, 0, 0, 0, 0, 2,
          10, 0, 0, 2,
          0, 0, 0, 0, 0, 0,
          10, 0, 0, 1,
        );
        if (arp.length !== 42 || offeredVirtualText(arp) !== null) {
          fail("ARP 帧被当成了段名配置");
        }
        const icmp = Uint8Array.of(
          2, 0, 0, 0, 0, 1,
          2, 0, 0, 0, 0, 2,
          8, 0,
          69, 0, 0, 32,
          0, 1, 0, 0,
          64, 1, 0, 0,
          10, 0, 0, 2,
          10, 0, 0, 1,
          8, 0, 0, 0, 7, 209, 0, 1, 78, 73, 67, 49,
        );
        if (icmp.length !== 46 || offeredVirtualText(icmp) !== null) {
          fail("ICMP 帧被当成了段名配置");
        }
        const udp = Uint8Array.of(
          2, 0, 0, 0, 0, 1,
          2, 0, 0, 0, 0, 2,
          8, 0,
          69, 0, 0, 35,
          0, 0, 0, 0,
          64, 17, 0, 0,
          10, 0, 0, 2,
          10, 0, 0, 1,
          4, 0, 0, 7, 0, 15, 0, 0,
          110, 101, 116, 101, 99, 104, 111,
        );
        if (udp.length !== 49 || offeredVirtualText(udp) !== null) {
          fail("UDP 帧被当成了段名配置");
        }
      }

      function controlWord(wire: number, rest: readonly number[]): Uint8Array {
        const payload = new Uint8Array(WordOctets);
        payload[0] = 1;
        payload[1] = wire;
        for (let index = 0; index < rest.length && index < 6; index += 1) {
          payload[index + 2] = rest[index] ?? 0;
        }
        return payload;
      }

      function ascii(text: string): Uint8Array {
        const bytes = new Uint8Array(text.length);
        for (let index = 0; index < text.length; index += 1) {
          bytes[index] = text.charCodeAt(index);
        }
        return bytes;
      }
    }
  }
}
