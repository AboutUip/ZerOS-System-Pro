/**
 * @module ZerOS.Hardware.Crypto.ReferenceCryptoProvider
 * @description ZCR1 无状态密码运算。只处理一次 Offer 的字节，不保留密钥或句柄。
 */
import type { ZerOS as SlotRoot } from "../../Motherboard/Slot/Expansion/ExpansionProvider";
import { ZerOS as ConfigRoot } from "../Config/CryptoConfig";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Crypto {
      const Config = ConfigRoot.Hardware.Crypto.CryptoConfig;
      const hashes = ["SHA-256", "SHA-384", "SHA-512"];
      const sizes = [32, 48, 64];

      function failure(status: number): { status: number; bytes: Uint8Array } {
        return { status, bytes: new Uint8Array(0) };
      }

      async function execute(request: Uint8Array, limit: number): Promise<{ status: number; bytes: Uint8Array }> {
        if (request.length < Config.HeaderBytes || request.length > Config.MaxBytes
          || !Number.isInteger(limit) || limit < 0 || limit > Config.MaxBytes) return failure(22);
        const view = new DataView(request.buffer, request.byteOffset, request.byteLength);
        const op = view.getUint32(0, true);
        const k = view.getUint32(4, true);
        const a = view.getUint32(8, true);
        const n = view.getUint32(12, true);
        if (Config.HeaderBytes + k + a + n !== request.length) return failure(22);
        if (typeof globalThis.crypto === "undefined") return failure(95);
        if (typeof globalThis.crypto.subtle === "undefined") return failure(95);
        const api = globalThis.crypto.subtle;
        // Snapshot before the first await, including when the transport uses shared memory.
        const buf = new Uint8Array(request.subarray(Config.HeaderBytes));
        const key = buf.subarray(0, k);
        const aux = buf.subarray(k, k + a);
        const data = buf.subarray(k + a);
        try {
          let result: ArrayBuffer;
          if (op === 1) {
            if (k !== 32 || a !== 0 || n !== 32 || limit < 32) return failure(22);
            // RFC 8410 OneAsymmetricKey (id-X25519), nested CurvePrivateKey.
            const der = new Uint8Array(48);
            der.set([48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, 110, 4, 34, 4, 32]);
            der.set(key, 16);
            let secret: CryptoKey;
            try { secret = await api.importKey("pkcs8", der, "X25519", false, ["deriveBits"]); }
            finally { der.fill(0); }
            const peer = await api.importKey("raw", data, "X25519", false, []);
            result = await api.deriveBits({ name: "X25519", public: peer }, secret, 256);
            if (!new Uint8Array(result).some(Boolean)) return failure(13);
          } else if (op === 2 || op === 3) {
            const seal = op === 2;
            if (k !== 16 || a < 12 || (!seal && n < 16) || limit < n + (seal ? 16 : -16)) return failure(22);
            const params = { name: "AES-GCM", iv: aux.subarray(0, 12), additionalData: aux.subarray(12), tagLength: 128 };
            const aes = await api.importKey("raw", key, "AES-GCM", false, [seal ? "encrypt" : "decrypt"]);
            result = seal ? await api.encrypt(params, aes, data) : await api.decrypt(params, aes, data);
          } else if (op === 4) {
            if (k === 0 || a !== 0 || limit < 32) return failure(22);
            const mac = await api.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
            result = await api.sign("HMAC", mac, data);
          } else if (op === 5) {
            if (k !== 0 || a !== 0 || limit < 32) return failure(22);
            result = await api.digest("SHA-256", data);
          } else if (op >= 10 && op <= 21) {
            if (k === 0 || a === 0 || limit < 1) return failure(22);
            const family = Math.floor((op - 10) / 3);
            const index = (op - 10) % 3;
            const hash = hashes[index];
            const saltLength = sizes[index];
            if (hash === undefined || saltLength === undefined) return failure(22);
            const name = family === 0 ? "RSASSA-PKCS1-v1_5" : family === 1 ? "RSA-PSS" : "ECDSA";
            if (family >= 2 && a !== (family === 2 ? 64 : 96)) return failure(22);
            const pub = await api.importKey("spki", key, family < 2 ? { name, hash }
              : { name, namedCurve: family === 2 ? "P-256" : "P-384" }, false, ["verify"]);
            const params = family === 1 ? { name, saltLength } : { name, hash };
            if (!await api.verify(params, pub, aux, data)) return failure(13);
            return { status: 0, bytes: Uint8Array.of(1) };
          } else return failure(95);
          return { status: 0, bytes: new Uint8Array(result) };
        } catch (error: unknown) {
          return failure(error instanceof DOMException && error.name === "NotSupportedError" ? 95 : 13);
        } finally { buf.fill(0); }
      }

      export const ReferenceCryptoProvider: SlotRoot.Hardware.Motherboard.Slot.ExpansionProvider = {
        ProviderId: "ZerOS-Reference-Crypto", ProviderVendor: "ZerOS-Team",
        ActiveProtocol: Config.ExchangeProtocol, DeviceProtocol: Config.Protocol,
        Load(): void { return; },
        Boot(): void { return; },
        Exchange(): Uint8Array { return new Uint8Array(8); },
        Offer: execute,
      };
    }
  }
}
