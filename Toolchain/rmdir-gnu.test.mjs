import assert from "node:assert/strict";
import { guestTree } from "./gnu-reference.mjs";
import { suite, compare, fixture, posixEnv } from "./gnu-suite.mjs";
import { wireStatus } from "./gnu-vfs.mjs";

const cases = [];
const addCase = (name, args, options = {}) => cases.push({ name, args, fixture: [], ...options });
const dir = (name) => ({ dir: name });
const file = (name, body = "x") => ({ file: name, body });

/* 选项解析、短组合/长前缀/等号、--、置换、POSIXLY_CORRECT、诊断文案。 */
addCase("noargs", []);
addCase("only-v", ["-v"]);
addCase("only-pv", ["-pv"]);
addCase("help", ["--help"]);
addCase("help-prefix", ["--hel"]);
addCase("h-prefix", ["--h"]);
addCase("version", ["--version"]);
addCase("version-prefix", ["--vers"]);
addCase("unknown-short", ["-z"], { getoptError: true });
addCase("unknown-short-combined", ["-pvz", "d"], { fixture: [dir("d")], getoptError: true });
addCase("unknown-short-first", ["-zpv", "d"], { fixture: [dir("d")], getoptError: true });
addCase("unknown-long", ["--bogus"], { getoptError: true });
addCase("unknown-long-value", ["--bogus=x"], { getoptError: true });
addCase("ambiguous-v", ["--v"], { getoptError: true });
addCase("ambiguous-ver", ["--ver"], { getoptError: true });
addCase("ambiguous-ver-value", ["--ver=x"], { getoptError: true });
addCase("unknown-long-prefix", ["--x"], { getoptError: true });
addCase("eq-only", ["--=x"], { getoptError: true });
addCase("triple-dash", ["---", "d"], { fixture: [dir("d")], getoptError: true });
addCase("short-eq", ["-v=x", "d"], { fixture: [dir("d")], getoptError: true });
addCase("p-alias-ambiguous-short", ["--p", "d"], { fixture: [dir("d")] });
addCase("parents-prefix", ["--par", "a/b"], { fixture: [dir("a/b")] });
addCase("path-alias", ["--path", "a/b"], { fixture: [dir("a/b")] });
addCase("path-prefix", ["--pat", "a/b"], { fixture: [dir("a/b")] });
addCase("path-value-prefix", ["--pat=x", "d"], { fixture: [dir("d")], getoptError: true });
addCase("verbose-prefix-value", ["--verb=x", "d"], { fixture: [dir("d")], getoptError: true });
addCase("parents-value", ["--parents=x", "d"], { fixture: [dir("d")], getoptError: true });
addCase("help-value", ["--help=x"], { getoptError: true });
addCase("missing-operand-after-options", ["-v", "--"], { getoptError: true });
addCase("ddash-only", ["--"], { getoptError: true });
addCase("dash-operand", ["-"], { fixture: [dir("-")] });
addCase("dash-missing", ["-"]);
addCase("ddash-v", ["--", "-v"], { fixture: [dir("-v")] });
addCase("ddash-dash", ["--", "--"], { fixture: [dir("--")] });
addCase("operand-then-ddash", ["d", "--", "-v"], { fixture: [dir("d"), dir("-v")] });
addCase("permute", ["d", "-v"], { fixture: [dir("d")] });
addCase("permute-two", ["d1", "-v", "d2"], { fixture: [dir("d1"), dir("d2")] });
addCase("permute-pv", ["a/b", "-pv"], { fixture: [dir("a/b")] });
addCase("help-after-operand", ["d", "--help"], { fixture: [dir("d")] });
addCase("help-after-missing", ["missing", "--help"]);
addCase("help-before-version", ["--help", "--version"]);
addCase("version-before-help", ["--version", "--help"]);
addCase("bad-before-help", ["--bogus", "--help"], { getoptError: true });
addCase("help-before-bad", ["--help", "--bogus"]);
addCase("posix-permute", ["d", "-v"], { fixture: [dir("d")], posix: "1" });
addCase("posix-permute-p", ["a/b", "-p"], { fixture: [dir("a/b")], posix: "1" });
addCase("posix-option-first", ["-v", "d", "-p"], { fixture: [dir("d")], posix: "1" });
addCase("posix-ddash", ["-v", "--", "d"], { fixture: [dir("d")], posix: "1" });
addCase("posix-empty", ["d", "-v"], { fixture: [dir("d")], posix: "" });
addCase("posix-help-after-operand", ["d", "--help"], { fixture: [dir("d")], posix: "1" });
addCase("posix-ddash-after-operand", ["d", "--", "x"], { fixture: [dir("d"), dir("x")], posix: "1" });

