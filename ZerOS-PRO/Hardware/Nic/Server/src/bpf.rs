/* macOS BPF 读缓冲里，以太网帧前面有 bpf_hdr。
   这里按 64 位 Darwin 的布局把帧切出来，不按以太网类型过滤。
   bh_hdrlen 不可信时返回错误，调用方不得把错位的字节交给驱动。 */

fn read_u16(buf: &[u8], at: usize) -> Option<u16> {
    let end = at.checked_add(2)?;
    let bytes = buf.get(at..end)?;
    Some(u16::from_ne_bytes([bytes[0], bytes[1]]))
}

fn read_u32(buf: &[u8], at: usize) -> Option<u32> {
    let end = at.checked_add(4)?;
    let bytes = buf.get(at..end)?;
    Some(u32::from_ne_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

fn align4(value: usize) -> usize {
    (value + 3) & !3
}

/* timeval 16 + caplen 4 + datalen 4，hdrlen 从 24 起。这是 LP64 Darwin。 */
const CAPLEN_AT: usize = 16;
const HDRLEN_AT: usize = 24;

pub fn packets(buf: &[u8]) -> Result<Vec<Vec<u8>>, String> {
    let mut out = Vec::new();
    let mut offset = 0;
    while offset < buf.len() {
        if buf.len() - offset < HDRLEN_AT + 2 {
            break;
        }
        let caplen = read_u32(buf, offset + CAPLEN_AT).unwrap_or(u32::MAX) as usize;
        let hdrlen = read_u16(buf, offset + HDRLEN_AT).unwrap_or(0) as usize;
        if !(26..=128).contains(&hdrlen) || caplen > 65535 {
            return Err("BPF header layout was not recognized".to_string());
        }
        let frame_at = offset.checked_add(hdrlen).ok_or_else(|| "BPF header layout was not recognized".to_string())?;
        let frame_end = frame_at.checked_add(caplen).ok_or_else(|| "BPF header layout was not recognized".to_string())?;
        if frame_end > buf.len() {
            return Err("BPF header layout was not recognized".to_string());
        }
        out.push(buf[frame_at..frame_end].to_vec());
        let step = align4(hdrlen + caplen);
        if step == 0 {
            return Err("BPF header layout was not recognized".to_string());
        }
        offset = offset.checked_add(step).ok_or_else(|| "BPF header layout was not recognized".to_string())?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::packets;

    fn header(caplen: u32, hdrlen: u16) -> Vec<u8> {
        let mut bytes = vec![0u8; hdrlen as usize];
        bytes[16..20].copy_from_slice(&caplen.to_ne_bytes());
        bytes[24..26].copy_from_slice(&hdrlen.to_ne_bytes());
        bytes
    }

    #[test]
    fn one_read_can_hold_two_ethernet_frames() {
        let mut buf = header(14, 32);
        buf.extend_from_slice(&[0x11; 14]);
        buf.resize((buf.len() + 3) & !3, 0);
        buf.extend_from_slice(&header(4, 28));
        buf.extend_from_slice(&[9, 8, 7, 6]);
        let frames = packets(&buf).unwrap();
        assert_eq!(frames, vec![vec![0x11; 14], vec![9, 8, 7, 6]]);
    }

    #[test]
    fn a_bad_header_length_is_rejected() {
        let mut buf = vec![0u8; 40];
        buf[16..20].copy_from_slice(&14u32.to_ne_bytes());
        buf[24..26].copy_from_slice(&4u16.to_ne_bytes());
        assert!(packets(&buf).is_err());
    }
}
