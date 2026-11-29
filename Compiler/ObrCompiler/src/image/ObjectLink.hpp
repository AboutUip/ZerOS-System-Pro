#pragma once

#include <string>
#include <vector>

namespace obr {

struct ObjectData;

/**
 * 对象级链接（实验）：按 .zlo 的 CODE/SYMBOLS 拼最终 ZAP 文本，不重新解析源码。
 * 目前覆盖函数、导入/导出、局部标签和布局基址；静态数据/复杂重定位仍走源码级路径。
 */
int linkObjectProgram(const std::vector<ObjectData>& objects, const std::string& output,
                      int slot, bool shared, bool pie, bool flat, bool writeZap, bool debug,
                      bool dynamicAll, const std::vector<std::string>& dynamicModules);

/** 从 .zlo/.zla 输入读对象并走对象级链接。 */
int linkObjectInputs(const std::vector<std::string>& inputs, const std::string& output,
                     int slot, bool shared, bool pie, bool flat, bool writeZap, bool debug,
                     bool dynamicAll, const std::vector<std::string>& dynamicModules);

}  // namespace obr
