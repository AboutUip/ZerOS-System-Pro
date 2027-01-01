/**
 * @file DomSeal.ts
 * @desc 页面宿主封印。画布接上之后，文档里只留这一块画布。
 *       触摸、拖放，以及指针的进入、离开和悬停在捕获阶段被截住。
 *       指针的按下、移动、松开不在这里丢掉：对这些事件 preventDefault
 *       会取消随后的兼容鼠标事件，页面就收不到点击。
 *       PublishPointer 自己听这三件。键盘同样不在这里丢掉。
 *       PublishKeyboard 先接收画布编辑事件，余下的 DOM 编辑一律截住。
 */

import { ZerOS as SevereRoot } from "../../Debug/Host/SevereConsole";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Display {
      /** 在窗口捕获阶段截住的输入事件名。 */
      const blockedEventNames: readonly string[] = [
        "click",
        "dblclick",
        "auxclick",
        "contextmenu",
        "mouseenter",
        "mouseleave",
        "mouseover",
        "mouseout",
        "pointerenter",
        "pointerleave",
        "pointerover",
        "pointerout",
        "pointercancel",
        "touchstart",
        "touchmove",
        "touchend",
        "touchcancel",
        "beforeinput",
        "input",
        "drag",
        "dragstart",
        "dragend",
        "dragover",
        "drop",
      ];

      function blockInput(event: Event): void {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
      }

      /**
       * 宿主若把某个函数锁死，就保持原状。
       * 事件截获和节点观察仍然生效。
       */
      function tryReplace(target: object, key: string, value: unknown): void {
        const descriptor = Object.getOwnPropertyDescriptor(target, key);
        if (descriptor?.configurable === false && descriptor.writable === false) {
          return;
        }
        try {
          Object.defineProperty(target, key, {
            configurable: true,
            writable: true,
            value,
          });
        } catch {
          /* 宿主锁死该属性时保持原状。 */
        }
      }

      /**
       * 封印当前文档，只保留传入的那一块画布。
       * 必须在取得二维上下文之后调用。
       */
      export function sealHostPage(canvas: HTMLCanvasElement): void {
        const body = document.body;
        canvas.replaceChildren();
        const kept: ChildNode[] = [];
        for (const node of Array.from(body.childNodes)) {
          if (node !== canvas) {
            node.remove();
          } else {
            kept.push(node);
          }
        }
        if (kept.length !== 1) {
          throw new Error("[ZerOS.Hardware.Display.DomSeal] 页面里没有唯一的画布");
        }

        const observer = new MutationObserver((records: MutationRecord[]): void => {
          for (const record of records) {
            for (const node of Array.from(record.addedNodes)) {
              if (node !== canvas) {
                node.parentNode?.removeChild(node);
              }
            }
          }
        });
        observer.observe(body, { childList: true, subtree: true });

        const refuseNode = (): never => {
          throw new Error("[ZerOS.Hardware.Display.DomSeal] 页面不允许插入画布以外的节点");
        };
        const appendChild = body.appendChild.bind(body);
        body.appendChild = <T extends Node>(node: T): T => {
          const incoming: Node = node;
          if (incoming === canvas) {
            return appendChild(node);
          }
          return refuseNode();
        };
        body.insertBefore = <T extends Node>(_node: T, _child: Node | null): T => refuseNode();
        body.replaceChild = <T extends Node>(_node: Node, _child: T): T => refuseNode();
        body.append = (): void => {
          refuseNode();
        };
        body.prepend = (): void => {
          refuseNode();
        };
        body.replaceChildren = (): void => {
          refuseNode();
        };

        const refuseDocument = (): never => {
          throw new Error("[ZerOS.Hardware.Display.DomSeal] 页面不允许改写文档");
        };
        for (const target of [body, canvas]) {
          tryReplace(target, "attachShadow", refuseDocument);
          Object.defineProperty(target, "innerHTML", {
            configurable: true,
            get(): string { return Reflect.get(Element.prototype, "innerHTML", target); },
            set: refuseDocument,
          });
        }
        tryReplace(document, "write", refuseDocument);
        tryReplace(document, "writeln", refuseDocument);
        tryReplace(document, "createElement", refuseDocument);
        tryReplace(document, "createElementNS", refuseDocument);
        tryReplace(window, "open", (): null => null);
        tryReplace(window, "alert", (): void => {
          /* 对话框不属于显示器。 */
        });
        tryReplace(window, "prompt", (): null => null);
        tryReplace(window, "confirm", (): boolean => false);
        tryReplace(window, "print", (): void => {
          /* 打印不属于显示器。 */
        });
        tryReplace(history, "pushState", refuseDocument);
        tryReplace(history, "replaceState", refuseDocument);

        for (const name of blockedEventNames) {
          const needsCancel = name === "wheel" || name.startsWith("touch");
          window.addEventListener(name, blockInput, needsCancel ? { capture: true, passive: false } : true);
        }
        sealConsole();
      }

      /**
       * 控制台不属于这台机器。页面上的输出方法改成空操作。
       * 替换之前先留下原来的 error。显卡故障和错误帧画失败时还要靠它写一行。
       */
      function sealConsole(): void {
        SevereRoot.Hardware.Debug.rememberSevereConsole();
        const methods = [
          "log",
          "info",
          "debug",
          "warn",
          "error",
          "trace",
          "dir",
          "dirxml",
          "table",
          "group",
          "groupCollapsed",
          "groupEnd",
          "time",
          "timeEnd",
          "timeLog",
          "count",
          "countReset",
          "assert",
          "clear",
        ] as const;
        const sink = (): void => {
          /* 禁止写入宿主控制台。 */
        };
        for (const name of methods) {
          tryReplace(console, name, sink);
        }
      }
    }
  }
}
