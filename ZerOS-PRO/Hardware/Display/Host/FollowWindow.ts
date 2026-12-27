/**
 * @file FollowWindow.ts
 * @desc auto 档跟随浏览器窗口。
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只在 auto 时，用 window 的 resize 把画布客户区的物理像素交给显示器。
 * 不轮询，不刷新页面。固定档不改画布的 CSS 比例，窗口拉伸也不换分辨率。
 * 客户区是画布内容盒，不含浏览器边框和工具栏；乘以 devicePixelRatio 换算成设备像素，
 * 让一个帧缓冲像素落在一个物理屏幕上，避免浏览器把 2048 位图拉伸到 2560 设备像素。
 * 夹取在 FitClient。宽高差不到 1 像素时不再向显卡提交一次。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 跟随
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as FitRoot } from "../Structure/FitClient";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Display {
      const fitClient = FitRoot.Hardware.Display.fitClient;

      /** 页面用来换帧、落盘的回调。票号用来丢掉过期的 auto 答复。 */
      export interface WindowFollowHooks {
        /** 当前已经交给显示器的宽高。用来判断变化是否不足 1 像素。 */
        readonly current: () => { readonly width: number; readonly height: number };
        /** 请显卡换成这个整数尺寸。ticket 单调增加，旧答复对不上就丢掉。 */
        readonly submit: (width: number, height: number, ticket: number) => void;
        /** 显卡和显示器都已经是这个尺寸时，只把模式写进 /boot/display。 */
        readonly persist: (width: number, height: number, followWindow: boolean) => void;
        /** 显示器换成这个尺寸，并让客机查询看到新的宽高。 */
        readonly apply: (width: number, height: number, followWindow: boolean) => void;
      }

      /**
       * 绑上这一块画布的 auto 跟随。
       * 调用一次。resize 监听留在 window 上，不另开定时器。
       */
      export function installWindowFollow(canvas: HTMLCanvasElement, hooks: WindowFollowHooks): {
        readonly onPanelArm: () => void;
        readonly onPanelSize: (width: number, height: number, follow: boolean, ticket: number | null) => void;
      } {
        const initial = hooks.current();
        let following = false;
        let ticket = 0;
        let lastWidth = initial.width;
        let lastHeight = initial.height;
        /* 已经送出、还没被确认的那一次。同一对整数不重复提交。 */
        let pendingWidth = -1;
        let pendingHeight = -1;
        /* 改 CSS 时浏览器可能同步再派一次 resize。这一层还在量，就不要嵌套再量。 */
        let measuring = false;

        /** 浏览器缩放或跨屏时 DPR 会变；按设备物理像素提交才能一像素对一像素。 */
        function pixelRatio(): number {
          const ratio = window.devicePixelRatio;
          return Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
        }

        /** 让画布铺满视口，再读内容盒并换算成物理像素。百分比高度要先给 html 和 body，否则会停在位图高度。 */
        function measure(): { readonly width: number; readonly height: number } | null {
          measuring = true;
          try {
            const root = document.documentElement;
            const body = document.body;
            root.style.height = "100%";
            body.style.height = "100%";
            body.style.overflow = "hidden";
            canvas.style.display = "block";
            canvas.style.width = "100%";
            canvas.style.height = "100%";
            /* getBoundingClientRect 保留分数 CSS 像素，乘 DPR 后四舍五入到设备像素。 */
            const rect = canvas.getBoundingClientRect();
            const ratio = pixelRatio();
            return fitClient(Math.round(rect.width * ratio), Math.round(rect.height * ratio));
          } finally {
            measuring = false;
          }
        }

        /** 固定档恢复成位图自己的尺寸，不再被视口拉满。 */
        function release(): void {
          document.documentElement.style.height = "";
          document.body.style.height = "";
          document.body.style.overflow = "";
          canvas.style.display = "";
          canvas.style.width = "";
          canvas.style.height = "";
        }

        function submit(width: number, height: number): void {
          if (width === lastWidth && height === lastHeight) {
            return;
          }
          if (width === pendingWidth && height === pendingHeight) {
            return;
          }
          pendingWidth = width;
          pendingHeight = height;
          ticket += 1;
          hooks.submit(width, height, ticket);
        }

        function onWindowResize(): void {
          if (!following || measuring) {
            return;
          }
          const fitted = measure();
          if (fitted === null) {
            return;
          }
          submit(fitted.width, fitted.height);
        }

        window.addEventListener("resize", onWindowResize);
        let ratioWatch: MediaQueryList | null = null;
        function watchPixelRatio(): void {
          if (typeof window.matchMedia !== "function") {
            return;
          }
          if (ratioWatch !== null) {
            ratioWatch.removeEventListener("change", onRatioChange);
          }
          ratioWatch = window.matchMedia(`(resolution: ${String(pixelRatio())}dppx)`);
          ratioWatch.addEventListener("change", onRatioChange, { once: true });
        }
        function onRatioChange(): void {
          watchPixelRatio();
          onWindowResize();
        }
        watchPixelRatio();

        return {
          /** 固件选了 auto，或启动时读到 auto。立刻按当前客户区交一次。 */
          onPanelArm(): void {
            following = true;
            const fitted = measure();
            if (fitted === null) {
              return;
            }
            if (fitted.width === lastWidth && fitted.height === lastHeight) {
              hooks.persist(fitted.width, fitted.height, true);
              return;
            }
            submit(fitted.width, fitted.height);
          },

          /**
           * 显卡已经换成这个尺寸。
           * follow 为真是页面自己的 auto 提交；为假是固件的固定档，此后不再跟窗口。
           */
          onPanelSize(width: number, height: number, follow: boolean, replyTicket: number | null): void {
            if (follow) {
              if (!following || replyTicket !== ticket) {
                return;
              }
            } else if (following) {
              following = false;
              ticket += 1;
              pendingWidth = -1;
              pendingHeight = -1;
              release();
            }
            if (width === pendingWidth && height === pendingHeight) {
              pendingWidth = -1;
              pendingHeight = -1;
            }
            /* 整数已经相同就不再改画布位图。模式仍要落盘，否则 auto 和固定档会留在旧文件里。 */
            if (width === lastWidth && height === lastHeight) {
              hooks.persist(width, height, following);
              return;
            }
            hooks.apply(width, height, following);
            lastWidth = width;
            lastHeight = height;
          },
        };
      }
    }
  }
}
