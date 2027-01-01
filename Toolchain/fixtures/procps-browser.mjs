import assert from 'node:assert/strict';
import path from 'node:path';
import { assertIsolated, withBrowser } from '../terminal-browser.mjs';

/* Browser integration is opt-in and uses only an explicitly prepared, marked
 * workspace. The runner does not stage, build, or rewrite accounts or init. */
export async function guestProcps(test) {
  const supplied = process.env.PROCPS_BROWSER_WORKSPACE;
  assert.ok(supplied, 'Set PROCPS_BROWSER_WORKSPACE to the prepared isolated terminal workspace');
  const workspace = path.resolve(supplied);
  assertIsolated(workspace);
  const prompt = 'guest@zeros:~$';
  await withBrowser(async ({ text, grid, wait, initial }) => {
    if (!initial.text.endsWith(prompt)) {
      const password = process.env.PROCPS_BROWSER_GUEST_PASSWORD;
      assert.ok(password, 'Set PROCPS_BROWSER_GUEST_PASSWORD to the isolated fixture guest password');
      await text('guest\n');
      await wait(/Password:$/u, 30_000);
      await text(password + '\n');
      await wait(g => g.text.endsWith(prompt), 60_000);
    }
    let turn = 0;
    async function run(command, status = 0) {
      const marker = `${prompt} ${command}`;
      const before = (await grid()).text;
      await text(command + '\n');
      const completed = await wait(g => g.text !== before && g.text.includes(marker) && g.text.endsWith(prompt), 20_000);
      const start = completed.text.lastIndexOf(marker) + marker.length;
      const output = completed.text.slice(start, -prompt.length).trim();
      const token = `PROCPS_${++turn}`;
      await text(`echo "${token}:$?"\n`);
      const result = await wait(g => g.text.includes(`\n${token}:`) && g.text.endsWith(prompt), 10_000);
      const match = new RegExp(`\\n${token}:(\\d+)\\n`, 'u').exec(result.text);
      assert.equal(Number(match?.[1]), status, `${command}: ${output}`);
      return output;
    }
    await test(run);
  }, { workspace, boot: /(?:zeros login:|guest@zeros:~\$)$/u, isolatedPorts: true, sensitive: true });
}
