# ZBIN 文件识别

客机安装的可执行文件一般无扩展名，开发工具输出通常使用 `.zbin`。`.zap` 用于汇编源码。

按 [容器](./ExecutableImage.md) 至少读取 64 B 头，验证 magic、formatVersion、kind、目录范围、栈、保留位和可获知的实际长度；短头、未知或非法返回 data（application/octet-stream）。fixtureHex 仅为分类头，不是装入样本。完整验证另在装入阶段；扩展名不覆盖内容。
- ZerOS ZAP Binary (ZBIN), version 1, executable — application/x-zeros-zbin-executable
- ZerOS ZAP Binary (ZBIN), version 1, shared — application/x-zeros-zbin-shared
- ZerOS ZAP Binary (ZBIN), version 1, driver — application/x-zeros-zbin-driver
- ZerOS ZAP Binary (ZBIN), version 1, object — application/x-zeros-zbin-object
- ZerOS ZAP Binary (ZBIN), version 1, archive — application/x-zeros-zbin-archive
