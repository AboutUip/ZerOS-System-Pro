#pragma once

#include "../Ast.hpp"

#include <functional>
#include <string>
#include <vector>

namespace obr {

/** 输入 `.obr` 所在目录、每个 `-I`、编译器旁 `lib/` 以及上一级 `lib/`。 */
std::vector<std::string> moduleSearchDirectories(const std::vector<std::string>& inputs,
                                                 const std::vector<std::string>& includes,
                                                 const char* argv0);

/**
 * 解析一个模块名。平铺 `名字.mr` 和点映射 `a/b.mr` 两份同时存在，
 * 或不同目录各有一份，都是「模块名对应了两个头文件」。
 * 模块名里的路径分隔符、空段和 `..` 直接拒绝。
 */
std::string resolveModuleHeader(const std::string& module, const std::vector<std::string>& directories);

/**
 * 读头文件旁边的同名 `.manifest`。没有文件就返回空，不创建、不改写。
 * 只认识 `module` 和 `impl`。实现路径相对清单文件，拒绝 `..` 和绝对路径。
 */
std::vector<std::string> readModuleManifest(const std::string& module, const std::string& headerPath);

/**
 * 模块装载顺序。先按源文件 `import` 的出现顺序收录直接导入（和改这一片之前相同）。
 * 只有头文件再 import、且没有任何源文件直接 import 的模块，才插到导入者前面。
 * 这样旧程序的头文件顺序不变；新的传递依赖仍能让常量先看到被依赖的头。
 */
void collectModuleOrder(const std::vector<SourceFile>& sources,
                        const std::function<std::vector<std::string>(const std::string&)>& importsOf,
                        std::vector<std::string>& order);

/** 按 collectModuleOrder 的顺序从磁盘装载头文件。 */
std::vector<HeaderFile> loadHeaderFiles(const std::vector<std::string>& directories,
                                        const std::vector<SourceFile>& sources);

/**
 * 完整编译（不带 `-c`）时，按已装载头文件的只读清单把实现 `.obr` 并进同一编译单元。
 * `parseFile` 读入的源文件，其 `path` 必须就是给出的实现路径。
 */
void expandManifestSources(std::vector<SourceFile>& sources, std::vector<HeaderFile>& headers,
                           const std::vector<std::string>& includes, const char* argv0,
                           const std::function<SourceFile(const std::string& path)>& parseFile);

/** 同目录同主干的实现文件用头文件的模块名，其余 `.obr` 用去掉扩展名的文件名。 */
void assignModuleNames(std::vector<SourceFile>& sources, const std::vector<HeaderFile>& headers);

}  // namespace obr
