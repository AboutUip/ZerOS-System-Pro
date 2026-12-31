// C-locale headers from Debian procps-ng 4.0.4; process identities and counters
// are verified against the guest, including the terminal owner and spawned PID.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { stage, compile, assertIsolated, configureConsoles, testFlags, withBrowser, root } from './terminal-browser.mjs';

const flags = testFlags(['--default-gpu']);
if (!flags.includes('--prepared')) {
  stage();
  if (!flags.includes('--installed')) compile(['kernel', 'os/sh', 'lib/obr.text.line', 'bin/ps', 'bin/top', 'bin/sleep']);
}
assertIsolated();
configureConsoles(false);
await withBrowser(async ({ text, wait, grid, initial, evaluate, send, shot }) => {
  const prompt = 'root@zeros:/#';
  const run = async (cmd, status = 0) => {
    const marker = `${prompt} ${cmd}\n`;
    const old = (await grid()).text;
    await text(`${cmd}\n`);
    const result = await wait(g => g.text !== old && g.text.includes(marker) && g.text.endsWith(prompt), 40000);
    const output = result.text.slice(result.text.lastIndexOf(marker) + marker.length, -prompt.length).trimEnd();
    const code = await evaluate('globalThis.__zerosG3R.status().Status');
    assert.equal(code, status, `${cmd}: ${output}`);
    return output;
  };
  const shell = initial.owner;
  const pid = Number(/^\[\d+\] (\d+)/u.exec(await run('sleep 300 &'))?.[1]);
  assert.ok(pid > 1);
  const headers = new Map([
    ['ps', '  PID TTY          TIME CMD'],
    ['ps -ef', 'UID        PID  PPID  C STIME TTY          TIME CMD'],
    ['ps aux', 'USER       PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND'],
    ['ps -ej', '  PID  PGID   SID TTY          TIME CMD'],
    ['ps -eL', '  PID   LWP TTY          TIME CMD'],
    ['ps -eT', '  PID  SPID TTY          TIME CMD'],
    ['ps -e -o pid,ppid,comm', '  PID  PPID COMMAND'],
  ]);
  for (const [cmd, header] of headers) {
    const result = await run(cmd);
    assert.equal(result.split('\n')[0], header, cmd);
    if (cmd === 'ps') assert.doesNotMatch(result, /init|\.zo/u);
    if (cmd === 'ps aux' || cmd === 'ps -ef') assert.match(result, /sleep 300$/mu);
  }
  assert.equal((await run(`ps -p${pid} -o pid=,ppid=,pgid=,sid=,tty=,stat=,comm=,args=`)).trim().replace(/ +/gu, ' '), `${pid} ${shell} ${pid} ${shell} tty1 S sleep sleep 300`);
  assert.equal((await run('ps -C sleep --format=comm=,exe=')).trim().replace(/ +/gu, ' '), 'sleep /bin/sleep');
  assert.equal((await run(`ps -q${pid},1 -o pid=`)).trim().split(/\s+/u).join(','), `${pid},1`);
  assert.equal((await run('ps --pid=1,2 --sort=-pid -o pid=')).trim().split(/\s+/u).join(','), '2,1');
  assert.equal((await run('ps -p 1 -o pid=ID -o comm=NAME')).split('\n')[0].trim(), 'ID NAME');
  assert.match(await run('ps -t tty1 --no-headers -o comm'), /^sleep$/mu);
  assert.doesNotMatch(await run('ps -t tty1 -o comm='), /init|\.zo/u);
  assert.match(await run('ps -u root -o user=,group=,comm='), /root +root +sleep/u);
  assert.match(await run(`ps -p${pid} -o %p%a`), /sleep 300$/mu);
  assert.match(await run(`ps -p${pid} -D %F -o lstart=`), /\d{4}-\d\d-\d\d$/mu);
  const mem = (await run(`ps -p${pid} -o vsz=,rss=,etimes=,pcpu=`)).trim().split(/\s+/u).map(Number);
  assert.ok(mem.length === 4 && mem[0] >= mem[1] && mem[1] > 0 && mem[2] >= 0 && mem[3] >= 0 && mem[3] <= 100, String(mem));
  assert.match(await run(`ps --ppid ${shell} -o pid,stat,comm`), /^ *\d+ S +sleep$/mu);
  assert.match(await run('ps --no-headers -eo pid,comm --sort=-%mem,pid'), /\bsleep$/mu);
  assert.doesNotMatch(await run('ps -N -C sleep -o comm='), /^sleep$/mu);
  assert.match(await run('ps -p1 -o pid=ONE -o comm=TWO'), /^ +ONE TWO$/mu);
  assert.match(await run('ps -ef | grep sleep'), /sleep 300$/mu);
  assert.match(await run('ps axf'), /\\_ sleep 300/u);
  assert.equal(await run('ps -p 999999 -o pid=', 1), '');
  assert.match(await run('ps -o unknown_field', 1), /ps:/u);
  assert.match(await run('ps -p 1,,2', 1), /ps:/u);
  console.log('PASS ps headers, defaults, argv, UID/GID, tty, group/session, tree, quick mode, sorting, exit codes');

  const top = await run('top -bn2 -d.1 -p1,2 -o -PID');
  assert.equal(top.match(/^top - /gmu)?.length, 2, top);
  assert.equal(top.match(/^Tasks: +2 total/gmu)?.length, 2, top);
  assert.equal(top.match(/^ +1 root.* init\n +2 root.* sh$/gmu)?.length, 2, top);
  const one = await run(`top --batch-mode --iterations=1 -c -w120 -p${pid}`);
  assert.match(one, /\bS +[\d.]+ +[\d.]+ +\d+:\d\d\.\d\d sleep 300/u);
  assert.match(one, /MiB Mem : +[\d.]+ total/u);
  assert.match(await run('top -bHn1 -E k -p0'), /^Threads: +1 total/mu);
  assert.match(await run('top --once -u root -o +PID'), /\bsleep$/mu);
  assert.doesNotMatch(await run('top -bn1 -U !root'), /^ *\d+ root /mu);
  const dump = `top-${process.pid}.txt`;
  const output = path.join(root, 'temp/test', dump);
  try {
    await run(`top -bn12 -d0 -w90 -p1 > /temp/test/${dump}`);
    const frames = fs.readFileSync(output, 'utf8');
    assert.equal(frames.match(/^top - /gmu)?.length, 12);
    assert.ok(frames.split('\n').every(line => line.length <= 90));
  } finally { fs.rmSync(output, { force: true }); }
  assert.match(await run('top -bn1 -p1 -u root', 1), /top:/u);
  assert.match(await run('top -bn0', 1), /top:/u);
  assert.match(await run('top -bn1 -o BAD', 1), /top:/u);
  console.log('PASS top repeated frames, PID and user selection, threads, scale, invalid arguments');

  // Service 75 updates the grid before the guest presents the frame. Check the
  // actual browser pixels as well: a blank canvas can still have a complete grid.
  // The reversed header is a bright stripe; a prompt adds a second stripe.
  const visibleTable = async (label, minStripe = 0, previousClock = null) => {
    const until = Date.now() + 5000;
    let pixels;
    do {
      await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(1))))');
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      pixels = await evaluate(`(async () => {
        const bytes = Uint8Array.from(atob('${data}'), c => c.charCodeAt(0));
        const image = await createImageBitmap(new Blob([bytes], {type:'image/png'}));
        const {width, height} = image;
        const ctx = new OffscreenCanvas(width, height).getContext('2d');
        ctx.drawImage(image, 0, 0); image.close();
        const rgba = ctx.getImageData(0, 0, width, height).data;
        let summary = 0, stripe = 0, tasks = 0, clock = 0;
        for (let y = 0; y < height; y++) {
          let lit = 0;
          for (let x = 0; x < width; x++) {
            if (rgba[(y * width + x) * 4 + 1] <= 120) continue;
            lit++;
            if (y < height / ${first.rows} && x < width / 4) clock += (y + 1) * (x + 1);
          }
          if (lit > width * .6) stripe++;
          else if (!stripe) summary += lit;
          else tasks += lit;
        }
        return {summary, stripe, tasks, clock};
      })()`);
      if (pixels.summary > 200 && pixels.stripe > minStripe && pixels.tasks > 200 && pixels.clock !== previousClock) return pixels;
    } while (Date.now() < until);
    assert.fail(`${label}: grid populated but table not presented: ${JSON.stringify(pixels)}`);
  };
  await text('top\n');
  const first = await wait(g => g.alternate > 0 && g.text.includes('TIME+ COMMAND') && / sleep$/mu.test(g.text));
  const visible = await visibleTable('first top frame');
  await shot('top-interactive');
  await wait(g => g.alternate === first.alternate && g.lines[0] !== first.lines[0]);
  await visibleTable('automatic refresh', 0, visible.clock);
  await text('c');
  await wait(g => g.alternate === first.alternate && g.text.includes('sleep 300'));
  await text('H');
  await wait(g => g.alternate === first.alternate && g.text.includes('Threads:'));
  await text('d');
  await wait(g => g.text.includes('Change delay'));
  await visibleTable('delay prompt', visible.stripe * 1.5);
  await text('.1\n');
  await wait(g => g.text.includes('Threads:') && !g.text.includes('Change delay'));
  await text('u');
  await wait(g => g.text.includes('Which user'));
  await text('!root\n');
  await wait(g => /Threads: +0 total/u.test(g.text));
  await text('q');
  await wait(g => !g.alternate && g.foreground === shell && g.text.endsWith(prompt));
  console.log('PASS top visible first frame, refresh, prompt, c/H/d/u/q and terminal restoration');
}, { isolatedPorts: true, software: !flags.includes('--default-gpu') });