/* 删除语义：空、非空、文件、缺失、尾斜杠、"."、".."、多操作数、已删除后再删。 */
addCase("empty-dir", ["d"], { fixture: [dir("d")] });
addCase("nonempty-dir", ["d"], { fixture: [dir("d"), file("d/x")] });
addCase("file", ["f"], { fixture: [file("f")] });
addCase("missing", ["missing"]);
addCase("empty-operand", [""]);
addCase("trailing-empty", ["d/"], { fixture: [dir("d")] });
addCase("trailing-many", ["d///"], { fixture: [dir("d")] });
addCase("file-slash", ["f/"], { fixture: [file("f")] });
addCase("missing-slash", ["missing/"]);
addCase("dot", ["."], { fixture: [file("keep")] });
addCase("dot-empty", ["."]);
addCase("dotdot", [".."], { fixture: [dir("x")] });
addCase("a-dot", ["a/."], { fixture: [dir("a")] });
addCase("a-dot-slash", ["a/./"], { fixture: [dir("a")] });
addCase("a-dotdot", ["a/.."], { fixture: [dir("a")] });
addCase("dotdot-outside", ["../outside-missing"]);
addCase("missing-dotdot", ["missing/../x"], { fixture: [dir("x")] });
addCase("already-removed", ["d", "d"], { fixture: [dir("d")] });
addCase("multi-missing-file-dir", ["missing", "f", "d"], { fixture: [file("f"), dir("d")] });
addCase("multi-missing-dir-file", ["missing", "d", "f"], { fixture: [file("f"), dir("d")] });
addCase("multi-v", ["-v", "d1", "missing", "d2"], { fixture: [dir("d1"), dir("d2")] });

/* -p：各级、尾斜杠、重复斜杠、. / ..、根、绝对路径、停止点、多操作数。 */
addCase("p-basic", ["-pv", "a/b/c"], { fixture: [dir("a/b/c")] });
addCase("p-nonempty-mid", ["-pv", "a/b/c"], { fixture: [dir("a/b/c"), file("a/b/x")] });
addCase("p-nonempty-hi", ["-pv", "a/b/c"], { fixture: [dir("a/b/c"), file("a/x")] });
addCase("p-nonempty-top", ["-p", "a/b/c"], { fixture: [dir("a/b/c"), file("a/b/x")] });
addCase("p-nonexistent", ["-p", "missing/a"]);
addCase("p-trailing", ["-pv", "a/b/c///"], { fixture: [dir("a/b/c")] });
addCase("p-mid-slashes", ["-pv", "a//b///c"], { fixture: [dir("a/b/c")] });
addCase("p-dot-components", ["-pv", "a/./b/c"], { fixture: [dir("a/b/c")] });
addCase("p-dotdot-components", ["-pv", "a/b/../c"], { fixture: [dir("a/b"), dir("a/c")] });
addCase("p-dot-prefix", ["-pv", "./a/b"], { fixture: [dir("a/b")] });
addCase("p-root-relative", ["-pv", "a/b/../.."], { fixture: [dir("a/b"), file("keep")] });
addCase("p-shared-ancestor", ["-p", "a/b", "a"], { fixture: [dir("a/b")] });
addCase("p-two-args", ["-p", "a/b", "c/d"], { fixture: [dir("a/b"), dir("c/d")] });
addCase("p-stop-not-restart", ["-p", "a/b/c", "a/b/d"], { fixture: [dir("a/b/c"), dir("a/b/d")] });
addCase("p-root", ["-pv", "/"], { fixture: [file("keep")], rootLike: true });
addCase("double-slash-root", ["-pv", "//"], { fixture: [file("keep")], rootLike: true });
addCase("p-abs", ["-pv", "{SB}/a/b/c"], { fixture: [dir("a/b/c"), file("a/keep"), file("keep")] });
addCase("p-abs-stop", ["-pv", "{SB}/a/b/c"], { fixture: [dir("a/b/c"), file("a/b/x"), file("keep")] });
addCase("p-abs-ignore", ["-pv", "--ignore-fail-on-non-empty", "{SB}/a/b/c"], {
  fixture: [dir("a/b/c"), file("a/keep"), file("keep")],
});
addCase("abs-file", ["{SB}/f"], { fixture: [file("f"), file("keep")] });
addCase("abs-trailing", ["-v", "{SB}/a///"], { fixture: [dir("a"), file("keep")] });

