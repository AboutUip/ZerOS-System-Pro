# ZBIN 静态归档

kind=5。MEMBERS 为顺序拼接的 (name:text,object:bytes)，至少一项，无填充，名字是非空无 NUL、无斜线 UTF-8 唯一字节串。object 必须为完整 ZBIN kind=4，禁止递归。链接器按成员顺序选入能解决当前未解析符号的对象，循环至无新增；每项至多一次。重复强定义或最终未解析的非动态符号拒绝，不把归档直接装入 CPU。
