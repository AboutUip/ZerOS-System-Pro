/* Linux nl80211 的消息编解码。
   这里没有套接字，三个操作系统都能编译和测试。
   数值是内核 uapi 的稳定编号，不能按名字重新排序。
   只取出 BSSID、频率、信号和 SSID 元素。不解释 RSN、不组认证帧。 */

use crate::radio::{clamp_dbm, channel_from_mhz, ssid_from_ies, Bss};

pub const GENL_ID_CTRL: u16 = 0x10;
pub const CTRL_CMD_GETFAMILY: u8 = 3;
pub const CTRL_ATTR_FAMILY_ID: u16 = 1;
pub const CTRL_ATTR_FAMILY_NAME: u16 = 2;
pub const CTRL_ATTR_MCAST_GROUPS: u16 = 7;
pub const CTRL_ATTR_MCAST_GRP_NAME: u16 = 1;
pub const CTRL_ATTR_MCAST_GRP_ID: u16 = 2;

pub const NLMSG_ERROR: u16 = 0x2;
pub const NLMSG_DONE: u16 = 0x3;
pub const NLM_F_REQUEST: u16 = 1;
pub const NLM_F_ACK: u16 = 4;
pub const NLM_F_DUMP: u16 = 0x300;

/* include/uapi/linux/nl80211.h 的命令编号。中间项被删过，编号仍然留着。 */
pub const CMD_GET_INTERFACE: u8 = 5;
pub const CMD_NEW_INTERFACE: u8 = 7;
pub const CMD_GET_SCAN: u8 = 32;
pub const CMD_TRIGGER_SCAN: u8 = 33;
pub const CMD_NEW_SCAN_RESULTS: u8 = 34;
pub const CMD_SCAN_ABORTED: u8 = 35;
pub const CMD_CONNECT: u8 = 46;
pub const CMD_DISCONNECT: u8 = 48;

pub const ATTR_IFINDEX: u16 = 3;
pub const ATTR_IFNAME: u16 = 4;
pub const ATTR_IFTYPE: u16 = 5;
pub const ATTR_MAC: u16 = 6;
pub const ATTR_BSS: u16 = 47;
pub const ATTR_SSID: u16 = 52;
pub const ATTR_STATUS_CODE: u16 = 72;

pub const BSS_BSSID: u16 = 1;
pub const BSS_FREQUENCY: u16 = 2;
pub const BSS_INFORMATION_ELEMENTS: u16 = 6;
pub const BSS_SIGNAL_MBM: u16 = 7;

pub const IFTYPE_STATION: u32 = 2;
pub const IFTYPE_P2P_CLIENT: u32 = 8;

const NLA_TYPE_MASK: u16 = 0x3fff;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Attr {
    pub kind: u16,
    pub value: Vec<u8>,
}

#[derive(Clone, Debug)]
pub struct Message {
    pub kind: u16,
    #[allow(dead_code)]
    pub flags: u16,
    pub seq: u32,
    pub payload: Vec<u8>,
}

fn align4(value: usize) -> usize {
    (value + 3) & !3
}

fn native_u16(bytes: &[u8]) -> Option<u16> {
    let (head, _) = bytes.split_first_chunk::<2>()?;
    Some(u16::from_ne_bytes(*head))
}

fn native_u32(bytes: &[u8]) -> Option<u32> {
    let (head, _) = bytes.split_first_chunk::<4>()?;
    Some(u32::from_ne_bytes(*head))
}

pub fn attr_u32(kind: u16, value: u32) -> Attr {
    Attr {
        kind,
        value: value.to_ne_bytes().to_vec(),
    }
}

pub fn attr_bytes(kind: u16, value: &[u8]) -> Attr {
    Attr {
        kind,
        value: value.to_vec(),
    }
}

#[cfg(test)]
pub fn attr_nested(kind: u16, children: &[Attr]) -> Attr {
    let mut value = Vec::new();
    for child in children {
        append_attr(&mut value, child.kind, &child.value);
    }
    Attr { kind, value }
}

fn append_attr(out: &mut Vec<u8>, kind: u16, value: &[u8]) {
    let len = 4 + value.len();
    out.extend_from_slice(&(len as u16).to_ne_bytes());
    out.extend_from_slice(&kind.to_ne_bytes());
    out.extend_from_slice(value);
    out.resize(align4(out.len()), 0);
}