/* --ignore-fail-on-non-empty：非空、文件、缺失、空目录、-p 顶层/中间/高层、多操作数。 */
addCase("ignore-nonempty", ["--ignore-fail-on-non-empty", "d"], { fixture: [dir("d"), file("d/x")] });
addCase("ignore-nonempty-v", ["-v", "--ignore-fail-on-non-empty", "d"], { fixture: [dir("d"), file("d/x")] });
addCase("ignore-file", ["--ignore-fail-on-non-empty", "f"], { fixture: [file("f")] });
addCase("ignore-missing", ["--ignore-fail-on-non-empty", "missing"]);
addCase("ignore-empty", ["--ignore-fail-on-non-empty", "d"], { fixture: [dir("d")] });
addCase("ignore-p-top-nonempty", ["-pv", "--ignore-fail-on-non-empty", "a/b/c"], {
  fixture: [dir("a/b/c"), file("a/b/c/x")],
});
addCase("ignore-p-mid", ["-pv", "--ignore-fail-on-non-empty", "a/b/c"], {
  fixture: [dir("a/b/c"), file("a/b/x")],
});
addCase("ignore-p-hi", ["-pv", "--ignore-fail-on-non-empty", "a/b/c"], {
  fixture: [dir("a/b/c"), file("a/x")],
});
addCase("ignore-p-then-next", ["-pv", "--ignore-fail-on-non-empty", "a/b/c", "z"], {
  fixture: [dir("a/b/c"), file("a/b/x"), dir("z")],
});
addCase("ignore-multi", ["--ignore-fail-on-non-empty", "d", "f", "missing"], {
  fixture: [dir("d"), file("d/x"), file("f")],
});

/* -v 与 quoteaf 转义。疑难字符用缺失路径测输出，避免 Windows 文件名限制。 */
addCase("v-ok", ["-v", "d"], { fixture: [dir("d")] });
addCase("v-nonempty", ["-v", "d"], { fixture: [dir("d"), file("d/x")] });
addCase("v-missing", ["-v", "missing"]);
addCase("v-unicode", ["-v", "odd\u00e9name"], { fixture: [dir("odd\u00e9name")] });
for (const [name, value] of [
  ["quote-space", "odd name"],
  ["quote-apostrophe", "odd'name"],
  ["quote-dquote", 'odd"name'],
  ["quote-dollar", "odd$name"],
  ["quote-backslash", "odd\\name"],
  ["quote-tab", "odd\tname"],
  ["quote-newline", "odd\nname"],
  ["quote-control", "odd\u0001name"],
  ["quote-delete", "odd\u007fname"],
  ["quote-unicode", "odd\u00e9name"],
  ["quote-brace", "{x}"],
  ["quote-hash", "#odd"],
  ["quote-tilde", "~odd"],
  ["quote-semicolon", "odd;name"],
  ["quote-apostrophe-combo", "a b'c"],
  ["quote-apostrophe-backslash", "a'b\\c"],
  ["quote-apostrophe-newline", "a'b\nc"],
]) {
  addCase(name, [value]);
}
addCase("quote-missing-apostrophe", ["odd'name2"]);
addCase("quote-missing-newline", ["odd\nname2"]);

/* 深路径与长名字：确认没有额外的小上限。 */
addCase("deep-40-p", ["-pv", "a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a"], {
  fixture: [dir("a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a")],
});
addCase("long-name-120", ["-pv", "n".repeat(120)], { fixture: [dir("n".repeat(120))] });

const faultCases = [];
const hostOnly = (name, args, options) => faultCases.push({ name, args, ...options });

