/**
 * 可选的 IDE 技能链接工具。
 *
 * 这不是测试，也不参与 npm test / check / build / gate。
 * 只有使用某个 IDE、希望它从本地目录加载技能时，才在 Toolchain 执行：
 *
 *   npm run skills:sync -- --list
 *   npm run skills:sync -- --ide cursor
 *   npm run skills:sync -- --ide vscode
 *   npm run skills:sync -- --ide qoder
 *   npm run skills:sync -- --ide all
 *   npm run skills:sync -- --ide custom --skills-dir .myide/skills --rules-dir .myide/rules
 *
 * 目标位置不允许实体副本：遇到实体目录会报错并保留原样，不会递归删除。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const skillsRoot = path.join(repoRoot, "Documents", "Skills");
const rulesRoot = path.join(repoRoot, "Documents", "Rules");

/**
 * 各 IDE 的约定目录。路径都可以用 --skills-dir / --rules-dir 覆盖；
 * 目录约定变化时只改这张表，不改同步逻辑。
 *
 * rules 为 null 表示该 IDE 的规则格式不同（例如 VS Code 用
 * .instructions.md，不是 Cursor 的 .mdc），默认不链接规则。
 */
const profiles = {
  cursor: {
    label: "Cursor",
    skills: ".cursor/skills",
    rules: ".cursor/rules",
  },
  vscode: {
    label: "VS Code / GitHub Copilot",
    skills: ".github/skills",
    rules: null,
    note: "规则使用 .instructions.md，不直接链接 .mdc；可用 --rules-dir 指定自定义目录。",
  },
  qoder: {
    label: "Qoder",
    skills: ".qoder/skills",
    rules: ".qoder/rules",
    note: "规则目录按 Qoder 约定；如果版本不同，用 --rules-dir 覆盖。",
  },
  windsurf: {
    label: "Windsurf",
    skills: ".windsurf/skills",
    rules: ".windsurf/rules",
  },
};

function usage() {
  process.stdout.write(`用法: npm run skills:sync -- [选项]

  --list                    列出内置 IDE profile
  --ide <名字>              cursor | vscode | qoder | windsurf | all | custom
                            缺省 cursor；也可用逗号分隔多个
  --skills-dir <目录>       覆盖技能目标目录（相对仓库根）
  --rules-dir <目录>        覆盖规则目标目录（相对仓库根）
  --no-rules                只同步技能，不同步规则
  --dry-run                 只打印将要创建的链接
  --help                    显示本说明
`);
}

function option(name) {
  const index = process.argv.indexOf(name);
  if (index >= 0 && index + 1 < process.argv.length) {
    return process.argv[index + 1];
  }
  const prefix = `${name}=`;
  const found = process.argv.find((item) => item.startsWith(prefix));
  return found === undefined ? null : found.slice(prefix.length);
}

const args = process.argv.slice(2);
if (args.includes("--help")) {
  usage();
  process.exit(0);
}

if (args.includes("--list")) {
  for (const [id, profile] of Object.entries(profiles)) {
    const rules = profile.rules === null ? "(rules: 不同步)" : profile.rules;
    process.stdout.write(`${id.padEnd(9)} ${profile.label.padEnd(24)} ${profile.skills}  ${rules}\n`);
  }
  process.exit(0);
}

const dryRun = args.includes("--dry-run");
const noRules = args.includes("--no-rules");
const requested = (option("--ide") ?? "cursor").split(",").map((item) => item.trim()).filter(Boolean);
const selected = requested.includes("all") ? Object.keys(profiles) : requested;
const skillsOverride = option("--skills-dir");
const rulesOverride = option("--rules-dir");

if (selected.includes("custom")) {
  if (skillsOverride === null) {
    process.stderr.write("--ide custom 需要 --skills-dir <目录>\n");
    process.exit(2);
  }
} else if ((skillsOverride !== null || rulesOverride !== null) && selected.length !== 1) {
  process.stderr.write("--skills-dir / --rules-dir 覆盖只能和单个 --ide 一起使用\n");
  process.exit(2);
}

const unknown = selected.filter((item) => item !== "custom" && profiles[item] === undefined);
if (unknown.length > 0) {
  process.stderr.write(`未知 IDE: ${unknown.join(", ")}\n`);
  process.stderr.write("用 --list 查看内置 profile。\n");
  process.exit(2);
}

function targetExists(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function kebab(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
}

function listSkills() {
  if (!fs.existsSync(skillsRoot)) {
    return [];
  }
  return fs
    .readdirSync(skillsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      source: path.join(skillsRoot, entry.name),
      name: kebab(entry.name),
    }))
    .filter((skill) => fs.existsSync(path.join(skill.source, "SKILL.md")));
}

function planLink(from, to) {
  if (!fs.existsSync(from)) {
    return { error: `缺少权威源 ${path.relative(repoRoot, from)}` };
  }
  if (targetExists(to)) {
    const linked = fs.lstatSync(to);
    if (!linked.isSymbolicLink()) {
      return {
        error: `${path.relative(repoRoot, to)} 是实体目录；skills:sync 不会覆盖它。请先移走或删除。`,
      };
    }
  }
  return { from, to };
}

const problems = [];
const actions = [];

function link(from, to) {
  const item = planLink(from, to);
  if (item.error !== undefined) {
    problems.push(item.error);
    return;
  }
  actions.push({ from: item.from, to: item.to });
  if (dryRun) {
    process.stdout.write(`would link ${path.relative(repoRoot, item.to)} -> ${path.relative(repoRoot, item.from)}\n`);
    return;
  }
  if (targetExists(item.to)) {
    fs.rmSync(item.to, { recursive: true, force: true });
  }
  fs.mkdirSync(path.dirname(item.to), { recursive: true });
  fs.symlinkSync(item.from, item.to, "junction");
  process.stdout.write(`linked ${path.relative(repoRoot, item.to)} -> ${path.relative(repoRoot, item.from)}\n`);
}

const skills = listSkills();
if (skills.length === 0) {
  process.stderr.write("Documents/Skills 下没有找到带 SKILL.md 的技能目录。\n");
  process.exit(1);
}

for (const ide of selected) {
  const profile =
    ide === "custom"
      ? { label: "Custom", skills: skillsOverride, rules: rulesOverride }
      : {
          ...profiles[ide],
          skills: skillsOverride ?? profiles[ide].skills,
          rules: rulesOverride ?? profiles[ide].rules,
        };
  process.stdout.write(`[${ide}] ${profile.label}\n`);
  for (const skill of skills) {
    link(skill.source, path.join(repoRoot, profile.skills, skill.name));
  }
  if (!noRules && profile.rules !== null && fs.existsSync(rulesRoot)) {
    link(rulesRoot, path.join(repoRoot, profile.rules));
  }
}

if (problems.length > 0) {
  for (const message of problems) {
    process.stderr.write(`${message}\n`);
  }
  process.stderr.write("skills:sync 未完成；没有覆盖任何实体目录。\n");
  process.exit(1);
}

if (dryRun) {
  process.stdout.write(`dry-run: ${String(actions.length)} 个链接未写入。\n`);
} else {
  process.stdout.write(`skills:sync ok (${String(actions.length)} 个链接，${String(selected.length)} 个 IDE profile)\n`);
}
