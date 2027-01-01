import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { summarizeSamples } from "./i1-bench-lib.mjs";
import { canvasCrop, captureCompositedCrop, waitForTerminal } from "./i1-terminal-observe.mjs";

const clock = () => performance.timeOrigin + performance.now();
const switchKey = { key: "PageDown", code: "PageDown", modifiers: 3, windowsVirtualKeyCode: 34 };

async function press(cdp, key) {
  const start = clock();
  await cdp.send("Input.dispatchKeyEvent", { ...key, type: "rawKeyDown" });
  await cdp.send("Input.dispatchKeyEvent", { ...key, type: "keyUp" });
  return start;
}

async function labelConsole(cdp, slot, label) {
  await waitForTerminal(cdp, 15000, slot);
  await cdp.send("Input.insertText", { text: `clear; printf '${label}\\n'` });
  await press(cdp, { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  const end = clock() + 10000;
  while (clock() < end) {
    const text = await cdp.evaluate(`globalThis.__i1Terminal.text(${slot})`);
    if (text?.split("\n")[0] === label) return;
    await delay(25);
  }
  throw new Error(`tty${slot + 1} did not display its calibration label`);
}

export async function measureTerminalSwitches(cdp, outDir) {
  const report = { schema: "zeros.performance.i1-terminal-switch/1", basis: "chromium-compositor-surface-wall-upper-bound",
    physicalDisplayMeasured: false, samples: [], references: [] };
  try {
    const slots = [0, 2];
    const crop = await canvasCrop(cdp, { x: 6, y: 4, w: 320, h: 26 });
    report.crop = crop;
    for (const slot of slots) {
      if (slot !== 0) await press(cdp, switchKey);
      await labelConsole(cdp, slot, `ZerOS tty${slot + 1} switch reference`);
      await delay(150);
      const image = await captureCompositedCrop(cdp, crop);
      const file = `switch-tty${slot + 1}.png.base64`;
      fs.writeFileSync(path.join(outDir, file), `${image.image.toString("base64")}\n`);
      report.references.push({ tty: slot + 1, file, sha256: image.sha256 });
    }
    if (report.references[0].sha256 === report.references[1].sha256) throw new Error("Two compositor references are identical");
    let current = 1;
    for (let round = 1; round <= 5; round++) {
      for (const [phase, count] of [["warmup", 5], ["scored", 30]]) {
        for (let slot = 0; slot < count; slot++) {
          const from = report.references[current];
          const to = report.references[1 - current];
          const sample = { round, phase, slot, fromTty: from.tty, toTty: to.tty, status: "invalid", upperBoundMs: null };
          report.samples.push(sample);
          if ((await captureCompositedCrop(cdp, crop)).sha256 !== from.sha256) {
            throw new Error(`Compositor no longer matches source tty${from.tty}`);
          }
          sample.keySubmitAt = await press(cdp, switchKey);
          const end = sample.keySubmitAt + 5000;
          while (clock() < end) {
            const next = await captureCompositedCrop(cdp, crop);
            if (next.sha256 !== to.sha256) continue;
            Object.assign(sample, { status: "ok", captureAt: next.end, upperBoundMs: next.end - sample.keySubmitAt, sha256: next.sha256 });
            current = 1 - current;
            break;
          }
          if (sample.status !== "ok") {
            sample.status = "timeout";
            throw new Error(`tty${to.tty} compositor capture timed out`);
          }
        }
      }
    }
  } catch (error) {
    report.error = String(error.message ?? error);
  }
  const scored = report.samples.filter(sample => sample.phase === "scored" && sample.status === "ok");
  report.scoredExpected = 150;
  report.missingScored = report.scoredExpected - report.samples.filter(sample => sample.phase === "scored").length;
  report.summary = scored.length ? summarizeSamples(scored.map(sample => sample.upperBoundMs)) : null;
  report.ok = scored.length === report.scoredExpected && !report.error;
  return report;
}
