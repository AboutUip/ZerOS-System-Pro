/**
 * @file PublishKeyboard.ts
 * @desc 因为浏览器的存在，迫不得已做出的让步。
 *       键盘事件只出现在持有文档的那条线程上，显示器是唯一持有文档的虚拟硬件。
 *       这里只把事件收成整数并交给主板，不解释按键，也不刷新别的设备。
 *       CDP 的 Input.insertText 不会变成 keydown。封印之前听 beforeinput，
 *       把 insertText 的整段正文收成和对应字符按下相同的环字。功能键仍走按下。
 */

import { ZerOS as ConfigRoot } from "../../Keyboard/Config/KeyboardConfig";
import { ZerOS as KindRoot } from "../../Keyboard/Enum/EventKind";
import { ZerOS as MotherboardRoot } from "../../Motherboard/Bootstrap/Motherboard";
import { ZerOS as TracePageRoot } from "../../Diagnostics/Host/TracePage";
import { ZerOS as PerfProbeRoot } from "../../Diagnostics/Host/PerfProbePage";
import { ZerOS as PerfProbeEntryRoot } from "../../Diagnostics/Structure/PerfProbeEntry";
import { ZerOS as TraceOpRoot } from "../../Diagnostics/Enum/TraceOp";
import { ZerOS as LayoutRoot } from "../../Machine/MachineLayout.generated";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Display {
      const WordOctets = ConfigRoot.Hardware.Keyboard.KeyboardConfig.WordOctets;
      const EventKindDown = KindRoot.Hardware.Keyboard.EventKindDown;
      const EventKindUp = KindRoot.Hardware.Keyboard.EventKindUp;
      const EventKindPress = KindRoot.Hardware.Keyboard.EventKindPress;
      const page = MotherboardRoot.Hardware.Motherboard.Motherboard;
      const traceInstant = TracePageRoot.Hardware.Diagnostics.traceInstant;
      const perfMark = PerfProbeRoot.Hardware.Diagnostics.perfMark;
      const perfCounter = PerfProbeRoot.Hardware.Diagnostics.perfCounter;
      const noteProbeInput = PerfProbeRoot.Hardware.Diagnostics.noteProbeInput;
      const PerfProbeKind = PerfProbeEntryRoot.Hardware.Diagnostics.PerfProbeKind;
      const TraceOp = TraceOpRoot.Hardware.Diagnostics.TraceOp;
      const TraceLayer = TraceOpRoot.Hardware.Diagnostics.TraceLayer;
      const TraceHostEvent = TraceOpRoot.Hardware.Diagnostics.TraceHostEvent;

      /**
       * ZKP1 的键位名最多 8 个可打印 ASCII。
       * ArrowDown、ArrowLeft、ArrowRight、NumpadEnter 和 Backspace 都更长。
       * 直接丢掉的话，固件收不到方向键、小键盘回车，也删不掉刚打的字。
       * 这里收成仍然合法的短名，字长和协议都不变。ArrowUp 正好 7 个字符，不必改。
       */
      function fitName(code: string): string {
        if (code === "ArrowDown") {
          return "Down";
        }
        if (code === "ArrowLeft") {
          return "Left";
        }
        if (code === "ArrowRight") {
          return "Right";
        }
        if (code === "NumpadEnter") {
          return "Enter";
        }
        if (code === "Backspace") {
          return "Back";
        }
        return code;
      }

      /**
       * 键位名收成一个无符号字：最多 8 个 ASCII，小端。
       * 超长或出现不可打印字符时整段作废，调用方不发布这次事件。
       */
      function packCode(name: string): bigint | null {
        if (name.length > WordOctets) {
          return null;
        }
        let word = 0n;
        for (let index = 0; index < name.length; index += 1) {
          const code = name.charCodeAt(index);
          if (code < 0x20 || code > 0x7e) {
            return null;
          }
          word += BigInt(code) << BigInt(index * 8);
        }
        return word;
      }

      /** 关联号只在一次页面会话内唯一；16 位足够覆盖一次采集。 */
      let nextCorrelation = 0;

      function correlation(): number {
        nextCorrelation = nextCorrelation % 65535 + 1;
        return nextCorrelation;
      }

      /**
       * 把一次键盘事件收成 ZKP1 的 6 个语义字。
       * 种类只区分是哪一种监听被触发，不决定这个键做什么。
       * 字符键的语义在 keyUnit（第 5 字）上：键位名装不下（Semicolon、BracketLeft、
       * Backquote 等超过 8 字符）时名字写 0，事件不再整段丢弃；功能键仍靠短名。
       */
      function packEvent(kind: number, event: KeyboardEvent): readonly bigint[] | null {
        const chars = Array.from(event.key);
        const isCharacter = chars.length === 1;
        const keyUnit = isCharacter ? (event.key.codePointAt(0) ?? 0) : 0;
        const name = packCode(fitName(event.code));
        /* 名字装不下且不是字符键：没有可靠的语义字，仍丢弃（未知功能键）。 */
        if (name === null && !isCharacter) {
          return null;
        }
        let modifiers = 0;
        if (event.shiftKey) {
          modifiers += 1;
        }
        if (event.ctrlKey) {
          modifiers += 2;
        }
        if (event.altKey) {
          modifiers += 4;
        }
        if (event.metaKey) {
          modifiers += 8;
        }
        const location = event.location;
        if (!Number.isInteger(location) || location < 0 || location > 3) {
          return null;
        }
        return [
          BigInt(kind),
          event.repeat ? 1n : 0n,
          BigInt(location),
          BigInt(modifiers),
          BigInt(keyUnit),
          name ?? 0n,
        ];
      }

      /** 刚处理过的字符按下。紧随其后的同文 beforeinput 不再发第二遍。 */
      let keydownText: string | null = null;

      /**
       * 这些正文没有单独的键位名，环字和一次 US 键盘按下相同：
       * key 是字符本身，code 是键位名，需要 Shift 的把修饰位写上。
       */
      const SHIFTED: Readonly<Record<string, readonly [string, boolean]>> = {
        "!": ["Digit1", true],
        "@": ["Digit2", true],
        "#": ["Digit3", true],
        "$": ["Digit4", true],
        "%": ["Digit5", true],
        "^": ["Digit6", true],
        "&": ["Digit7", true],
        "*": ["Digit8", true],
        "(": ["Digit9", true],
        ")": ["Digit0", true],
        "_": ["Minus", true],
        "+": ["Equal", true],
        "{": ["BracketLeft", true],
        "}": ["BracketRight", true],
        "|": ["Backslash", true],
        ":": ["Semicolon", true],
        '"': ["Quote", true],
        "<": ["Comma", true],
        ">": ["Period", true],
        "?": ["Slash", true],
        "~": ["Backquote", true],
      };

      const PLAIN: Readonly<Record<string, readonly [string, boolean]>> = {
        " ": ["Space", false],
        "-": ["Minus", false],
        "=": ["Equal", false],
        "[": ["BracketLeft", false],
        "]": ["BracketRight", false],
        "\\": ["Backslash", false],
        ";": ["Semicolon", false],
        "'": ["Quote", false],
        ",": ["Comma", false],
        ".": ["Period", false],
        "/": ["Slash", false],
        "`": ["Backquote", false],
      };

      function downEvent(key: string, code: string, shift: boolean): KeyboardEvent {
        return new KeyboardEvent("keydown", {
          key,
          code,
          shiftKey: shift,
          location: 0,
          repeat: false,
          bubbles: true,
          cancelable: true,
        });
      }

      /** 一个字符对应的按下。环字走 packEvent，和真的 keydown 同一条打包。 */
      function characterDown(character: string): KeyboardEvent | null {
        if (character === "\n" || character === "\r") {
          return downEvent("Enter", "Enter", false);
        }
        if (character === "\t") {
          return downEvent("Tab", "Tab", false);
        }
        if (character === "\b" || character === "\u007f") {
          return downEvent("Backspace", "Backspace", false);
        }
        if (character >= "a" && character <= "z") {
          return downEvent(character, `Key${character.toUpperCase()}`, false);
        }
        if (character >= "A" && character <= "Z") {
          return downEvent(character, `Key${character}`, true);
        }
        if (character >= "0" && character <= "9") {
          return downEvent(character, `Digit${character}`, false);
        }
        const shifted = SHIFTED[character];
        if (shifted !== undefined) {
          return downEvent(character, shifted[0], shifted[1]);
        }
        const plain = PLAIN[character];
        if (plain !== undefined) {
          return downEvent(character, plain[0], plain[1]);
        }
        const unit = character.codePointAt(0) ?? 0;
        if (Array.from(character).length !== 1 || unit < 32 || unit > 65535) {
          return null;
        }
        return downEvent(character, "", false);
      }

      /** 固件键盘环 5 槽。写入次数在位地址 6528。监督核已读次数在字符格起点 +960。 */
      const KeyRingSlots = 5;
      const KeyRingCountBits = 6528;
      const LayoutGridBits = LayoutRoot.Hardware.Machine.SupervisorOriginBits + 13376;
      const SeenOffset = 960;
      const SlotTimeoutMs = 1000;

      /** 环满才等下一次画布回合；空位可用时不在字符之间插入任何延时。 */
      function waitForSlot(): Promise<void> {
        return new Promise((resolve) => {
          requestAnimationFrame((): void => { resolve(); });
        });
      }

      async function readLe64(bitAddress: number): Promise<bigint | null> {
        const bytes = await page.ReadKernel(bitAddress, 8);
        if (!(bytes instanceof Uint8Array) || bytes.length < 8) {
          return null;
        }
        let value = 0n;
        for (let index = 0; index < 8; index += 1) {
          value |= BigInt(bytes[index] ?? 0) << BigInt(index * 8);
        }
        return value;
      }

      /**
       * 环里还没被监督核取走的个数，加上这次已经投下、固件可能还没写入的字。
       * 达到 5 就还有字会盖掉未取走的槽。读不到布局时返回 null，调用方继续等。
       */
      async function unreadKeys(startWritten: bigint, published: number): Promise<number | null> {
        const gridBase = await readLe64(LayoutGridBits);
        if (gridBase === null || gridBase <= 0n || gridBase > 0x200000000n) {
          return null;
        }
        const seen = await readLe64(Number(gridBase + BigInt(SeenOffset)));
        if (seen === null) {
          return null;
        }
        const unread = Number(startWritten - seen) + published;
        if (!Number.isFinite(unread)) {
          return null;
        }
        return unread < 0 ? 0 : unread;
      }

      let feedChain: Promise<void> = Promise.resolve();

      /**
       * 一次只在固件环还有空位时投下一个字符按下。
       * 空位 = 5 -（监督核还没取走的 + 本次已投出的）。
       * 环字仍由 packEvent 按字符 keydown 打包。
       */
      function feedText(text: string): Promise<number> {
        const run = feedChain.then(() => feedTextBody(text));
        feedChain = run.then(() => undefined, () => undefined);
        return run;
      }

      async function feedTextBody(text: string): Promise<number> {
        const characters = Array.from(text);
        const start = await readLe64(KeyRingCountBits);
        const startWritten = start ?? 0n;
        let published = 0;
        for (const character of characters) {
          const down = characterDown(character);
          if (down === null) {
            const code = (character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0");
            throw new Error(`没有按键映射：U+${code}`);
          }
          const deadline = Date.now() + SlotTimeoutMs;
          let unread = await unreadKeys(startWritten, published);
          while (unread === null || unread >= KeyRingSlots) {
            if (Date.now() >= deadline) {
              throw new Error("键盘环没有空位");
            }
            await waitForSlot();
            unread = await unreadKeys(startWritten, published);
          }
          publish(EventKindDown, down);
          published += 1;
        }
        return published;
      }

      /**
       * insertText 的整段正文。不再一次投完。
       * 物理按键已经发过按下时，紧跟着的单字符 beforeinput 跳过，避免进环两次。
       */
      function publishInsertedText(event: InputEvent): void {
        if (event.inputType !== "insertText" || typeof event.data !== "string" || event.data.length === 0) {
          return;
        }
        const characters = Array.from(event.data);
        const prior = keydownText;
        keydownText = null;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        if (prior !== null && characters.length === 1 && characters[0] === prior) {
          return;
        }
        void feedText(event.data).catch(() => {
          /* 投递失败留在下一次读取；不能在输入事件里把页面打崩。 */
        });
      }

      /** 截住这次键盘事件并发布。页面上的其它监听不再看见它。 */
      function publish(kind: number, event: KeyboardEvent): void {
        event.preventDefault();
        event.stopPropagation();
        const packed = packEvent(kind, event);
        if (packed === null) {
          return;
        }
        const id = correlation();
        const words = [...packed, BigInt(id)];
        /* 帧关联只跟按下事件；keyup 不应覆盖最近一次按下的关联号。 */
        if (kind === EventKindDown) noteProbeInput(id);
        perfMark(PerfProbeKind.PageKey, id, kind, Number(words[4] ?? 0n), 0);
        perfCounter(PerfProbeKind.PageKey);
        /* 先交给主板；同步投递失败会由 sendBoard 记 HostReject page，这里不再记成功事件。
           ZKP1 的第 7 个字就是关联号。 */
        page.Publish(words);
        /* 固件只消费按下和连按；松开不产生 key ring 消费，不记输入区间。 */
        if (kind !== EventKindUp) {
          traceInstant(TraceOp.Input, TraceLayer.Host, -1, id, Number(words[4] ?? 0n));
        }
        /* 页面侧时间戳和键号；只覆盖主机段，不声称到回显的因果。 */
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, -1, TraceHostEvent.KeyboardPage, Number(words[4] ?? 0n));
      }

      /**
       * 接上键盘监听。必须在封印之前调用。
       * beforeinput 的 insertText 在封印生效前就接上；封印本身也不再丢掉这条。
       * 按下、松开、连按不在封印名单里。功能键仍只走这三种监听。
       */
      export function publishKeyboard(): void {
        const host = globalThis as typeof globalThis & { ZerOSFeedText?: (text: string) => Promise<number> };
        host.ZerOSFeedText = (text: string): Promise<number> => feedText(text);
        window.addEventListener("beforeinput", (event: Event): void => {
          publishInsertedText(event as InputEvent);
        }, true);
        window.addEventListener("keydown", (event: KeyboardEvent): void => {
          const chars = Array.from(event.key);
          keydownText = chars.length === 1 ? event.key : null;
          queueMicrotask((): void => {
            keydownText = null;
          });
          publish(EventKindDown, event);
        }, true);
        window.addEventListener("keyup", (event: KeyboardEvent): void => {
          publish(EventKindUp, event);
        }, true);
        window.addEventListener("keypress", (event: KeyboardEvent): void => {
          publish(EventKindPress, event);
        }, true);
      }
    }
  }
}
