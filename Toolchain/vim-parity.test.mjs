// The reference is a locally installed unmodified Vim. Use binary fixtures,
// clean startup and the same keystrokes in the guest; compare the resulting bytes.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { root, stage, work, compile, withBrowser, assertIsolated, testFlags } from './terminal-browser.mjs';

const standard = 'one two three four five six seven\nnext line\nlast line\n';
const flags = testFlags();
const cases = [
  ['delete-word', 'dw'], ['counted-motion', '2d3w'], ['change-word', 'cwnew<Esc>'], ['inner-word', 'wciwnew<Esc>'],
  ['around-word', 'wdaw'], ['delete-end', 'wD'], ['delete-lines', '2dd'], ['goto-delete', 'jdG'], ['back-delete', 'Gdgg'],
  ['repeat', 'ciwred<Esc>w.'], ['repeat-with-count', 'x3.'], ['undo-redo', 'ddpu<C-r>'], ['empty', 'iabc<Esc>', ''],
  ['insert-count', '3iabc<Esc>'], ['replace', 'RZZ<Esc>'], ['open-line', 'oabc<Esc>Oabove<Esc>'], ['put-line', 'yyGp'],
  ['register', '"ayiwj"ap'], ['macro', 'qaI><Esc>jq@a'], ['case', 'gUiw'], ['lower', 'guu', 'ABC def\n'],
  ['visual', 'vllx'], ['visual-line', 'Vjp'], ['block-insert', '<C-v>jjI#<Esc>'], ['block-delete', '<C-v>jjld'],
  ['brackets', 'f(di(', 'a (one (two) three) b\n'], ['quotes', 'ci"new<Esc>', 'text "hello" end\n'],
  ['find', 'dfw'], ['till', 'dtw'], ['reverse-find', '$dFo'], ['join', 'J'], ['join-tight', 'gJ'],
  ['increment', '<C-a>', 'value=23\n'], ['search', '/line<CR>ciwentry<Esc>'], ['backwards', 'G?two<CR>dw'],
  ['substitute', ':%s/line/row/g<CR>'], ['capture', ':%s/\\(line\\)/[\\1]/g<CR>'], ['sort', ':%sort<CR>'],
  ['global-delete', ':g/line/d<CR>'], ['range', ':2,3d<CR>'], ['range-normal', ':%normal I#<CR>'],
  ['chinese', 'llx', '中国文字\n'], ['unicode-insert', 'A世界<Esc>', '你好\n'], ['delete-empty', 'dd', 'last\n'],
  ['search-delete', 'd/three<CR>'], ['line-yank', 'Yp'], ['dot-after-move', 'A!<Esc>j.'],
  ['substitute-confirm', ':%s/line/row/gc<CR>yn'], ['paste', 'yiw$p'], ['delete-last', 'Gdd'],
  ['dot-count-override','2x3.'], ['blank-line-delete','dd','\n'], ['empty-undo','ddu','last\n'],
  ['recursive-map',':nmap Q X<CR>:nnoremap X dd<CR>Q'], ['nonrecursive-map',':nnoremap Q x<CR>:nmap x dd<CR>Q'],
  ['macro-repeat','qaA!<Esc>jq2@a'], ['line-change','ccreplaced<Esc>'], ['visual-paste','yiwwvep'],
  ['dot-insert','iintro<Esc>j.'], ['mark','maG`add'], ['global-yank','ggVGyGp'], ['indent','gg=G','{\nfirst\n}\n'],
  ['nested-groups',':%s/\\(on\\(e\\) two\\)/\\2-\\1/g<CR>'],
  ['group-alternative',':%s/\\(one\\|last\\) /[\\1] /g<CR>'],
  ['group-repeat',':%s/\\(ab\\|cd\\)\\+/[\\1]/g<CR>','abcdcd ef abab\n'],
  ['group-retry',':%s/\\(ab\\|a\\)b/<\\1>/g<CR>','ab abb xyz\n'],
  ['backreference',':%s/\\(\\w\\+\\) \\1/\\1/g<CR>','line line one one\n'],
  ['very-magic',':%s/\\v(one|two) (two|three)/\\2-\\1/g<CR>'],
  ['noncapture',':%s/\\%(one\\|two\\) \\(\\w\\+\\)/\\1/g<CR>'],
  ['match-edges',':%s/one \\zstwo\\ze three/2/g<CR>'],
  ['replacement-case',':%s/\\(\\w\\+\\)/\\u\\1/g<CR>'],
  ['replacement-upper',':%s/line/\\U&\\E!/g<CR>'],
  ['lazy-repeat',':%s/<.\\{-}>/tag/g<CR>','<a> x <b>\n'],
  ['bounded-repeat',':%s/[a-z]\\{2,4}/X/g<CR>'],
  ['literal',':%s/\\Va.b/yes/g<CR>','a.b axb a.b\n'],
  ['repeat-boundary',':%s/.*$/prefix:&/g<CR>','one\ntwo\n\n'],
  ['word-start',':%s/\\<\\w/\\U&/g<CR>'],
  ['case-override',':%s/LINE/xxx/gi<CR>'],
  ['tab-expand',':setlocal ts=4 et<CR>i\t<Esc>'],
  ['undo-branch','xuxg-u<C-r>'],
  ['match-subexpressions',':%s/\\(one\\) \\(two\\)/\\U\\2\\E \\1/g<CR>'],
  ['file-normal',':set nocompatible encoding=utf-8<CR>:2,3normal! A!<CR>'],
  ['range-copy',':1,2copy $<CR>'],
  ['range-move',':1move $<CR>'],
  ['line-join-count','3J'],
  ['ctrl-w-insert','iword<C-w>hello<Esc>'],
];
const exe = process.env.ZEROS_REFERENCE_VIM || (process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Vim', 'vim92', 'vim.exe') : 'vim');
const version = spawnSync(exe, ['--version'], { encoding: 'utf8', windowsHide: true });
assert.equal(version.status, 0, 'Set ZEROS_REFERENCE_VIM to the reference Vim executable');
const ref = version.stdout.split('\n')[0];
console.log(ref);
assert.match(ref, /9\.2/);
if (!flags.includes('--prepared')) {
  stage();
  if (!flags.includes('--installed')) compile(['kernel','os/sh','bin/sh','lib/obr.text.line','app/vim']);
}
assertIsolated();
const tmp = path.join(work, 'reference');
const dir = path.join(root, 'temp/test/parity');
for (const d of [tmp, dir]) fs.mkdirSync(d, {recursive:true});
const expand = value => value.replace(/<Esc>|<CR>|<C-[a-z]>/gi, token => {
  if (token === '<Esc>') return '\x1b';
  if (token === '<CR>') return '\r';
  return String.fromCharCode(token.toUpperCase().charCodeAt(3) & 31);
});
const jobs = [];
for (const [name, keys, source = standard] of cases) {
  const file = `${name}.txt`;
  const host = path.join(tmp, file);
  const guest = path.join(dir, file);
  fs.writeFileSync(host, source); fs.writeFileSync(guest, source);
  const sequence = expand(keys);
  const input = Buffer.from(`:set encoding=utf-8 fileformat=unix noautoindent nocompatible\rgg0${sequence}\x1b:wq!\r`);
  fs.writeFileSync(path.join(tmp, 'input.keys'), input);
  const run = spawnSync(exe, ['-N', '-u', 'NONE', '-i', 'NONE', '-n', '-X', '-s', 'input.keys', file],
    { cwd: tmp, timeout: 5000, windowsHide: true, encoding: 'utf8' });
  assert.equal(run.status, 0, `${name} reference failed: ${run.error ?? run.stderr}`);
  jobs.push({ name, file, keys: sequence, host, guest });
}
const results = [];
await withBrowser(async ({ text, wait }) => {
  for (const job of jobs) {
    await text(`vim -n -u NONE /temp/test/parity/${job.file}\n`);
    await wait(g => g.lines.at(-2).includes(job.file));
    await text('gg0' + job.keys.replaceAll('\r', '\n') + '\x1b:wq!\n');
    const screen = await wait(g => g.text.endsWith('root@zeros:/#') || /E\d+:/.test(g.lines.at(-1)));
    const expected = fs.readFileSync(job.host);
    const actual = fs.readFileSync(job.guest);
    const ok = expected.equals(actual) && screen.text.endsWith('root@zeros:/#');
    const result = { name: job.name, ok, expected: expected.toString(), actual: actual.toString() };
    results.push(result);
    if (!ok) console.error(result);
    if (!screen.text.endsWith('root@zeros:/#')) { await text('\x1b:qa!\n'); await wait(/#$/); }
  }
});
fs.writeFileSync(path.join(work,'parity.json'), JSON.stringify({ref,results},null,2));
const failed = results.filter(r=>!r.ok).map(r=>r.name);
console.log(`Vim: ${results.length-failed.length}/${results.length} byte-identical`);
assert.deepEqual(failed, []);