/* 权限与 I/O 错误：在原子删除或忽略非空的目录查询处注入。 */
hostOnly("ignore-eacces-empty-dir", ["--ignore-fail-on-non-empty", "d"], {
  fixture: [dir("d")],
  inject: { removeChecked: { "/d": -13 } },
  status: 1,
  stderr: "rmdir: failed to remove 'd': Permission denied\n",
  tree: "d d",
});
hostOnly("noignore-eacces-empty-dir", ["d"], {
  fixture: [dir("d")],
  inject: { removeChecked: { "/d": -13 } },
  status: 1,
  stderr: "rmdir: failed to remove 'd': Permission denied\n",
  tree: "d d",
});
hostOnly("ignore-eacces-nonempty-dir", ["--ignore-fail-on-non-empty", "d"], {
  fixture: [dir("d"), file("d/x")],
  inject: { removeChecked: { "/d": -13 } },
  status: 0,
  tree: "d d\nf d/x",
});
hostOnly("ignore-ebusy-nonempty-dir", ["--ignore-fail-on-non-empty", "d"], {
  fixture: [dir("d"), file("d/x")],
  inject: { removeChecked: { "/d": -16 } },
  status: 0,
  tree: "d d\nf d/x",
});
hostOnly("ignore-ebusy-empty-dir", ["--ignore-fail-on-non-empty", "d"], {
  fixture: [dir("d")],
  inject: { removeChecked: { "/d": -16 } },
  status: 1,
  stderr: "rmdir: failed to remove 'd': Device or resource busy\n",
  tree: "d d",
});
hostOnly("ignore-enoent-still-reported", ["--ignore-fail-on-non-empty", "d"], {
  fixture: [dir("d")],
  inject: { removeChecked: { "/d": -2 } },
  status: 1,
  stderr: "rmdir: failed to remove 'd': No such file or directory\n",
  tree: "d d",
});
hostOnly("ignore-eexist", ["--ignore-fail-on-non-empty", "d"], {
  fixture: [dir("d")],
  inject: { removeChecked: { "/d": -17 } },
  status: 0,
  tree: "d d",
});
hostOnly("noignore-eexist", ["d"], {
  fixture: [dir("d")],
  inject: { removeChecked: { "/d": -17 } },
  status: 1,
  stderr: "rmdir: failed to remove 'd': File exists\n",
  tree: "d d",
});
hostOnly("ignore-eacces-parent-nonempty", ["-p", "--ignore-fail-on-non-empty", "a/b"], {
  fixture: [dir("a/b"), file("a/x")],
  inject: { removeChecked: { "/a": -13 } },
  status: 0,
  tree: "d a\nf a/x",
});
hostOnly("ignore-eacces-parent-empty", ["-p", "--ignore-fail-on-non-empty", "a/b"], {
  fixture: [dir("a/b")],
  inject: { removeChecked: { "/a": -13 } },
  status: 1,
  stderr: "rmdir: failed to remove directory 'a': Permission denied\n",
  tree: "d a",
});
hostOnly("ignore-list-failure-not-ignored", ["--ignore-fail-on-non-empty", "d"], {
  fixture: [dir("d"), file("d/x")],
  inject: { removeChecked: { "/d": -1 }, list: { "/d": -1 } },
  status: 1,
  stderr: "rmdir: failed to remove 'd': Permission denied\n",
  tree: "d d\nf d/x",
});
hostOnly("stat-failure-is-not-consulted", ["--ignore-fail-on-non-empty", "d"], {
  fixture: [dir("d")],
  inject: { stat: { "/d": -1 } },
  status: 0,
});
hostOnly("ignore-io-failure-not-ignored", ["--ignore-fail-on-non-empty", "d"], {
  fixture: [dir("d")], inject: { removeChecked: { "/d": -5 } }, status: 1,
  stderr: "rmdir: failed to remove 'd': Input/output error\n", tree: "d d",
});
hostOnly("unsupported-never-falls-back", ["d"], {
  fixture: [dir("d")], inject: { removeChecked: { "/d": -38 } }, status: 1,
  stderr: "rmdir: failed to remove 'd': Function not implemented\n", tree: "d d",
});
hostOnly("replacement-file-is-not-removed", ["target"], {
  fixture: [dir("target")], replaceBeforeRemoveChecked: { "/target": { saved: "/saved", data: "replacement" } },
  status: 1, stderr: "rmdir: failed to remove 'target': Not a directory\n", tree: "d saved\nf target",
  replacement: "replacement",
});
hostOnly("directory-link-with-slash-is-not-followed", ["link/"], {
  fixture: [dir("d"), { link: "link", target: "d" }], status: 1,
  stderr: "rmdir: failed to remove 'link/': Not a directory\n", tree: "d d\nl link", linkTarget: "d",
});
const maxPath = ("/" + "x".repeat(255)).repeat(32);
hostOnly("maximum-path", [maxPath], {
  fixture: [dir(maxPath)], status: 0, removedPath: maxPath,
});
hostOnly("ignore-parent-enotempty-stops", ["-p", "--ignore-fail-on-non-empty", "a/b/c"], {
  fixture: [dir("a/b/c"), file("a/b/x")],
  status: 0,
  tree: "d a\nd a/b\nf a/b/x",
});

