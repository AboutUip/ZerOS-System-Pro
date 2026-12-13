# Documents/Skills

本目录是技能正文。规则正文在 [Documents/Rules](../Rules/)。各 IDE 的本地目录不进版本库，里面只有指回这里的本地链接；具体目标由 `skills:sync` 的 `--ide` 选择。

| 子目录 | Cursor 链接示例 | Skill `name` | 用途 |
|--------|-----------------|--------------|------|
| [ProtocolDocumentAuthoring](./ProtocolDocumentAuthoring/) | `.cursor/skills/protocol-document-authoring/` | `protocol-document-authoring` | 编写 / 修订 / 审查对外协议文档 |
| [CodingStandards](./CodingStandards/) | `.cursor/skills/coding-standards/` | `coding-standards` | ZerOS-PRO 规范编码 |
| [ObrLanguage](./ObrLanguage/) | `.cursor/skills/obr-language/` | `obr-language` | Obr 语法 |
| [ObrLibrary](./ObrLibrary/) | `.cursor/skills/obr-library/` | `obr-library` | Obr 标准库 |

规则目录按 profile 接到 `.cursor/rules/`、`.qoder/rules/` 等；VS Code 使用 `.instructions.md`，默认只同步技能、不直接链接 `.mdc` 规则：

| 文件 | 作用 |
|------|------|
| [preview-server.mdc](../Rules/preview-server.mdc) | 预览只用 5173 |
| [obr-kernel-os.mdc](../Rules/obr-kernel-os.mdc) | 内核与操作系统只用 Obr |
| [source-isolation.mdc](../Rules/source-isolation.mdc) | Boot、内核、操作系统按职责分文件 |
| [boot-fault-english.mdc](../Rules/boot-fault-english.mdc) | 字体面打开前的失败说明用英文 |

各 IDE 的本地目录不是仓库内容，也不是构建或测试的前置条件。需要本地加载技能时，在 `Toolchain` 执行可选工具：

```powershell
npm run skills:sync -- --list
npm run skills:sync -- --ide cursor
npm run skills:sync -- --ide vscode
npm run skills:sync -- --ide qoder
npm run skills:sync -- --ide all
npm run skills:sync -- --ide custom --skills-dir .myide/skills --rules-dir .myide/rules
```

缺省是 `cursor`；`--dry-run` 只打印计划。它不参与 `npm test` / `check` / `build` / `gate`，也不会覆盖实体目录，遇到实体会报错并要求先移走。

## 使用说明

- 每个技能子目录必须包含 `SKILL.md`（YAML：`name`、`description`）。
- 协议文档用 `protocol-document-authoring`。`ZerOS-PRO/**` 编码用 `coding-standards`。改 Obr 表面时用 `obr-language`。查标准库模块时用 `obr-library`。
- 新增技能：在本目录建 PascalCase 子文件夹和 `SKILL.md`，更新本 README，再把对应的 kebab-case 链接加进 `Toolchain/check-consistency.mjs` 的 `cursorLinks`。
- 新增规则：把 `.mdc` 放进 `Documents/Rules/`。`.cursor/rules` 是整个目录的链接，不用再单独接。
