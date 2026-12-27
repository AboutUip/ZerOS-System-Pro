/**
 * @module ZerOS.Hardware.Nas.NasMessage
 * @description 参考服务的一次请求和答复
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 这是官方插头和官方 Node 服务之间的二进制 ZNP2 请求/答复结构，不是 JSON 文本帧。
 * 第三方设备可以不使用这份结构，只要扩展口上的 8 个八位组符合协议。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 消息
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Nas {
      /** 插头发给参考服务的一笔操作。未用到的字符串是空串，未用到的数是 0。 */
      export interface NasRequest {
        readonly op: string;
        readonly path: string;
        readonly from: string;
        readonly to: string;
        readonly handle: number;
        readonly mode: number;
        readonly offset: number;
        readonly length: number;
        readonly index: number;
        readonly dataBytes: Uint8Array;
        /** 列目录时一次能放下的应答八位组。0 表示仍按一项名字返回。 */
        readonly limit: number;
        /** ZNP2 list 的目录快照；0 表示新建。 */
        readonly snapshot: number;
        /** ZNP2 list 已返回的项数。 */
        readonly cursor: number;
      }

      /** 参考服务的答复。正文只放在 dataBytes 二进制向量里。 */
      export interface NasReply {
        readonly status: number;
        readonly kind: number;
        readonly size: number;
        readonly handle: number;
        readonly name: string;
        readonly dataBytes: Uint8Array;
        /** 读到或写下的八位组数。查看和打开不用它。 */
        readonly length: number;
        /**
         * 从 Unix 纪元起的毫秒，二进制补码。
         * 查看必须给出整数。列目录的修改时间在 data 的记录里，这个字段不用。
         * 服务没给出整数时是 NaN，插头不得把它编成 1970。
         */
        readonly mtime: number;
        /** 权限位（0..511）。 */
        readonly mode: number;
        /** 属主/组；宿主不支持时是 0。 */
        readonly uid: number;
        readonly gid: number;
        /** ZNP2 list 的快照号。 */
        readonly snapshot?: number;
        /** ZNP2 list 下一批的 cursor。 */
        readonly next?: number;
        /** ZNP2 list 当前快照总项数。 */
        readonly total?: number;
        /** ZNP2 list 是否已经到末尾。 */
        readonly end?: number;
      }
    }
  }
}
