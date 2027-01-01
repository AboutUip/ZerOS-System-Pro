export namespace ZerOS.Hardware.Clipboard {
  export const ClipboardDescriptor = { className: "data.exchange", protocol: "ZCB1", device: "Browser text clipboard" };
  export const ClipboardMagic = 0x3142435an;
  export const ClipboardVersion = 1n;
  export const ClipboardHeaderBytes = 48;
  export const ClipboardTextLimit = 1024 * 1024;
  export const ClipboardTimeoutMs = 15000;

  export const ClipboardOp = { Read: 1n, Write: 2n, Result: 3n, ConfirmRead: 4n, ConfirmWrite: 5n } as const;
  export function clipboardReadOp(op: bigint): boolean {
    return op === ClipboardOp.Read || op === ClipboardOp.ConfirmRead;
  }
  export const ClipboardStatus = {
    Ok: 0, Denied: 1, Unavailable: 2, TooLarge: 3, Stale: 4,
    Invalid: 5, Expired: 6, ActivationRequired: 7, Failed: 8,
  } as const;
  export type ClipboardStatus = typeof ClipboardStatus[keyof typeof ClipboardStatus];

  export interface ClipboardHeader {
    readonly magic: bigint;
    readonly version: bigint;
    readonly op: bigint;
    readonly id: bigint;
    readonly status: bigint;
    readonly bytes: bigint;
  }

  export function readClipboardHeader(bytes: Uint8Array): ClipboardHeader {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return {
      magic: view.getBigUint64(0, true), version: view.getBigUint64(8, true),
      op: view.getBigUint64(16, true), id: view.getBigUint64(24, true),
      status: view.getBigUint64(32, true), bytes: view.getBigUint64(40, true),
    };
  }

  export function clipboardHeader(op: bigint, id: bigint, status: ClipboardStatus, bytes: number): Uint8Array {
    const header = new Uint8Array(ClipboardHeaderBytes);
    const view = new DataView(header.buffer);
    [ClipboardMagic, ClipboardVersion, op, id, BigInt(status), BigInt(bytes)].forEach((word, index) => {
      view.setBigUint64(index * 8, word, true);
    });
    return header;
  }

  // Private page/board messages, not part of the guest wire ABI.
  export interface ClipboardCall {
    readonly serial: number;
    readonly focus: number;
    readonly deadline: number;
    readonly generation: bigint;
    readonly lease: bigint;
    readonly words: BigInt64Array;
    readonly generationIndex: number;
    readonly leaseIndex: number;
    readonly read: boolean;
    readonly confirm: boolean;
    readonly capacity: number;
    readonly text: string;
  }

  export interface ClipboardReply {
    readonly serial: number;
    readonly status: ClipboardStatus;
    readonly bytes: Uint8Array<ArrayBuffer>;
  }
}
