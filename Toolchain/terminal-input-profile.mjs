// Standalone Chrome diagnostic; does not run or change terminal-stress.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { resolveObrc } from './Build/Plan.mjs';
import os from 'node:os';
import { displayedDifference, inspectGrid } from './terminal-browser-observe.mjs';
import { inputBudget, inputSampleCount } from './terminal-input-budget.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const WINDOW_MS = 1000;
const blank = 32, glyph = 97;

export function statistics(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const rank = q => sorted[Math.ceil(q * sorted.length) - 1];
  return { count: sorted.length, mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
    p50: rank(.5), p95: rank(.95), p99: rank(.99), max: sorted.at(-1) };
}

export function observationCosts(observations) {
  const stages = ['directory', 'slot', 'header', 'row'];
  return {
    attempts: observations.length,
    misses: observations.filter(item => item.value === null).length,
    hostCdpMs: statistics(observations.map(item => item.end - item.start)),
    pageMs: statistics(observations.map(item => item.pageMs)),
    moduleLookupMs: statistics(observations.map(item => item.modulesMs)),
    readKernelTotalMs: statistics(observations.map(item => item.reads.reduce((sum, read) => sum + read.ms, 0))),
    byRead: Object.fromEntries(stages.map(stage => [stage,
      statistics(observations.flatMap(item => item.reads.filter(read => read.stage === stage).map(read => read.ms))),
    ])),
  };
}

async function canvasCell(evaluate, {row, col, cols, rows}) {
  const canvas = await evaluate(`(() => {
    const c = document.querySelector('canvas');
    const {x,y,width,height} = c.getBoundingClientRect();
    return { x,y,width,height, w:c.width,h:c.height, viewport:[innerWidth,innerHeight], dpr:devicePixelRatio };
  })()`);
  // Product termface/termtheme geometry, verified against the published grid.
  const font = canvas.w < 800 ? 16 : canvas.w < 1024 ? 18 : canvas.w < 1600 ? 20 : 24;
  const width = font / 2, height = font + 6;
  assert.deepEqual([cols, rows], [Math.floor((canvas.w - 12) / width), Math.floor((canvas.h - 8) / height)],
    'product grid size does not match terminal-renderer geometry');
  assert.deepEqual([canvas.width, canvas.height, canvas.dpr], [canvas.w, canvas.h, 1], 'requires 1:1 compositor pixels');
  const x = canvas.x + 6 + col * width, y = canvas.y + 4 + row * height;
  assert.ok([x,y].every(Number.isInteger) && x >= 0 && y >= 0 && x + width <= canvas.viewport[0] && y + height <= canvas.viewport[1],
    'terminal cell is outside the visible compositor viewport');
  return { x, y, width, height, scale: 1 };
}