pub fn request(family: u16, cmd: u8, seq: u32, flags: u16, attrs: &[Attr]) -> Vec<u8> {
    let mut payload = vec![cmd, 1, 0, 0];
    for attr in attrs {
        append_attr(&mut payload, attr.kind, &attr.value);
    }
    let mut message = Vec::with_capacity(16 + payload.len());
    message.extend_from_slice(&((16 + payload.len()) as u32).to_ne_bytes());
    message.extend_from_slice(&family.to_ne_bytes());
    message.extend_from_slice(&flags.to_ne_bytes());
    message.extend_from_slice(&seq.to_ne_bytes());
    message.extend_from_slice(&0u32.to_ne_bytes());
    message.extend_from_slice(&payload);
    message
}

pub fn messages(buf: &[u8]) -> Vec<Message> {
    let mut out = Vec::new();
    let mut offset = 0;
    while offset + 16 <= buf.len() {
        let Some(len) = native_u32(&buf[offset..]).map(|value| value as usize) else {
            break;
        };
        if len < 16 || offset + len > buf.len() {
            break;
        }
        let kind = native_u16(&buf[offset + 4..]).unwrap_or(0);
        let flags = native_u16(&buf[offset + 6..]).unwrap_or(0);
        let seq = native_u32(&buf[offset + 8..]).unwrap_or(0);
        out.push(Message {
            kind,
            flags,
            seq,
            payload: buf[offset + 16..offset + len].to_vec(),
        });
        let step = align4(len);
        if step == 0 {
            break;
        }
        offset += step;
    }
    out
}

pub fn error_code(payload: &[u8]) -> Option<i32> {
    native_u32(payload).map(|value| value as i32)
}

pub fn command(payload: &[u8]) -> Option<u8> {
    payload.first().copied()
}

pub fn attributes(payload: &[u8]) -> Vec<Attr> {
    /* 通用 netlink 头是 4 个八位组，后面才是属性。 */
    if payload.len() < 4 {
        return Vec::new();
    }
    parse_attrs(&payload[4..])
}

pub fn parse_attrs(buf: &[u8]) -> Vec<Attr> {
    let mut out = Vec::new();
    let mut offset = 0;
    while offset + 4 <= buf.len() {
        let Some(len) = native_u16(&buf[offset..]).map(|value| value as usize) else {
            break;
        };
        let Some(kind) = native_u16(&buf[offset + 2..]) else {
            break;
        };
        if len < 4 || offset + len > buf.len() {
            break;
        }
        out.push(Attr {
            kind: kind & NLA_TYPE_MASK,
            value: buf[offset + 4..offset + len].to_vec(),
        });
        let step = align4(len);
        if step == 0 {
            break;
        }
        offset += step;
    }
    out
}

pub fn find<'a>(attrs: &'a [Attr], kind: u16) -> Option<&'a [u8]> {
    attrs.iter().find(|attr| attr.kind == kind).map(|attr| attr.value.as_slice())
}

pub fn find_u32(attrs: &[Attr], kind: u16) -> Option<u32> {
    let value = find(attrs, kind)?;
    if value.len() >= 4 {
        native_u32(value)
    } else if value.len() >= 2 {
        native_u16(value).map(|item| item as u32)
    } else {
        value.first().map(|item| *item as u32)
    }
}

pub fn c_string(bytes: &[u8]) -> String {
    let end = bytes.iter().position(|byte| *byte == 0).unwrap_or(bytes.len());
    String::from_utf8_lossy(&bytes[..end]).into_owned()
}

pub fn bss_from_attributes(attrs: &[Attr]) -> Option<Bss> {
    let nested = find(attrs, ATTR_BSS)?;
    let fields = parse_attrs(nested);
    let mac = find(&fields, BSS_BSSID)?;
    if mac.len() != 6 {
        return None;
    }
    let mut bssid = [0u8; 6];
    bssid.copy_from_slice(mac);
    if bssid == [0u8; 6] {
        return None;
    }
    let ie = find(&fields, BSS_INFORMATION_ELEMENTS).unwrap_or(&[]);
    let ssid = ssid_from_ies(ie)?;
    let channel = find_u32(&fields, BSS_FREQUENCY)
        .map(channel_from_mhz)
        .unwrap_or(0);
    /* MBM 是 dBm 的 100 倍。没有这份值时写 0，不把 0..100 的未标定强度换算成 dBm。 */
    let rssi_dbm = find_u32(&fields, BSS_SIGNAL_MBM)
        .map(|value| clamp_dbm(value as i32 / 100))
        .unwrap_or(0);
    Some(Bss {
        bssid,
        channel,
        rssi_dbm,
        ssid,
    })
}