/* 7.2 删除前安全拦截：这些路径绝不能落到会删节点/文件的 rmdir 调用。 */
hostOnly("file-never-removed", ["f"], {
  fixture: [file("f")],
  status: 1,
  stderr: "rmdir: failed to remove 'f': Not a directory\n",
  tree: "f f",
  checked: "/f",
});
hostOnly("file-slash-never-removed", ["f/"], {
  fixture: [file("f")],
  status: 1,
  stderr: "rmdir: failed to remove 'f/': Not a directory\n",
  tree: "f f",
  checked: "/f",
});
hostOnly("dot-never-removed", ["."], {
  fixture: [file("keep")],
  status: 1,
  stderr: "rmdir: failed to remove '.': Invalid argument\n",
  tree: "f keep",
  noRemove: ["/"],
});
hostOnly("dotdot-never-removed", [".."], {
  fixture: [dir("x")],
  status: 1,
  stderr: "rmdir: failed to remove '..': Directory not empty\n",
  tree: "d x",
  noRemove: ["/"],
});
hostOnly("dotdot-chain-never-removed", ["-p", "a/.."], {
  fixture: [dir("a"), file("keep")],
  status: 1,
  stderr: "rmdir: failed to remove 'a/..': Directory not empty\n",
  tree: "d a\nf keep",
  noRemove: ["/", "/a"],
});
hostOnly("root-never-removed", ["/"], {
  fixture: [file("keep")],
  status: 1,
  stderr: "rmdir: failed to remove '/': Permission denied\n",
  tree: "f keep",
  noRemove: ["/"],
});
hostOnly("empty-never-removed", [""], {
  fixture: [file("keep")],
  status: 1,
  stderr: "rmdir: failed to remove '': No such file or directory\n",
  tree: "f keep",
  noRemove: ["/"],
});

function wireErrors(inject = {}) {
  const status = { "-1": wireStatus.denied, "-2": wireStatus.missing, "-5": wireStatus.io, "-13": wireStatus.access,
    "-16": wireStatus.busy, "-17": wireStatus.exists, "-38": wireStatus.unsupported };
  return Object.fromEntries(Object.entries(inject).map(([op, paths]) =>
    [op, Object.fromEntries(Object.entries(paths).map(([name, errno]) => {
      assert.ok(status[errno], `unmapped fixture error ${errno}`);
      return [name, status[errno]];
    }))]));
}

function checkedRemoval(actual) {
  for (const call of actual.calls) {
    assert.ok(![15, 33, 90].includes(call.op), `unexpected metadata lookup or generic remove: ${call.op}`);
    if (call.op === 110) assert.equal(call.flags, 2);
  }
}

suite("rmdir", [
  ...cases.map(item => ({ ...item, ...fixture(item.fixture), env: posixEnv(item.posix), compareTree: true,
    args: item.args.map(arg => arg.replaceAll("{SB}", "")),
    reference: { args: item.args, normalizeRoot: true },
    // Frozen Git Bash 8.32 root diagnostic; do not run a deletion command on the host root.
    expected: item.rootLike ? { status: 1, stdout: `rmdir: removing directory, '${item.args[1]}'\n`,
      stderr: `rmdir: failed to remove '${item.args[1]}': Permission denied\n`, tree: ["f keep eA=="] } : undefined,
     exactHelp: "8.32", help: !item.getoptError && /^(help|h-prefix)/.test(item.name) ? "help" : item.name.startsWith("version") ? "version" : undefined,
     diagnostic: item.getoptError && process.platform !== "win32" ? "getopt" : undefined,
    check(actual, expected, version) {
      checkedRemoval(actual);
      compare(actual, expected, { ...this, help: version === this.exactHelp ? undefined : this.help });
    },
  })),
  ...faultCases.map(item => ({ ...item, ...fixture(item.fixture), env: posixEnv(item.posix),
    pathErrors: wireErrors(item.inject), expected: item,
    check(actual, expected) {
      checkedRemoval(actual);
      for (const name of item.noRemove ?? []) {
        assert.ok(!actual.calls.some(call => call.op === 110 && call.normalized === name), `unexpected remove of ${name}`);
      }
      compare(actual, expected);
      if (item.checked) assert.ok(actual.calls.some(call => call.op === 110 && call.normalized === item.checked));
      if (item.replacement) assert.equal(guestTree(actual.tree).find(line => line.startsWith("f target ")), `f target ${Buffer.from(item.replacement).toString("base64")}`);
      if (item.linkTarget) assert.equal(actual.tree.find(([name]) => name === "/link")?.[1].target, item.linkTarget);
      if (item.removedPath) {
        assert.ok(actual.calls.some(call => call.op === 110 && call.path === item.removedPath));
        assert.ok(!actual.tree.some(([name]) => name === item.removedPath));
      } else assert.equal(guestTree(actual.tree, { contents: false }).join("\n"), item.tree ?? "", "final file tree");
    },
  })),
]);
