/**
 * @module ZerOS.Hardware.Gpu.AccelOp
 * @description WebGPU 加速命令的操作码
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 这些整数是 `gpu.accel` 的操作数。权威登记在协议的 AccelRegistry。
 * 本文件只放操作码，不执行绘图。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 操作码
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Gpu {
      /** `gpu.accel` 第一个寄存器里的操作。取值与 AccelRegistry 逐字一致。 */
      export const AccelOp = {
        Viewport: 1,
        Scissor: 2,
        ClearColor: 3,
        ClearDepth: 4,
        Clear: 5,
        Color: 6,
        Vertex: 7,
        TexCoord: 8,
        Normal: 9,
        Begin: 10,
        End: 11,
        MatrixMode: 12,
        LoadIdentity: 13,
        PushMatrix: 14,
        PopMatrix: 15,
        Translate: 16,
        Rotate: 17,
        Scale: 18,
        Ortho: 19,
        OrthoDepth: 20,
        Frustum: 21,
        FrustumDepth: 22,
        Enable: 23,
        Disable: 24,
        BlendFunc: 25,
        DepthFunc: 26,
        CullFace: 27,
        FrontFace: 28,
        GenTexture: 29,
        BindTexture: 30,
        TexImage: 31,
        DrawArrays: 32,
        Fill: 33,
        ScreenGlyph: 34,
        Corner: 35,
        Round: 36,
        Ellipse: 37,
        Frame: 38,
        Resize: 39,
        FontFace: 40,
        FontSelect: 41,
        FontDraw: 42,
        CopyBand: 43,
        /** ZGP2 通用计算：dispatch(dst, left, right, n, op)。a=dst 位地址，b=left，c=right，d=n*4+op。 */
        ComputeDispatch: 44,
        /** ZGP2 通用计算：reduce(dst, src, n, op)。a=dst 位地址，b=src，c=n*4+op。 */
        ComputeReduce: 45,
        /** 客机 ZGP2 纹理上传：a=RGBA8 源缓冲位地址，b=宽，c=高，d=目标编号(0 表示新建)。返回纹理编号。 */
        TextureUpload: 46,
        /** 客机 ZGP2 索引三角形：a=顶点位地址(24 B/顶点)，b=索引位地址(u32)，c=indexCount*1048576+vertexCount，d=纹理编号(0 表示纯色)。 */
        DrawTriangles: 47,
        /** 显式像素验收读回：a=x，b=y，返回 0xRRGGBB。只用于验收，不进入常规呈现路径。 */
        SamplePixel: 48,
        /**
         * 客机 ZGP2 实例合成：a=顶点位地址(24 B/顶点)，b=索引位地址(u32) 且实例表紧接索引表之后
         * (每实例 24 B: 平移 x,y f32 + 缩放 sx,sy f32 + RGBA8 染色 + 4 B 保留)，
         * c=indexCount*1048576+vertexCount，d=instanceCount*1048576+textureId。
         */
        DrawInstances: 49,
      } as const;
    }
  }
}
