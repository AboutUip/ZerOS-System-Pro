/**
 * @module ZerOS.Hardware.Irq.Zirq1
 * @description ZIRQ1 宿主侧模型的稳定公开门面
 *
 * 实现按职责拆分：
 * - Zirq1Types：常量、寄存器偏移、公开类型
 * - Zirq1Line：单线状态与校验/投影
 * - Zirq1Arbitration：优先级/亲和性仲裁
 * - Zirq1Registers：快照与寄存器视图
 * - Zirq1Controller：控制器状态机与公开 API
 *
 * 本门面只做 re-export，不含逻辑。本模型仍只服务 M1/M1.5，不接入 CPU/TVBR/内核。
 */

export * from "./Zirq1Types.ts";
export { zirqVectorForLine } from "./Zirq1Line.ts";
export { createZirq1Controller } from "./Zirq1Controller.ts";
