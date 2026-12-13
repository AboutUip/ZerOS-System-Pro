/**
 * @file FitClient.ts
 * @desc 把窗口客户区的宽高收成一块合法分辨率。
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只做整数像素上的夹取。不读 DOM，不改画布，也不知道 auto 还是固定档。
 * 下界、上界和像素总数用 DisplayConfig 里已经发布的 MinEdge、MaxEdge、MaxPixelCount。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 夹取
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../Config/DisplayConfig";
import { ZerOS as ResolutionRoot } from "./Resolution";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Display {
      const MinEdge = ConfigRoot.Hardware.Display.Config.MinEdge;
      const MaxEdge = ConfigRoot.Hardware.Display.Config.MaxEdge;
      const MaxPixelCount = ConfigRoot.Hardware.Display.Config.MaxPixelCount;
      const isResolution = ResolutionRoot.Hardware.Display.isResolution;

      /**
       * 客户区量出来的宽高。
       * 不是有限正数时返回 null：调用方不要把还没排好的 0 收成 1 像素。
       * 超出边上界先截断。乘积仍超过像素总数时按比例缩小，再逐像素削到合法。
       */
      export function fitClient(width: number, height: number): { readonly width: number; readonly height: number } | null {
        if (!Number.isFinite(width) || !Number.isFinite(height)) {
          return null;
        }
        /* 客户区本来就是整数像素。截断只防将来读到小数。0 和负数表示这块区域还不能用。 */
        let fittedWidth = Math.trunc(width);
        let fittedHeight = Math.trunc(height);
        if (fittedWidth < 1 || fittedHeight < 1) {
          return null;
        }
        if (fittedWidth > MaxEdge) {
          fittedWidth = MaxEdge;
        }
        if (fittedHeight > MaxEdge) {
          fittedHeight = MaxEdge;
        }
        if (fittedWidth < MinEdge) {
          fittedWidth = MinEdge;
        }
        if (fittedHeight < MinEdge) {
          fittedHeight = MinEdge;
        }
        const product = fittedWidth * fittedHeight;
        if (product > MaxPixelCount) {
          /* 先按面积比缩小，再把取整多出来的像素从较长的一边削掉。 */
          const scale = Math.sqrt(MaxPixelCount / product);
          fittedWidth = Math.floor(fittedWidth * scale);
          fittedHeight = Math.floor(fittedHeight * scale);
          if (fittedWidth > MaxEdge) {
            fittedWidth = MaxEdge;
          }
          if (fittedHeight > MaxEdge) {
            fittedHeight = MaxEdge;
          }
          if (fittedWidth < MinEdge) {
            fittedWidth = MinEdge;
          }
          if (fittedHeight < MinEdge) {
            fittedHeight = MinEdge;
          }
          let guard = 0;
          while (fittedWidth * fittedHeight > MaxPixelCount && guard < MaxEdge) {
            if (fittedWidth >= fittedHeight && fittedWidth > MinEdge) {
              fittedWidth -= 1;
            } else if (fittedHeight > MinEdge) {
              fittedHeight -= 1;
            } else {
              break;
            }
            guard += 1;
          }
        }
        if (!isResolution(fittedWidth, fittedHeight)) {
          return null;
        }
        return { width: fittedWidth, height: fittedHeight };
      }
    }
  }
}
