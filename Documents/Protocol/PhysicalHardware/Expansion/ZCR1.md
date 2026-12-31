# ZerOS Cryptographic Operations Protocol（ZCR1）

> 文档路径：`Documents/Protocol/PhysicalHardware/Expansion/ZCR1.md`
> 规范状态：**规范性（Normative）**
> 协议全名：ZerOS Cryptographic Operations Protocol
> 协议短名：`ZCR`
> 协议标识：`ZCR1`

见[操作登记](./CryptoOperationRegistry.md)与[索引](./CryptoOperationIndex.md)。

|配置|类型|最小|最大|单位|
|---|---|---|---|---|
|`maxBytes`|u64|65536|65536|B|
|`headerBytes`|u64|16|16|B|

参考板使用 ZXP2 口 0，设备标识 `ZCR1`，交换层 `ZXD2`。设备可缺省；已有绑定优先。在安全上下文中使用 WebCrypto SubtleCrypto。设备不读取客机地址，不连接网络，不解析 TLS 或证书链，不持久化密钥。`Exchange` 保留，返回 8 个零；操作只经 `Offer` 提交。

## 提交和完成

请求和应答各最多 65536 字节。16 字节头为四个小端 u32：操作、密钥长度、辅助数据长度、输入长度。头后紧跟这三段，无填充或尾部字节。长度单位为字节。成功状态 0，返回下表的完整结果；失败返回空字节串。状态 22 表示参数或容量错误，95 表示缺少算法或设备，13 表示密钥导入、运算、验签或认证失败。调用方只能在不支持时选择软件实现；错误和短应答不能发布为明文或验签成功。

| 操作 | 密钥 | 辅助数据 | 输入 | 成功结果 |
| --- | --- | --- | --- | --- |
| 1 | X25519 原始私钥 32 | 空 | 原始公钥 32 | 32 字节共享秘密，拒绝全零 |
| 2 | AES-128 原始密钥 | 12 字节 IV 后接 AAD | 明文 | 密文后接 16 字节 GCM 标签 |
| 3 | 同上 | 同上 | 密文后接 16 字节标签 | 认证通过的明文 |
| 4 | 非空原始密钥 | 空 | 消息 | 32 字节 HMAC-SHA-256 |
| 5 | 空 | 空 | 消息 | 32 字节 SHA-256 |
| 10–12 | RSA SPKI DER | PKCS#1 v1.5 签名 | 消息 | 单字节 `01` |
| 13–15 | RSA SPKI DER | PSS 签名，盐长为摘要长度 | 消息 | `01` |
| 16–18 | ECDSA P-256 SPKI DER | 64 字节 r ‖ s | 消息 | `01` |
| 19–21 | ECDSA P-384 SPKI DER | 96 字节 r ‖ s | 消息 | `01` |

各验签组三个操作顺序为 SHA-256、SHA-384、SHA-512。ECDSA 分量为等长大端整数。公钥、曲线、签名格式和参数检查仍由客机执行。TLS 通过 getrandom(112) 获取 ClientHello 随机数和临时私钥。

## 客机 ABI 和验证

`obr::proc::cryptoOffer` 使用 SVC 176。home 位偏移 +128、+192、+256 为帧位地址、请求字节数和最大应答字节数。监督核先验证进程窗口及两个方向覆盖的整个范围、字节对齐、长度、设备状态和完整标识，再原地 `offer`。成功返回应答长度；越界返回 -14，其他错误为负状态。`cryptoRun` 使用独立临时帧，核对长度及验签成功字节，释放前清零。操作没有跨请求句柄。

`node Toolchain/crypto-device.test.mjs` 测试标准向量、损坏的标签和签名、错误长度。使用独立 `ZEROS_DEV_ROOT` 运行 `node Toolchain/crypto-guest.test.mjs` 测试真实客机授权和 GCM，`node Toolchain/tls-verify.test.mjs` 覆盖无设备软件路径。