async function profileSession({send, evaluate, key, initial, wait, keyboardStats}, report, options) {
  await key('l', 'KeyL', 2);
  const prompt = initial.text.split('\n').at(-1);
  const grid = await wait(value => value.text === prompt);
  const row = grid.lines.findIndex(line => line === prompt);
  const col = Array.from(prompt).length + 1;
  assert.ok(row >= 0 && col < grid.cols, 'no input cell after the prompt');
  report.cell = { row, col, cols: grid.cols, rows: grid.rows, slot: 0 };
  report.chrome = await send('Browser.getVersion');
  report.keyboardBefore = await keyboardStats();
  const clip = options.gridOnly ? null : await canvasCell(evaluate, report.cell);
  report.compositorClip = clip;

  // Run host operations serially except for the product's own dispatch.
  // ReadKernel has one outstanding request slot; overlapping requests fail.
  const observe = async (reimport = false) => {
    const start = performance.now();
    const measured = await evaluate(`(${inspectGrid})(0,[${row},${col}],{profile:true,reimport:${reimport}})`);
    const end = performance.now();
    return { value: null, modulesMs: null, pageMs: null, reads: [], ...measured, start, end };
  };
  async function waitCell(wanted, attempts, deadline) {
    do {
      const measured = await observe();
      attempts.push(measured);
      if (measured.value === wanted && measured.end <= deadline) return measured.end;
      await delay(1);
    } while (performance.now() < deadline);
    return null;
  }
  async function press(wanted, code, text) {
    const start = performance.now();
    const physical = { key:wanted, code };
    await send('Input.dispatchKeyEvent', text ? {type:'keyDown', ...physical, text} : {type:'rawKeyDown', ...physical});
    const downAck = performance.now();
    await send('Input.dispatchKeyEvent', {type:'keyUp', ...physical});
    return { start, downAck, upAck: performance.now() };
  }
  const screenshot = () => send('Page.captureScreenshot', {format:'png', fromSurface:true, captureBeyondViewport:false, clip});
  const compare = (reference, current) => evaluate(`(${displayedDifference})(${JSON.stringify(reference)},${JSON.stringify(current)},true)`);
  async function waitPixels(reference, attempts, deadline) {
    do {
      const start = performance.now();
      const { data } = await screenshot();
      const end = performance.now();
      const changed = await compare(reference, data);
      attempts.push({ start, end, comparisonMs: performance.now() - end, changed });
      if (changed === 0 && end <= deadline) return end;
      await delay(1);
    } while (performance.now() < deadline);
    return null;
  }

  // Warm both module-lookup paths once, then alternate matched idle controls.
  assert.equal((await observe(true)).value, blank);
  assert.equal((await observe()).value, blank);
  for (let i = 0; i < options.controls; ++i) {
    const modes = i % 2 ? ['reimport', 'reuse'] : ['reuse', 'reimport'];
    for (const mode of modes) {
      const sample = await observe(mode === 'reimport');
      report.idle[mode].push(sample);
      assert.equal(sample.value, blank, 'idle control did not see the real blank cell');
    }
  }

  let references = null;
  if (clip) {
    // The default terminal caret occupies the bottom two pixels. Wait for
    // the composited calibration only, not for a fixed frame count per key.
    await delay(150);
    const before = (await screenshot()).data;
    await press('a', 'KeyA', 'a');
    assert.notEqual(await waitCell(glyph, [], performance.now() + WINDOW_MS), null, 'calibration glyph missing from guest');
    await delay(150);
    const after = (await screenshot()).data;
    assert.ok(await compare(before, after) > 0, 'calibrated glyph did not differ from blank beyond the caret strip');
    references = { before, after };
    report.references = { blankPngBase64: before, glyphPngBase64: after };
    await press('Backspace', 'Backspace');
    assert.notEqual(await waitCell(blank, [], performance.now() + WINDOW_MS), null, 'calibration reset missing from guest');
  }

  for (let index = 0; index < options.events; ++index) {
    const sample = { index, status:'incomplete', gridReads:[], resetReads:[], frames:[], preFrames:[] };
    report.samples.push(sample);
    if (references && await waitPixels(references.before, sample.preFrames, performance.now() + WINDOW_MS) === null) {
      throw new Error(`sample ${index}: blank compositor baseline not restored`);
    }
    sample.key = await press('a', 'KeyA', 'a');
    sample.gridAt = await waitCell(glyph, sample.gridReads, sample.key.start + WINDOW_MS);
    if (sample.gridAt === null) throw new Error(`sample ${index}: guest glyph not observed`);
    if (references) {
      sample.compositorAt = await waitPixels(references.after, sample.frames, sample.key.start + WINDOW_MS);
    }
    sample.reset = await press('Backspace', 'Backspace');
    sample.resetAt = await waitCell(blank, sample.resetReads, sample.reset.start + WINDOW_MS);
    if (sample.resetAt === null) throw new Error(`sample ${index}: guest blank not observed after Backspace`);
    sample.status = references && sample.compositorAt === null ? 'compositor-timeout' : 'ok';
  }
  report.keyboardAfter = await keyboardStats();
  report.faultCount = await evaluate('globalThis.__zerosG3R.faultCount()');
  assert.equal(report.faultCount, 0, 'guest fault during profiling');
  assert.equal(report.keyboardAfter.generation, report.keyboardBefore.generation, 'keyboard generation changed');
  for (const field of ['overflow', 'hostOverflow', 'invalid']) {
    assert.equal(report.keyboardAfter[field], report.keyboardBefore[field], `keyboard ${field} increased`);
  }
}

function summarize(report) {
  const rows = report.samples;
  const ms = (later, earlier) => Number.isFinite(later) && Number.isFinite(earlier) ? later - earlier : null;
  return {
    keyDownCdpMs: statistics(rows.map(r => ms(r.key?.downAck, r.key?.start))),
    keyUpCdpMs: statistics(rows.map(r => ms(r.key?.upAck, r.key?.downAck))),
    keyDownSubmitToGuestCellMs: statistics(rows.map(r => ms(r.gridAt, r.key?.start))),
    keyUpAckToGuestCellMs: statistics(rows.map(r => ms(r.gridAt, r.key?.upAck))),
    keyDownSubmitToCompositorMs: statistics(rows.map(r => ms(r.compositorAt, r.key?.start))),
    guestObservationToCompositorMs: statistics(rows.map(r => ms(r.compositorAt, r.gridAt))),
    compositorCaptureCdpMs: statistics(rows.flatMap(r => r.frames.map(f => f.end - f.start))),
    compositorCompareMs: statistics(rows.flatMap(r => r.frames.map(f => f.comparisonMs))),
    idleReimport: observationCosts(report.idle.reimport), idleReuse: observationCosts(report.idle.reuse),
    inputObservation: observationCosts(rows.flatMap(r => r.gridReads)),
    resetObservation: observationCosts(rows.flatMap(r => r.resetReads)),
    missing: report.requested - rows.filter(r => r.status === 'ok').length,
  };
}

