/**
 * @file DisplayConfig.ts
 * @desc 显示器的协议固定常量，以及官方标定的默认分辨率与刷新率。
 *       固定常量与 ZDP2 一致。默认 640×480、60 Hz 只属于这一份官方实现，
 *       并与显示器驱动 panel::defaultWidth、panel::defaultHeight 相同。
 *       运行时的 /boot/display 不是源码，缺文件时才按这一档生成。
 *       四个八位组是小端宽、小端高。后面可以再有一个模式字节：0 固定档，1 跟随窗口。
 *       没有这个字节的旧文件仍是固定档。auto 不是另一档默认宽高。
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Display {
      export namespace Config {
        /** 协议标识。与 ZDP2 规范一致。 */
        export const ActiveProtocol = "ZDP2";

        /** 每个颜色通道的位数。 */
        export const BitsPerChannel = 8;

        /** 像素整数上界，2^24 − 1。 */
        export const PixelMax = 16777215;

        /** 宽与高的下界。 */
        export const MinEdge = 1;

        /** 宽与高的上界。按 ZDP2 扩展配置支持 8K。 */
        export const MaxEdge = 32768;

        /** 像素总数上界。按 ZDP2 扩展配置支持 8K 及更高。 */
        export const MaxPixelCount = 67108864;

        /** 刷新率下界，单位 Hz。 */
        export const MinHertz = 1;

        /** 刷新率上界，单位 Hz。 */
        export const MaxHertz = 1000;

        /** 官方默认宽度。不是协议强制值。 */
        export const DefaultWidth = 640;

        /** 官方默认高度。不是协议强制值。 */
        export const DefaultHeight = 480;

        /** 官方默认刷新率。不是协议强制值。 */
        export const DefaultHertz = 60;
      }
    }
  }
}
