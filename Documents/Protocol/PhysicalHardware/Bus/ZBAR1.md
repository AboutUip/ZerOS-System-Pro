# ZerOS BAR Protocol（ZBAR1）

> 文档路径：`Documents/Protocol/PhysicalHardware/Bus/ZBAR1.md`
> 规范状态：**规范性（Normative）**
> 协议全名：ZerOS BAR Protocol
> 协议短名：`ZBAR`
> 协议标识：`ZBAR1`

## 1. 范围

设备 MMIO BAR 的公共头、能力链表、版本/错误寄存器、页级用户映射边界。设备类寄存器由各自协议定义。

## 2. BAR0 与公共头

- BAR0 必须存在且 ≥ 8 KiB；第 0 页（`0x000–0xFFF`）只放公共头，kernel-only，永不映射给用户。
- `REG_BLOCK` 必须页对齐、offset ≥ `0x1000`、length 为 4 KiB 倍数；设备类寄存器偏移相对 `REG_BLOCK`。
- `doorbellPages` 紧接 `REG_BLOCK`，每页 4 KiB，只含写-only `TAIL`。
- MMIO 只允许 32-bit 小端、自然对齐；64-bit 值拆 LO/HI。

| 偏移 | 字段 |
|---|---|
| `0x000` | `MAGIC` = `"ZBAR"` |
| `0x004` | `ABI` major/minor |
| `0x008` | `DEVICE_ID` |
| `0x00C` | `DEVICE_REV` |
| `0x010/0x014` | `CAP_BITS_LO/HI` |
| `0x018` | `BAR_COUNT` |
| `0x01C` | `CAP_LIST_OFF` |
| `0x020` | `CAP_LIST_LEN` |
| `0x024` | `RESET_CTRL` |
| `0x028` | `RESET_STATUS` |
| `0x02C` | `DEVICE_STATUS` |
| `0x030` | `ERROR` W1C |
| `0x034–0xFFF` | 能力项区；`CAP_LIST_OFF/LEN` 指向其中；未使用项读 0 |

## 3. 能力项

12 B：`id:u16, version:u8, flags:u8, offset:u32, length:u32`。`flags.bit0 REQUIRED`、`bit1 USER_MAPPABLE`、`bit2 WRITEABLE`、`bit3 DOORBELL_PAGE`；其余必须 0。能力区 4 字节对齐、按 offset 升序、不重叠。

## 4. 错误与映射

未实现寄存器读 0、写忽略并置 `ERROR.UNIMPLEMENTED`；越界/错位访问产生总线 fault，内核审计并向驱动投 `SIGBUS`。用户只能映射 `REG_BLOCK` 内整页且由能力标记的页；**唯一例外是每队列 4 KiB user doorbell page**（紧接 `REG_BLOCK`，offset 0 只写 `TAIL`），可标记 `USER_MAPPABLE|WRITEABLE`，其他偏移禁止映射；header/reset/MSI/IRQ/DMA 引擎页与门铃页其他偏移 kernel-only。

## 5. 规范来源

完整语义、验收与回退见 `ADR-013` 与 `Hardware-Contract`。
