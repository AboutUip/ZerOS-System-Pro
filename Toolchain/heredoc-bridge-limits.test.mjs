import { runShellChecks } from "./sh-zbin-pty.test.mjs";

await runShellChecks(["heredoc", "heredoc-write-failure", "heredoc-oom"]);
console.log("heredoc-bridge-limits: real Shell ZBIN body growth, multiple inputs, write failure and OOM");
