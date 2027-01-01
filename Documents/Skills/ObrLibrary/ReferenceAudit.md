# 标准库文档引用扫描

从仓库根运行下面的 Node.js 代码（保存至临时 `.mjs` 或通过 `node --input-type=module` 从标准输入送入）。使用本地 Git 对象和当前工作树，无需下载。默认比较本轮删除前的提交；复查另一次迁移时可用 `OBR_DOC_BASE` 指向对应的删除前提交。

扫描分别报出已移除头文件、文档中的失效引用，以及头文件旁的清单和默认共享库目标。不存在的头、旧 `.zdll` 名、已删除 `.obr` / `.mr` / `.manifest` 路径、已删除实现中的限定函数名、指向缺失实现的 `impl` 均使检查失败。审计范围为本技能、链接规则和编译器的使用指南；本报告本身排除。保留模块的成员及参数变更仍需核对 `.mr`，运行时表现须另验。

```javascript
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const lib = 'Compiler/ObrCompiler/lib';
const base = process.env.OBR_DOC_BASE || 'ccf357145a6f51dff634f688656424ea48817493';
const walk = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => path.join(entry.parentPath, entry.name).replaceAll('\\', '/')).sort();
const oldFiles = execFileSync('git', ['ls-tree', '-r', '--name-only', base, '--', lib],
  { encoding: 'utf8' }).trim().split(/\r?\n/u);
const moduleName = (file) => file.slice(lib.length + 1, -3).replaceAll('/', '.');
const removed = oldFiles.filter((file) => file.startsWith(`${lib}/obr/`)
  && file.endsWith('.mr') && !fs.existsSync(file));
const removedModules = new Set(removed.map(moduleName));
const removedPaths = oldFiles.filter((file) => /\.(mr|obr|manifest)$/u.test(file) && !fs.existsSync(file))
  .map((file) => file.slice(lib.length + 1));
const files = walk(lib);
const headers = new Set(files.filter((file) => file.endsWith('.mr')).map(moduleName));
const functions = (text) => [...text.matchAll(/\bdeRfun\s+(obr(?:::[A-Za-z_]\w*)+)\s*\(/gu)]
  .map((match) => match[1]);
const currentFunctions = new Set(files.filter((file) => file.endsWith('.obr'))
  .flatMap((file) => functions(fs.readFileSync(file, 'utf8'))));
const removedFunctions = new Set(removedPaths.filter((file) => file.endsWith('.obr'))
  .flatMap((file) => functions(execFileSync('git', ['show', `${base}:${lib}/${file}`], { encoding: 'utf8' })))
  .filter((name) => !currentFunctions.has(name)));
const issues = [];
const shared = new Map();
for (const file of walk(`${lib}/obr`).filter((file) => file.endsWith('.manifest'))) {
  const pairs = fs.readFileSync(file, 'utf8').split(/\r?\n/u).map((line) => line.trim().split(/\s+/u, 2));
  const values = (key) => pairs.filter(([name]) => name === key).map(([, value]) => value);
  const [name] = values('module');
  const header = file.replace(/\.manifest$/u, '.mr');
  if (name !== moduleName(header) || !fs.existsSync(header)) issues.push(`${file}: mismatched header ${name}`);
  for (const impl of values('impl')) {
    if (!impl || !fs.existsSync(path.resolve(path.dirname(file), impl))) issues.push(`${file}: missing impl ${impl}`);
  }
  const zdll = values('zdll');
  if (!zdll.length) continue;
  if (zdll.length !== 1 || zdll[0] !== `${name}.zdll` || values('impl').length) {
    issues.push(`${file}: invalid shared declaration`);
  }
  shared.set(name, file);
}

const buildPlan = pathToFileURL(path.resolve('Toolchain/Build/Plan.mjs'));
const { guestTargets } = await import(buildPlan);
// guestTargets only computes paths; no guest root is opened or created.
const targets = guestTargets(root, { root: path.join(root, '__doc_scan_uncreated__') });
const published = new Map(targets.filter((target) => target.kind === 2 && target.id.startsWith('lib/obr.'))
  .map((target) => [target.id.slice(4), target]));
for (const [name, file] of shared) {
  if (!published.has(name)) issues.push(`${file}: missing default shared target`);
}

const docs = ['Documents/Skills/ObrLibrary/SKILL.md', 'Documents/Rules/lib-module-link.mdc',
  ...walk('Compiler/ObrCompiler/docs').filter((file) => file.endsWith('.md'))];
for (const file of docs) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/u);
  for (const [index, line] of lines.entries()) {
    const loc = `${file}:${index + 1}`;
    for (const match of line.matchAll(/\bobr(?:\.[A-Za-z_]\w*)+/gu)) {
      const libraryFile = match[0].endsWith('.zdll');
      const name = libraryFile ? match[0].slice(0, -5) : match[0];
      // These two strings are also used as group names in prose or wildcard examples.
      const groupName = name === 'obr.stat' || name === 'obr.sys';
      if (removedModules.has(name) || (libraryFile ? !published.has(name) : !headers.has(name) && !groupName)) {
        issues.push(`${loc}: ${match[0]}`);
      }
    }
    for (const match of line.matchAll(/\bobr(?:::[A-Za-z_]\w*)+/gu)) {
      if (removedFunctions.has(match[0])) issues.push(`${loc}: ${match[0]}`);
    }
    for (const ref of removedPaths) {
      if (line.includes(ref)) issues.push(`${loc}: ${ref}`);
    }
  }
}

console.log('Removed headers:', removed.length, '(including private headers)');
console.log('Manifest-declared shared targets:', [...shared.keys()].sort().join(', '));
console.log('Separately published:', [...published.keys()].filter((name) => !shared.has(name)).sort().join(', '));
for (const issue of issues) console.error(issue);
console.log('Invalid references or link declarations:', issues.length);
if (issues.length) process.exitCode = 1;
```

本轮以删除前提交和当前工作树对照，发现 37 个已移除头文件：原先登记的 35 个占位，另含私有输出桥和随后移除的进程断点模块。范围内失效引用及不一致的链接声明为 **0**。构建计划中有 11 个标准库清单声明的共享目标；另有单独发布的 `obr.proc.exit`，其源码导入仍走 `impl`。

离线使用仓库默认 `obrc` 核验 CLI 的 `number.obr` / `output.obr`：ZBIN 依赖分别为空和 `obr.sys.print`。改用 `obr.sys.stdout` 且不写 `#DYN` 时依赖仍是 `obr.sys.print`；直接导入 `obr.sys.print` 并省略 `#DYN` 时编译失败、没有输出映像。带 `-I ZerOS-PRO/Hardware/Memory -I ZerOS-PRO/Hardware/Motherboard` 的 `import obr.stat.*;` 空入口编译成功。[技能中列出的六个专项](SKILL.md#离线复验)均离线通过。以上不构成 ZKABI2 104–109 的客机验收。
