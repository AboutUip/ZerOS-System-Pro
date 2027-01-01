import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkAppend, shellCommand } from './fixtures/terminal-command.mjs';

const { values } = parseArgs({ options: { browser:{type:'boolean'}, help:{type:'boolean'} } });
if (values.help) {
  console.log('node Toolchain/terminal-append.test.mjs [--browser]');
  console.log('Default: offline checks. --browser: only the append scenario; set ZEROS_GUEST_ROOT and ZEROS_FIRMWARE_DIR to an isolated build.');
} else if (values.browser) {
  test('guest shell appends exactly once while the terminal scrolls', async () => {
    const { isolatedGuestRoot, requireGuestImages } = await import('./i1-guest-root.mjs');
    const repo = fileURLToPath(new URL('../', import.meta.url));
    const source = isolatedGuestRoot(repo);
    assert.ok(path.isAbsolute(process.env.ZEROS_FIRMWARE_DIR ?? ''), 'set ZEROS_FIRMWARE_DIR to an absolute directory with the three matching boot images');
    const firmware = isolatedGuestRoot(repo, process.env.ZEROS_FIRMWARE_DIR);
    const { FirmwareStages, validateBootRomImages } = await import('../ZerOS-PRO/Hardware/Nas/Server/provision-images.mjs');
    requireGuestImages(source, ['/kernel/start','/bin/term','/os/sh','/bin/cat','/bin/grep','/bin/echo']);
    const { stage, configureConsoles, withBrowser } = await import('./terminal-browser.mjs');
    const { seedVolumeMeta } = await import('../ZerOS-PRO/Hardware/Nas/Server/provision.mjs');
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-append-'));
    const previous = process.env.ZEROS_FIRMWARE_PREBUILT;
    try {
      const rom = path.join(workspace, 'firmware');
      fs.mkdirSync(rom);
      for (const name of FirmwareStages) {
        const file = path.join(firmware,name);
        assert.ok(fs.lstatSync(file).isFile(), `invalid boot image: ${name}`);
        fs.copyFileSync(file,path.join(rom,name),fs.constants.COPYFILE_EXCL);
      }
      validateBootRomImages(rom);
      process.env.ZEROS_FIRMWARE_PREBUILT = '1';
      const root = stage({workspace, etc:['os-release','terminal.conf','environment','rc','profile','shrc']});
      configureConsoles(false, workspace);
      fs.writeFileSync(path.join(root,'etc/passwd'), 'root:0:0:/home/root:/os/sh\n');
      fs.writeFileSync(path.join(root,'etc/group'), 'root:x:0:root\n');
      fs.writeFileSync(path.join(root,'etc/shadow'), 'root:!\n');
      fs.writeFileSync(path.join(root,'tmp/rows'), 'fill\n'.repeat(256) + 'scroll-end\n');
      seedVolumeMeta(root);
      await withBrowser(async session => {
        const {initial} = session;
        const ready = shellCommand(session, initial.text);
        // Priming scrolls the command itself off screen. Its last output line
        // and the new prompt are the observable completion signal.
        await session.text('cat /tmp/rows\n');
        const full = await session.wait(g => g.text.endsWith(`\nscroll-end\n${initial.text}`));
        assert.equal(full.lines[0], 'fill');
        assert.deepEqual(full.lines.slice(-2), ['scroll-end',initial.text]);
        await checkAppend(ready, () => fs.readFileSync(path.join(root,'temp/test/log'),'utf8'));
      }, {workspace, isolatedPorts:true});
    } finally {
      if (previous === undefined) delete process.env.ZEROS_FIRMWARE_PREBUILT;
      else process.env.ZEROS_FIRMWARE_PREBUILT = previous;
      fs.rmSync(workspace,{recursive:true,force:true,maxRetries:5});
    }
  });
} else {
  const prompt = 'root@zeros:/#';
  const cmd = 'echo second >> /temp/test/log';
  const editing = `${prompt} ${cmd}`;
  const promptOnly = `${editing}\n${prompt}`;
  const finished = `${editing}\noutput\n${prompt}`;
  function replay(frames) {
    const sent = [], limits = [];
    const ready = shellCommand({
      grid: async () => ({text:prompt}),
      text: async s => sent.push(s),
      key: async k => sent.push(k),
      wait: async (match,ms) => {
        limits.push(ms);
        while (frames.length) {
          const grid = {text:frames.shift()};
          if (match(grid)) return grid;
        }
        throw Error('no confirmed prompt');
      },
    },prompt);
    return {ready,sent,limits};
  }
  test('scrolling grid: ignore one old prompt, do not submit a second Enter', async () => {
    const {ready,sent,limits} = replay([prompt,editing,promptOnly,editing,finished,finished]);
    assert.equal((await ready(cmd)).text,finished);
    assert.deepEqual(sent,[cmd,'Enter']);
    assert.ok(limits.length===2 && limits[1]>0 && limits[1]<=limits[0] && limits[0]<=20000);
  });
  test('no Enter before complete edit, no completion on one transient frame', async () => {
    const noEdit = replay([prompt,editing.slice(0,-1)]);
    await assert.rejects(noEdit.ready(cmd), /no confirmed prompt/);
    assert.deepEqual(noEdit.sent,[cmd]);
    const stale = replay([editing,promptOnly,editing]);
    await assert.rejects(stale.ready(cmd), /no confirmed prompt/);
    assert.deepEqual(stale.sent,[cmd,'Enter']);
  });
  const simulate = (content, status=0) => {
    const files = ['first\n',content];
    const reply = async input => ({text:`append-exit=0\n${prompt} ${input}\n` +
      (input.includes('append-exit') ? `append-exit=${status}` : 'second') + `\n${prompt}`});
    return checkAppend(reply, () => files.shift());
  };
  test('accept the complete append and reject missing or duplicated bytes', async () => {
    await simulate('first\nsecond\n');
    await assert.rejects(simulate('first\n'),assert.AssertionError);
    await assert.rejects(simulate('first\nsecond\nsecond\n'),assert.AssertionError);
  });
  test('a previous successful exit cannot mask a failing append', async () => {
    await assert.rejects(simulate('first\nsecond\n',1),assert.AssertionError);
  });
}
