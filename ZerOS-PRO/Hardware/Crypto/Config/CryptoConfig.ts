/** @module ZerOS.Hardware.Crypto.CryptoConfig  ZCR1 扩展口标定。 */
export namespace ZerOS {
  export namespace Hardware {
    export namespace Crypto {
      export const CryptoConfig = {
        OfficialPort: 0, Protocol: "ZCR1", ExchangeProtocol: "ZXD2",
        MaxBytes: 65536, HeaderBytes: 16,
      } as const;
    }
  }
}
