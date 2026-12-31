/** @module ZerOS.Hardware.Crypto.ActiveProvider */
import { ZerOS as ReferenceRoot } from "../Provider/ReferenceCryptoProvider";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Crypto {
      export const ActiveCryptoProvider = ReferenceRoot.Hardware.Crypto.ReferenceCryptoProvider;
    }
  }
}
