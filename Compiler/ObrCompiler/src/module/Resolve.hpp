#pragma once

#include "../Ast.hpp"
#include "Version.hpp"

#include <functional>
#include <string>
#include <vector>

namespace obr {

/** 输入 `.obr` 所在目录、每个 `-I`、编译器旁 `lib/` 以及上一级 `lib/`。 */
std::vector<std::string> moduleSearchDirectories(const std::vector<std::string>& inputs,
                                                 const std::vector<std::string>& includes,
                                                 const char* argv0);

/**
 * 解析一个模块名（旧接口：单候选/无版本约束语义）。
 * 平铺 `名字.mr` 和点映射 `a/b.mr` 两份同时存在，
 * 或不同目录各有一份，都是「模块名对应了两个头文件」。
 * 模块名里的路径分隔符、空段和 `..` 直接拒绝。
 */
std::string resolveModuleHeader(const std::string& module, const std::vector<std::string>& directories);

/* 方向 B：清单里的模块元数据与依赖约束。 */
struct ModuleDependency {
  std::string module;
  VersionConstraint constraint;
  bool hasAbi = false;
  int requiredAbi = 0;
};

/**
 * 只读清单读完后的结果。编译器不创建、不改写清单。
 * `impls` 是拼上清单所在目录、且已经确认存在的 `.obr` 路径。
 * `zdll` 是清单里写下的那一串相对路径；没有这一行时为空。
 * 这一串不拼目录、不打开、不要求文件存在，也不链进程序。
 * `version`/`abi` 缺省视为 0.0.0 / 0（旧清单兼容）。
 */
struct ModuleManifest {
  std::vector<std::string> impls;
  std::string zdll;
  ModuleVersion version;
  bool versionSet = false;
  int abi = 0;
  bool abiSet = false;
  std::vector<ModuleDependency> depends;
};

/**
 * 读头文件旁边的同名 `.manifest`。没有文件就返回空，不创建、不改写。
 * 认识 `module`、`impl`、至多一行 `zdll`、`version`、`abi`、`depends`/`requires`。
 * `impl` 是相对清单的 `.obr`，文件必须存在。
 * `zdll` 只检查空路径、`..`、绝对路径和写两次，通过后原样放进 `ModuleManifest::zdll`。
 * `registry`、`url` 仍然拒绝。
 */
ModuleManifest readModuleManifest(const std::string& module, const std::string& headerPath);

/** 方向 B：模块/动态库元数据侧车（`<文件>.obrmeta`）。 */
struct ModuleSidecarMeta {
  std::string module;
  ModuleVersion version;
  int abi = 0;
};

bool readModuleSidecar(const std::string& path, ModuleSidecarMeta& out, std::string& error);
void writeModuleMetadataSidecar(const std::string& binaryPath, const std::string& module,
                                const ModuleVersion& version, int abi);

/** 最近一次成功的完整编译留下的相对路径。模块没有 `zdll` 行时返回空。
 * 只在 `expandManifestSources` 成功返回后有值；`-c` 不读清单，也不会留下路径。 */
std::string moduleZdllPath(const std::string& module);

/** 模块装载顺序（旧接口保留）。 */
void collectModuleOrder(const std::vector<SourceFile>& sources,
                        const std::function<std::vector<std::string>(const std::string&)>& importsOf,
                        std::vector<std::string>& order);

/**
 * 按 collectModuleOrder 的顺序从磁盘装载头文件，并解开版本化 import 约束。
 * 多个搜索目录可提供同一模块的不同版本候选：按最高满足约束的版本确定性选择；
 * 同版本不同文件视为歧义。`-c` 路径不因单一无约束候选读取清单。
 */
std::vector<HeaderFile> loadHeaderFiles(const std::vector<std::string>& directories,
                                        std::vector<SourceFile>& sources);

/**
 * 完整编译（不带 `-c`）时，按已装载头文件的只读清单把实现 `.obr` 并进同一编译单元。
 * 同时解析清单 `depends`/`requires` 的模块依赖与版本约束、拒绝依赖成环、
 * 校验模块 ABI 与已存在的 `.obrmeta` 侧车。有 `zdll` 行时把相对路径留在
 * `moduleZdllPath`，并在标准输出写一行 `zdll 模块名 相对路径`。
 */
void expandManifestSources(std::vector<SourceFile>& sources, std::vector<HeaderFile>& headers,
                           const std::vector<std::string>& includes, const char* argv0,
                           const std::function<SourceFile(const std::string& path)>& parseFile);

/** 同目录同主干的实现文件用头文件的模块名，其余 `.obr` 用去掉扩展名的文件名。 */
void assignModuleNames(std::vector<SourceFile>& sources, const std::vector<HeaderFile>& headers);

}  // namespace obr