async function main() {
  const { values } = parseArgs({ options: {
    help:{type:'boolean'}, preflight:{type:'boolean'}, 'guest-root':{type:'string'}, out:{type:'string'}, chrome:{type:'string'},
    events:{type:'string',default:String(inputSampleCount)}, controls:{type:'string',default:'100'}, 'grid-only':{type:'boolean'},
  } });
  if (values.help) {
    console.log('node Toolchain/terminal-input-profile.mjs --guest-root=<isolated-full-root> --out=<new-report.json> [--chrome=<chrome.exe>] [--events=1000] [--controls=100] [--grid-only]\nUse --preflight with --guest-root to validate images without running Chrome.');
    return;
  }
  assert.ok(values['guest-root'] && (values.out || values.preflight), 'pass explicit --guest-root and --out (see --help)');
  const guest = fs.realpathSync(values['guest-root']);
  const release = await import('./i1-guest-root.mjs');
  release.isolatedGuestRoot(repo, guest);
  const images = await release.requireBuiltGuest(repo, guest, ['/kernel/start','/os/sh','/bin/term']);
  const compiler = resolveObrc(repo);
  assert.ok(fs.statSync(compiler).isFile(), `compiler is missing: ${compiler}`);
  if (values.preflight) {
    console.log(JSON.stringify({ guestRoot:guest, images:images.checked, formats:images.formats, compiler }));
    return;
  }
  const events = Number(values.events), controls = Number(values.controls);
  assert.ok([events,controls].every(n => Number.isSafeInteger(n) && n > 0), 'events and controls must be positive integers');
  const reportPath = path.resolve(values.out);
  release.isolatedGuestRoot(repo, reportPath);
  const reportRelative = path.relative(guest, reportPath);
  assert.ok(path.isAbsolute(reportRelative) || reportRelative === '..' || reportRelative.startsWith(`..${path.sep}`),
    'the report must be outside the input guest root');
  const reportFile = fs.openSync(reportPath, 'wx');
  const report = { schema:'zeros.performance.terminal-input-profile/1', requested:events, mode:values['grid-only'] ? 'grid-only' : 'grid-and-compositor',
    basis:'host-monotonic-observation-upper-bounds', compositorBasis:'first matching capture after guest observation; not scanout',
    timeoutMs:WINDOW_MS, guestRoot:guest, guestImages:images.checked, compiler,
    startedAt:new Date().toISOString(), idle:{reuse:[],reimport:[]}, samples:[] };
  let workspace;
  try {
    process.env.ZEROS_GUEST_ROOT = guest;
    process.env.OBRC = compiler;
    if (values.chrome) process.env.ZEROS_CHROME = path.resolve(values.chrome);
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-input-profile-'));
    const { stage, withBrowser } = await import('./terminal-browser.mjs');
    stage({workspace});
    await withBrowser(session => profileSession(session, report, {events, controls, gridOnly:values['grid-only']}), {workspace});
  } catch (error) {
    report.error = error.message;
  } finally {
    report.summary = summarize(report);
    report.ok = !report.error && report.summary.missing === 0;
    // Short and grid-only runs are useful diagnostics, never presentation acceptance.
    report.phaseOne = null;
    if (!values['grid-only'] && events >= inputSampleCount) {
      const grid = inputBudget(report.summary.keyDownSubmitToGuestCellMs, events);
      const compositor = inputBudget(report.summary.keyDownSubmitToCompositorMs, events);
      report.ok = report.ok && grid.passed && compositor.passed;
      report.phaseOne = { grid, compositor, passed:report.ok };
    }
    try { fs.writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`); } finally { fs.closeSync(reportFile); }
    if (workspace) fs.rmSync(workspace, {recursive:true, force:true, maxRetries:5, retryDelay:150});
  }
  console.log(JSON.stringify({ report:reportPath, ok:report.ok, error:report.error, phaseOne:report.phaseOne, summary:report.summary }, null, 2));
  if (!report.ok) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