pub fn connect_result(payload: &[u8]) -> Option<Result<[u8; 6], u16>> {
    if command(payload) != Some(CMD_CONNECT) {
        return None;
    }
    let attrs = attributes(payload);
    let status = find_u32(&attrs, ATTR_STATUS_CODE)? as u16;
    if status != 0 {
        return Some(Err(status));
    }
    let mac = find(&attrs, ATTR_MAC)?;
    if mac.len() != 6 {
        return None;
    }
    let mut bssid = [0u8; 6];
    bssid.copy_from_slice(mac);
    if bssid == [0u8; 6] {
        return None;
    }
    Some(Ok(bssid))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_result_keeps_raw_ssid_channel_and_dbm() {
        let ie = [0u8, 3, b'a', 0xff, b'b', 221, 3, 1, 2, 3];
        let nested = attr_nested(
            ATTR_BSS,
            &[
                attr_bytes(BSS_BSSID, &[1, 2, 3, 4, 5, 6]),
                attr_u32(BSS_FREQUENCY, 2437),
                attr_bytes(BSS_INFORMATION_ELEMENTS, &ie),
                attr_u32(BSS_SIGNAL_MBM, (-4150i32) as u32),
            ],
        );
        let bss = bss_from_attributes(&[nested]).unwrap();
        assert_eq!(bss.bssid, [1, 2, 3, 4, 5, 6]);
        assert_eq!(bss.channel, 6);
        assert_eq!(bss.rssi_dbm, -41);
        assert_eq!(bss.ssid, vec![b'a', 0xff, b'b']);
    }

    #[test]
    fn hidden_ssid_is_empty_and_a_missing_ssid_is_skipped() {
        let hidden = attr_nested(
            ATTR_BSS,
            &[
                attr_bytes(BSS_BSSID, &[9, 8, 7, 6, 5, 4]),
                attr_u32(BSS_FREQUENCY, 5180),
                attr_bytes(BSS_INFORMATION_ELEMENTS, &[0, 0]),
            ],
        );
        let bss = bss_from_attributes(&[hidden]).unwrap();
        assert!(bss.ssid.is_empty());
        assert_eq!(bss.channel, 36);
        assert_eq!(bss.rssi_dbm, 0);

        let unnamed = attr_nested(
            ATTR_BSS,
            &[
                attr_bytes(BSS_BSSID, &[9, 8, 7, 6, 5, 4]),
                attr_bytes(BSS_INFORMATION_ELEMENTS, &[1, 1, 0]),
            ],
        );
        assert!(bss_from_attributes(&[unnamed]).is_none());
    }

    #[test]
    fn connect_event_returns_only_the_bssid() {
        let ok = request(
            28,
            CMD_CONNECT,
            1,
            0,
            &[attr_u32(ATTR_STATUS_CODE, 0), attr_bytes(ATTR_MAC, &[2, 0, 0, 0, 0, 9])],
        );
        let parsed = messages(&ok);
        assert_eq!(connect_result(&parsed[0].payload), Some(Ok([2, 0, 0, 0, 0, 9])));

        let failed = request(28, CMD_CONNECT, 2, 0, &[attr_u32(ATTR_STATUS_CODE, 1)]);
        let parsed = messages(&failed);
        assert_eq!(connect_result(&parsed[0].payload), Some(Err(1)));
    }

    #[test]
    fn nested_flag_is_masked_and_error_code_stays_signed() {
        let mut raw = request(GENL_ID_CTRL, CTRL_CMD_GETFAMILY, 7, NLM_F_REQUEST | NLM_F_ACK, &[]);
        /* 手工把一个带 NESTED 标志的属性接进载荷。 */
        let marked = 1u16 | (1 << 15);
        raw.extend_from_slice(&6u16.to_ne_bytes());
        raw.extend_from_slice(&marked.to_ne_bytes());
        raw.extend_from_slice(&0x2au16.to_ne_bytes());
        let len = raw.len() as u32;
        raw[..4].copy_from_slice(&len.to_ne_bytes());
        let parsed = messages(&raw);
        let attrs = attributes(&parsed[0].payload);
        assert_eq!(find_u32(&attrs, 1), Some(0x2a));

        let mut error = Vec::new();
        error.extend_from_slice(&20u32.to_ne_bytes());
        error.extend_from_slice(&NLMSG_ERROR.to_ne_bytes());
        error.extend_from_slice(&0u16.to_ne_bytes());
        error.extend_from_slice(&0u32.to_ne_bytes());
        error.extend_from_slice(&0u32.to_ne_bytes());
        error.extend_from_slice(&(-16i32).to_ne_bytes());
        let parsed = messages(&error);
        assert_eq!(error_code(&parsed[0].payload), Some(-16));
    }
}
