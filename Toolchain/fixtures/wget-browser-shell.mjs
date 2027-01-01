import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

export function wgetBrowserShell({ initial, text, wait }, folder, guestDir, timeout, diagnostics) {
  const prompt = initial.text.split('\n').at(-1);
  assert.ok(prompt, 'shell prompt is visible');
  let next = 0;

  function read(name) {
    try { return fs.readFileSync(path.join(folder, name), 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    return '';
  }

  async function start(command, { background = false, capture = false, observe = false, track = true } = {}) {
    assert.ok(!/[\r\n]/u.test(command), 'submit one shell command list');
    const token = `wget-check-${++next}`;
    const begin = `${token}-begin`;
    const statusFile = `${token}.status`;
    const outputFile = `${token}.out`;
    const recordPattern = new RegExp(`^${token}:(\\d{1,3})\\r?\\n$`, 'u');
    const completion = () => recordPattern.exec(read(statusFile));
    let baseline;
    if (observe) {
      await text(`echo '${begin}'\n`);
      const grid = await wait(value => value.text.split('\n').includes(begin) && value.text.endsWith(prompt), timeout);
      baseline = grid.text;
    }
    const output = capture ? ` > '${guestDir}/${outputFile}'` : '';
    const separator = background ? ' &' : ';';
    if (track) diagnostics?.begin(next);
    await text(`${command}${output}${separator} echo "${token}:$?" > '${guestDir}/${statusFile}'\n`);

    return {
      async visible(predicate, ms = timeout) {
        assert.ok(observe, 'visible output requires an opening marker');
        return wait(grid => {
          const lines = grid.text.split('\n');
          const start = lines.lastIndexOf(begin);
          if (grid.text !== baseline && predicate(lines.slice(start + 1).join('\n'))) return true;
          const done = completion();
          if (done && track) diagnostics?.exit(Number(done[1]), grid.text);
          assert.ok(!done, 'command exited before expected terminal output');
          return false;
        }, ms);
      },
      async finish(expected = 0, ms = timeout) {
        let status;
        const grid = await wait(value => {
          const match = completion();
          if (!match) return false;
          status = Number(match[1]);
          return value.text.endsWith(prompt);
        }, ms);
        if (track) diagnostics?.exit(status, grid.text);
        if (expected !== null) assert.equal(status, expected, 'unexpected shell exit status');
        const output = capture ? read(outputFile).trimEnd() : undefined;
        return expected === null ? { status, output } : output;
      },
    };
  }

  return {
    start,
    async run(command, expected = 0, options) { return (await start(command, options)).finish(expected); },
  };
}
