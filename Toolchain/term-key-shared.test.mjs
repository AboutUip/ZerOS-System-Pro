import { runKeyboardFixture } from "./fixtures/keymap-runtime.mjs";

await runKeyboardFixture("term-key-shared.obr", ["obr/term/key", "obr/keymap"]);
console.log("term-key-shared: dynamic ZCP3 handshake, legacy/Kitty, UTF-8, paste, timeouts and every split point OK");
