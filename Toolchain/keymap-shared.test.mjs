import { runKeyboardFixture } from "./fixtures/keymap-runtime.mjs";

await runKeyboardFixture("keymap-shared.obr", ["obr/keymap"]);
console.log("keymap-shared: dynamic ZCP3 trie, parser, exact events, mode stack, timeout and replay OK");
