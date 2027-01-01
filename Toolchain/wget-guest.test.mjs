// The default is the real guest / NAS / Rust NIC chain, with a disposable root.
import assert from 'node:assert/strict';

const flags = process.argv.slice(2);
const supported = ['--synthetic', '--large', '--throughput', '--prepared', '--installed', '--debug-link'];
if (flags.includes('--help') || flags.includes('--dry-run')) {
  console.log('node Toolchain/wget-guest.test.mjs [--large] [--throughput] [--prepared | --installed | --synthetic] [--debug-link]');
  console.log('--debug-link enables stderr for the first browser HTTP probe only; diagnostics retain only anonymous reasons and counts.');
  console.log('Browser: compiler override via OBRC; ephemeral NAS, Rust and browser ports; fresh scratch root by default.');
  console.log('--prepared and --installed require an isolated CURL_BROWSER_WORKDIR. --synthetic does not start a browser.');
} else {
  assert.ok(flags.every(flag => supported.includes(flag)), 'unknown wget guest option');
  assert.ok(!flags.includes('--synthetic') || !flags.includes('--debug-link'), '--debug-link requires the browser fixture');
  assert.ok(flags.filter(flag => ['--prepared', '--installed', '--synthetic'].includes(flag)).length <= 1, 'choose one execution mode');
  if (flags.includes('--synthetic')) await import('./fixtures/wget-synthetic.mjs');
  else await (await import('./fixtures/wget-browser.mjs')).runWgetBrowser(flags);
}
