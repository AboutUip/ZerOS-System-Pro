# `file`、`nm` 与 `strip`

三条命令通过静态模块 `lib.zbininfo` 共用 [ZBIN 容器](../../../Documents/Protocol/Software/ExecutableImage.md) 的识别规则。`file` 以实际读取的字节数为准，`nm` 和 `strip` 从打开的普通文件句柄取长度。识别检查 64 B 头及有序目录，包括版本、类型、文件长度、目录范围、入口与栈、保留字、节大小、权限及对齐。它不执行映像，也不代替装载器的指令、重定位或依赖验证。

## 使用

```sh
file /bin/echo /lib/obr.sys.print.zdll
file -b -i /bin/echo
nm -g /bin/echo
nm -P -u /bin/echo
nm -A -t x /lib/obr.sys.print.zdll
strip -v -o /tmp/copy /tmp/program
```

`file` 支持无扩展名、`-` 和无操作数标准输入、`-b`、`-i`、`-F`、`-f`；短选项分开书写。`-d` 保持原来的仅元数据分类。五类标签和 MIME 以 [formats.json](../../../Documents/Protocol/Software/formats.json) 为准。带 ZBIN 签名但头或目录非法的内容为 `data`。登记表中的 `fixtureHex` 只有分类头，单独保存不满足文件实长。非映像继续整流扫描，UTF-8 状态跨块保留。

`nm` 的值是节内字节偏移。`T/R/D` 表示导出的代码、只读数据和可写数据，小写表示本地定义，`U` 表示导入。`-g` 仅导出，`-u` 仅导入，`-e` 仅外部，`-f` 全部。`-P` 显示实际大小，默认十六进制；`-t d|o|x`、`-o`、`-x` 覆盖数制。`-n`/`-v` 按值排序，`-r` 反序，`-p` 保持表顺序，`-A` 加文件名前缀。支持 ZBIN 归档和普通短名 System V ar；普通非映像成员报告 `no symbols`。读取和排序需要与文件和符号数相应的客机内存。

`strip` 不改映像内的符号表。只处理目标路径追加 `.debug` 的普通旁文件，删除时由 `removeChecked` 同时核对类型、对象和修改时间。旁文件不存在会提示 `nothing to strip` 并成功。拒绝目录、源文件别名和被替换的旁文件。`-o` 复制验证过的源快照，再处理目标旁文件；复制失败不删除旁文件。输出写入不是原子替换，底层写失败时输出可能不完整。`.zap` 汇编源码不作为旁文件删除。

## 离线验证

仓库根运行 `node Toolchain/zbin-file-tools.test.mjs`。可用 `OBRC`、`OBRAR`、`ZEROS_TEST_TMP` 指定同批工具与临时目录。脚本使用真实编译器、归档器、ZCP3 及内存文件系统回放，不访问已安装的客机卷。
