/**
 * @module ZerOS.Hardware.Nas.NasVerb
 * @description ZNP2 动词
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * Exec 字的第 1 个八位组。封闭集合，与协议正文一致。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 动词
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Nas {
      /** 查看槽 0。 */
      export const NasVerbStat = 1;

      /** 打开槽 0。 */
      export const NasVerbOpen = 2;

      /** 关闭句柄。 */
      export const NasVerbClose = 3;

      /** 按窗口读取。 */
      export const NasVerbRead = 4;

      /** 写下阶段缓冲。 */
      export const NasVerbWrite = 5;

      /** 创建槽 0 这一层目录。 */
      export const NasVerbMkdir = 6;

      /** 删除槽 0。 */
      export const NasVerbRemove = 7;

      /** 把槽 0 改名为槽 1。 */
      export const NasVerbRename = 8;

      /** 读取槽 0 目录的一项。 */
      export const NasVerbReaddir = 9;

      /** 把槽 0 路径的访问/修改时间写回 NAS；时间在 stage 的 16 个八位组里。 */
      export const NasVerbUtime = 10;

      /** 把槽 0 路径的权限位、属主、属组写回 NAS；12 个八位组跟在路径后。 */
      export const NasVerbMeta = 11;

      /** 客根已存字节和所在卷还能用的字节。请求只有 8 字节头，应答 16 字节。 */
      export const NasVerbSpace = 12;

      /** ZNP2 list：head 加 cursor，再用路径续传同一快照。 */
      export const NasVerbList = 13;

      /** ZNP2 release：丢弃一个目录快照。 */
      export const NasVerbRelease = 14;

      /** ZNP2 64 位文件大小查看。 */
      export const NasVerbStat64 = 15;

      /** ZNP2 64 位偏移写入：16 B 头（verb 16、mode 0、reserved u32 0、handle u16、offset u64）后接数据。 */
      export const NasVerbWrite64 = 16;

      /** ZNP2 extended statx: full 12-bit mode, stable dev/ino/nlink, security context. */
      export const NasVerbStatx = 17;

      /** ZNP2 get extended attribute. */
      export const NasVerbGetxattr = 18;

      /** ZNP2 set extended attribute. */
      export const NasVerbSetxattr = 19;

      /** ZNP2 list extended attributes. */
      export const NasVerbListxattr = 20;

      /** ZNP2 remove extended attribute. */
      export const NasVerbRemovexattr = 21;

      /** Reference Offer bridge for standard ZNP2 operation input and result vectors. */
      export const NasVerbWire = 22;
    }
  }
}
