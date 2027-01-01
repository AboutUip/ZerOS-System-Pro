/** A visible terminal and a separately verified shell status are both required. */
export function commandCompleted(record) {
  return record?.error === undefined && record?.completion === "terminal-grid"
    && record.exitCodeSource === "shell-status" && Number.isInteger(record.exitCode)
    && record.exitCode >= 0 && record.exitCode <= 255;
}

export function commandOutcome(record) {
  if (!record) return "missing";
  if (/^timeout after \d+ms$/u.test(record.error ?? "")) return "timeout";
  if (record.error !== undefined) return "capture-error";
  if (record.exitCode == null) return "missing-exit";
  if (!commandCompleted(record)) return "unverified";
  return record.exitCode === 0 ? "zero" : "nonzero";
}

export function currentCapture(capture) {
  return capture?.schema === "zeros.ztrace.capture/2" && capture.debug === true
    && capture.protocols?.image === "ZBIN" && capture.protocols?.cpu === "ZCP3"
    && capture.protocols?.syscall === "ZKABI2";
}

// A foreground program can leave its last output on the same row as PS1.
// Only consider the visible suffix. An earlier prompt in history is insufficient.
const promptSuffix = /root@zeros:(?:\/|~)[^#\r\n]*#$/u;

// inspectGrid trims row padding. Rejoin only rows that reach the display
// boundary; preserve a wrapped space when the expected input needs one.
function visibleTail(grid, expected = "") {
  const rows = grid.text.split("\n");
  let tail = rows.pop() ?? "";
  while (rows.length && Number.isSafeInteger(grid.cols) && grid.cols > 0) {
    const row = rows.pop();
    const gap = grid.cols - Array.from(row).length;
    if (gap < 0 || gap > 0 && (!expected.endsWith(tail) || !expected.endsWith(" ".repeat(gap) + tail))) break;
    tail = row + " ".repeat(gap) + tail;
  }
  return tail;
}

export function shellPrompt(grid) {
  return promptSuffix.test(visibleTail(grid));
}

export function commandEcho(grid, command) {
  const expected = command.trimEnd();
  const text = visibleTail(grid, expected);
  if (!expected || !text.endsWith(expected)) return false;
  return promptSuffix.test(text.slice(0, -expected.length).trimEnd());
}
