import assert from 'node:assert/strict';

// A scrolling repaint can move a command up before clearing the old prompt.
// Observe editing first, then require the same completed grid twice. Both
// phases share one deadline, and the command is always submitted exactly once.
export function shellCommand({grid, text, key, wait}, prompt) {
  return async (cmd, end = prompt) => {
    const before = (await grid()).text;
    const deadline = performance.now() + 20000;
    await text(cmd);
    await wait(g => g.text !== before && g.text.endsWith(cmd), deadline - performance.now());
    await key('Enter');
    let candidate = null;
    return wait(g => {
      const matches = g.text !== before && g.text.includes(cmd + '\n') && g.text.endsWith(end);
      const confirmed = matches && candidate === g.text;
      candidate = matches ? g.text : null;
      return confirmed;
    }, deadline - performance.now());
  };
}

// Shared by the focused test and the full interactive session.
export async function checkAppend(ready, readLog) {
  await ready('echo first > /temp/test/log');
  assert.equal(readLog(), 'first\n');
  await ready('echo second >> /temp/test/log');
  const status = await ready('echo "append-exit=$?"');
  assert.equal(status.text.split('\n').at(-2), 'append-exit=0');
  assert.equal(readLog(), 'first\nsecond\n');
  const piped = await ready('cat /temp/test/log | grep second');
  assert.equal(piped.text.split('\n').at(-2), 'second');
}
