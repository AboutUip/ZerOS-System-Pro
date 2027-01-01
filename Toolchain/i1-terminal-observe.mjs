import { createHash, randomBytes } from "node:crypto";
import { inspectGrid } from "./terminal-browser-observe.mjs";

export function isTraceClosed(status) {
  return status?.Audit === false
    && ["Records", "Pending", "Dropped", "Written", "Overwritten", "Rejected", "PageBytes", "Capacity"]
      .every(field => status[field] === 0);
}

// Shared with the CDP page by source serialization. Keep dependencies explicit.
export function terminalPrompt(lines, nonce = null) {
  const tail = lines.filter(line => line.trim() !== "").at(-1)?.trimEnd() ?? "";
  if (nonce === null) {
    return /^(?:[^\s@]+@[^\s:]+:.*|\u2514\u2500)?[#$]$/u.test(tail) ? { line: tail } : null;
  }
  const match = /^I1_([a-f0-9]{12}):(-?\d+)>$/.exec(tail);
  if (!match || match[1] !== nonce) return null;
  const status = Number(match[2]);
  return Number.isSafeInteger(status) ? { line: tail, status } : null;
}

export function terminalOutput(before, after) {
  const trim = rows => rows.slice(0, rows.findLastIndex(row => row.trim() !== "") + 1);
  const left = trim(before);
  const right = trim(after).slice(0, -1);
  for (let overlap = Math.min(left.length, right.length); overlap > 0; overlap--) {
    if (left.slice(-overlap).every((row, index) => row === right[index])) {
      return { text: right.slice(overlap).join("\n"), truncated: false };
    }
  }
  return { text: right.join("\n"), truncated: true };
}

export function terminalObserverExpression() {
  return `(${installTerminalObserver})(${inspectGrid}, ${terminalPrompt}, ${terminalOutput})`;
}

function installTerminalObserver(readGrid, prompt, output) {
  if (globalThis.__i1Terminal) return;
  let armed = null;
  let prompts = 0;
  let completed = null;
  let size = 0;
  globalThis.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.repeat || !armed?.before || armed.enter !== null) return;
    const sample = armed;
    sample.enter = performance.now();
    void (async () => {
      while (armed === sample && performance.now() < sample.enter + sample.timeoutMs) {
        const grid = await readGrid(0).catch(() => null);
        if (armed !== sample) break;
        if (grid) {
          const terminal = prompt(grid.lines, sample.nonce);
          if (terminal) {
            const result = output(sample.before, grid.lines);
            completed = { ...result, ...terminal, at: performance.now(), enterAt: sample.enter };
            size += new TextEncoder().encode(result.text).length;
            prompts++;
            break;
          }
          // Progress is a visible-grid change, not an estimated number of bytes written.
          if (sample.last !== grid.text) {
            const next = output(sample.previousRows, [...grid.lines, "<observation-boundary>"]);
            if (!next.truncated && next.text.trim() !== "") sample.changes++;
            sample.previousRows = grid.lines;
            sample.last = grid.text;
          }
        }
        await new Promise(resolve => setTimeout(resolve, 12));
      }
    })();
  }, true);
  globalThis.__i1Terminal = {
    async ready(slot = 0) {
      const grid = await readGrid(slot);
      if (!grid || !prompt(grid.lines)) return null;
      const promptRow = grid.lines.findLastIndex(line => line.trim() !== "");
      return { slot, at: performance.timeOrigin + performance.now(), cols: grid.cols, rows: grid.rows,
        promptRow, inputCol: Array.from(grid.lines[promptRow]).length + 1 };
    },
    async text(slot) { return (await readGrid(slot))?.text ?? null; },
    async arm(nonce, commandTail, timeoutMs) {
      const deadline = performance.now() + 5000;
      while (performance.now() < deadline) {
        const grid = await readGrid(0);
        if (grid?.text.includes(`I1_${nonce}`) && grid.lines.join("").endsWith(commandTail)) {
          armed = { nonce, timeoutMs, before: grid.lines, previousRows: grid.lines, last: grid.text, changes: 0, enter: null };
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 12));
      }
      throw new Error("terminal did not echo the complete command before Enter");
    },
    status: () => ({ Prompts: prompts, Status: completed?.status ?? null, ObservedAt: completed?.at ?? null, basis: "terminal-grid-wall" }),
    counts: () => ({ out: String(size + (armed?.changes ?? 0)), err: "0" }),
    progress: () => armed?.changes ?? 0,
    result: () => completed,
  };
}

export async function installTerminalObservation(cdp) {
  const source = `performance.setResourceTimingBufferSize(8192); ${terminalObserverExpression()}`;
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source });
  await cdp.evaluate(source);
}

export async function waitForTerminal(cdp, timeoutMs = 180000, slot = 0) {
  const end = performance.now() + timeoutMs;
  while (performance.now() < end) {
    try {
      const ready = await cdp.evaluate(`globalThis.__i1Terminal?.ready(${slot})`);
      if (ready) return ready;
    } catch { /* navigation or first unpublished grid */ }
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error(`No shell prompt on console ${slot + 1}; check /tmp/boot.log and the isolated /etc/init.conf`);
}

export async function typeTerminalCommand(cdp, command, keyDelay, timeoutMs = 60000) {
  const nonce = randomBytes(6).toString("hex");
  // Prefix only the prompt setting. The command, arguments, and exit status
  // stay those of the original workload. The nonce defeats stale prompt reads.
  await cdp.send("Input.insertText", { text: `PS1='I1_${nonce}:\\?> '; ` });
  await cdp.typeText(command, keyDelay);
  await cdp.evaluate(`globalThis.__i1Terminal.arm(${JSON.stringify(nonce)}, ${JSON.stringify(command.trimEnd().slice(-12))}, ${timeoutMs})`);
}

export async function captureCompositedCrop(cdp, crop) {
  const start = performance.timeOrigin + performance.now();
  const { data } = await cdp.send("Page.captureScreenshot", {
    format: "png", fromSurface: true, captureBeyondViewport: false, clip: { ...crop, scale: 1 },
  });
  const end = performance.timeOrigin + performance.now();
  const image = Buffer.from(data, "base64");
  return { start, end, sha256: createHash("sha256").update(image).digest("hex"), image };
}

export async function canvasCrop(cdp, region) {
  const canvas = await cdp.evaluate(`(() => {
    const c = document.querySelector('canvas');
    const r = c.getBoundingClientRect();
    return { x: r.x, y: r.y, sx: r.width / c.width, sy: r.height / c.height, width: innerWidth, height: innerHeight };
  })()`);
  return projectCanvasCrop(canvas, region);
}

export function projectCanvasCrop(canvas, { x, y, w, h }) {
  const minX = canvas.x + x * canvas.sx, minY = canvas.y + y * canvas.sy;
  const width = w * canvas.sx, height = h * canvas.sy;
  if (![minX, minY, width, height].every(Number.isInteger) || minX < 0 || minY < 0 || width <= 0 || height <= 0
      || minX + width > canvas.width || minY + height > canvas.height) {
    throw new Error("Canvas crop is not aligned to integer pixels inside the browser viewport");
  }
  return { x: minX, y: minY, width, height };
}
