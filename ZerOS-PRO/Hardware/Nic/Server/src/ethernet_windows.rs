/* Windows 以太网数据面。只通过已经安装的 Npcap 搬运调用方给出的字节。
   帧内容不解析、不改写、不补协议。打不开时说明卡在哪一个调用，不改用 IP 或 HTTP。
   WinTun 是三层隧道，断开的 TAP 也不是这块已关联的无线网卡，所以都不走。 */

use std::collections::VecDeque;
use std::ffi::{c_void, CStr, CString};
use std::io;
use std::mem;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::ptr;
use std::time::Duration;

use crate::radio::data_plane_error;

use super::{
    guid_text, win32_message, FreeLibrary, GetProcAddress, GetSystemDirectoryW, Guid, LoadLibraryW,
    SetDllDirectoryW,
};

const ERRBUF: usize = 256;
const SNAPLEN: u32 = 65535;
const DLT_EN10MB: i32 = 1;
const PCAP_D_IN: i32 = 1;
const DEVICE_LIMIT: usize = 256;
const ECHO_LIMIT: usize = 32;
const RECV_LIMIT: usize = 32;

/* Npcap 1.10 在 Windows 上的 timeval 是两个 32 位 long。caplen 在偏移 8。 */
#[repr(C)]
struct PcapPktHdr {
    sec: i32,
    usec: i32,
    caplen: u32,
    len: u32,
}

type FindAllFn = unsafe extern "C" fn(*mut *mut c_void, *mut u8) -> i32;
type FreeAllFn = unsafe extern "C" fn(*mut c_void);
type OpenLiveFn = unsafe extern "C" fn(*const u8, i32, i32, i32, *mut u8) -> *mut c_void;
type CloseFn = unsafe extern "C" fn(*mut c_void);
type DatalinkFn = unsafe extern "C" fn(*mut c_void) -> i32;
type SetDatalinkFn = unsafe extern "C" fn(*mut c_void, i32) -> i32;
type SetNonblockFn = unsafe extern "C" fn(*mut c_void, i32, *mut u8) -> i32;
type SetMintocopyFn = unsafe extern "C" fn(*mut c_void, i32) -> i32;
type SetDirectionFn = unsafe extern "C" fn(*mut c_void, i32) -> i32;
type SendFn = unsafe extern "C" fn(*mut c_void, *const u8, i32) -> i32;
type NextFn = unsafe extern "C" fn(*mut c_void, *mut *mut c_void, *mut *const u8) -> i32;
type GetErrFn = unsafe extern "C" fn(*mut c_void) -> *const u8;
type GetEventFn = unsafe extern "C" fn(*mut c_void) -> *mut c_void;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
}

struct Api {
    find_all: FindAllFn,
    free_all: FreeAllFn,
    open_live: OpenLiveFn,
    close: CloseFn,
    datalink: DatalinkFn,
    set_datalink: Option<SetDatalinkFn>,
    set_nonblock: SetNonblockFn,
    set_mintocopy: SetMintocopyFn,
    set_direction: Option<SetDirectionFn>,
    send_packet: SendFn,
    next_ex: NextFn,
    get_err: GetErrFn,
    get_event: Option<GetEventFn>,
}

pub(super) struct Pipe {
    module: *mut c_void,
    api: Api,
    capture: *mut c_void,
    /* 这块无线网卡不支持 pcap_setdirection。本机抓包会把刚发出的帧再交回来，按整帧相等扣掉一份。 */
    suppress_tx: bool,
    echo: VecDeque<Vec<u8>>,
}

unsafe impl Send for Pipe {}

impl Drop for Pipe {
    fn drop(&mut self) {
        if !self.capture.is_null() {
            unsafe { (self.api.close)(self.capture) };
            self.capture = ptr::null_mut();
        }
        if !self.module.is_null() {
            unsafe { FreeLibrary(self.module) };
            self.module = ptr::null_mut();
        }
    }
}

impl Pipe {
    pub(super) fn open(guid: &Guid) -> Result<Self, String> {
        let module = load_wpcap()?;
        let api = match load_api(module) {
            Ok(api) => api,
            Err(error) => {
                unsafe { FreeLibrary(module) };
                return Err(error);
            }
        };
        match open_capture(&api, guid) {
            Ok((capture, suppress_tx)) => Ok(Self {
                module,
                api,
                capture,
                suppress_tx,
                echo: VecDeque::new(),
            }),
            Err(error) => {
                unsafe { FreeLibrary(module) };
                Err(error)
            }
        }
    }

    pub(super) fn send(&mut self, frame: &[u8]) -> Result<(), String> {
        /* 调用方的字节原样交给驱动。源地址不对时由 pcap_sendpacket 返回失败，这里不改 MAC。 */
        if frame.len() > i32::MAX as usize {
            return Err("pcap_sendpacket: frame is too long".to_string());
        }
        let rc = unsafe { (self.api.send_packet)(self.capture, frame.as_ptr(), frame.len() as i32) };
        if rc != 0 {
            return Err(format!("pcap_sendpacket: {}", self.last_error()));
        }
        if self.suppress_tx && frame.len() <= SNAPLEN as usize {
            if self.echo.len() >= ECHO_LIMIT {
                self.echo.pop_front();
            }
            self.echo.push_back(frame.to_vec());
        }
        Ok(())
    }

    pub(super) fn recv(&mut self) -> Result<Option<Vec<u8>>, String> {
        for _ in 0..RECV_LIMIT {
            let mut header = ptr::null_mut();
            let mut data = ptr::null();
            let rc = unsafe { (self.api.next_ex)(self.capture, &mut header, &mut data) };
            if rc == 0 || rc == -2 {
                return Ok(None);
            }
            if rc != 1 {
                return Err(format!("pcap_next_ex: {}", self.last_error()));
            }
            if header.is_null() || data.is_null() {
                return Err("pcap_next_ex returned no packet buffer".to_string());
            }
            let parsed = unsafe { ptr::read_unaligned(header.cast::<PcapPktHdr>()) };
            if parsed.caplen == 0 {
                continue;
            }
            if parsed.caplen > SNAPLEN || parsed.caplen > parsed.len {
                return Err(format!(
                    "pcap_next_ex: header length {} / {} is unusable",
                    parsed.caplen, parsed.len
                ));
            }
            let bytes = unsafe { std::slice::from_raw_parts(data, parsed.caplen as usize) };
            if self.suppress_tx && consume_sent_echo(&mut self.echo, bytes) {
                continue;
            }
            return Ok(Some(bytes.to_vec()));
        }
        Ok(None)
    }

    pub(super) fn wait(&mut self, timeout: Duration) -> Result<bool, String> {
        if let Some(get_event) = self.api.get_event {
            let event = unsafe { get_event(self.capture) };
            if !event.is_null() {
                let milliseconds = timeout.as_millis().min(u32::MAX as u128) as u32;
                let code = unsafe { WaitForSingleObject(event, milliseconds) };
                if code == 0 {
                    return Ok(true);
                }
                if code == 0x102 {
                    return Ok(false);
                }
                return Err(format!("WaitForSingleObject on Npcap event returned {code}"));
            }
        }
        if !timeout.is_zero() {
            std::thread::sleep(timeout);
        }
        Ok(false)
    }

    fn last_error(&self) -> String {
        let text = unsafe { (self.api.get_err)(self.capture) };
        if text.is_null() {
            return "unknown".to_string();
        }
        let owned = unsafe { CStr::from_ptr(text.cast()) }.to_string_lossy().trim().to_string();
        if owned.is_empty() {
            "unknown".to_string()
        } else {
            owned
        }
    }
}

fn load_wpcap() -> Result<*mut c_void, String> {
    let mut buffer = [0u16; 260];
    let length = unsafe { GetSystemDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) };
    if length == 0 || length as usize >= buffer.len() {
        let code = io::Error::last_os_error().raw_os_error().unwrap_or(0) as u32;
        return Err(data_plane_error(&format!(
            "GetSystemDirectoryW failed: {}",
            win32_message(code)
        )));
    }
    let system = String::from_utf16_lossy(&buffer[..length as usize]);
    let primary = Path::new(&system).join("Npcap").join("wpcap.dll");
    let secondary = Path::new(&system).join("wpcap.dll");
    let dll = if primary.is_file() {
        primary
    } else if secondary.is_file() {
        secondary
    } else {
        return Err(data_plane_error(
            "Npcap is not installed: System32\\Npcap\\wpcap.dll is missing",
        ));
    };
    let Some(directory) = dll.parent() else {
        return Err(data_plane_error("Npcap directory is missing"));
    };
    /* 依赖的 Packet.dll 放在 Npcap 目录。加载期间把搜索目录指过去，加载完立刻恢复。 */
    let directory_wide = wide(directory);
    let dll_wide = wide(&dll);
    unsafe { SetDllDirectoryW(directory_wide.as_ptr()) };
    let module = unsafe { LoadLibraryW(dll_wide.as_ptr()) };
    let code = io::Error::last_os_error().raw_os_error().unwrap_or(0) as u32;
    unsafe { SetDllDirectoryW(ptr::null()) };
    if module.is_null() {
        return Err(data_plane_error(&format!(
            "LoadLibraryW wpcap.dll failed: {}",
            win32_message(code)
        )));
    }
    Ok(module)
}

fn load_api(module: *mut c_void) -> Result<Api, String> {
    Ok(Api {
        find_all: symbol(module, b"pcap_findalldevs\0")?,
        free_all: symbol(module, b"pcap_freealldevs\0")?,
        open_live: symbol(module, b"pcap_open_live\0")?,
        close: symbol(module, b"pcap_close\0")?,
        datalink: symbol(module, b"pcap_datalink\0")?,
        set_datalink: symbol_opt(module, b"pcap_set_datalink\0"),
        set_nonblock: symbol(module, b"pcap_setnonblock\0")?,
        set_mintocopy: symbol(module, b"pcap_setmintocopy\0")?,
        set_direction: symbol_opt(module, b"pcap_setdirection\0"),
        send_packet: symbol(module, b"pcap_sendpacket\0")?,
        next_ex: symbol(module, b"pcap_next_ex\0")?,
        get_err: symbol(module, b"pcap_geterr\0")?,
        get_event: symbol_opt(module, b"pcap_getevent\0"),
    })
}

fn open_capture(api: &Api, guid: &Guid) -> Result<(*mut c_void, bool), String> {
    let names = device_names(api)?;
    let Some(name) = names.into_iter().find(|item| device_matches(item, guid)) else {
        return Err(data_plane_error(&format!(
            "pcap_findalldevs has no Npcap device for wireless interface {}",
            guid_text(guid)
        )));
    };
    let c_name = CString::new(name.clone()).map_err(|_| {
        data_plane_error("pcap_open_live: Npcap device name is invalid")
    })?;
    let shown = String::from_utf8_lossy(&name);
    let mut err = [0u8; ERRBUF];
    let capture = unsafe {
        (api.open_live)(c_name.as_ptr().cast(), SNAPLEN as i32, 0, 1, err.as_mut_ptr())
    };
    if capture.is_null() {
        return Err(data_plane_error(&format!(
            "pcap_open_live {shown}: {}",
            err_text(&err)
        )));
    }
    let mut kind = unsafe { (api.datalink)(capture) };
    if kind != DLT_EN10MB {
        if let Some(set) = api.set_datalink {
            if unsafe { set(capture, DLT_EN10MB) } == 0 {
                kind = unsafe { (api.datalink)(capture) };
            }
        }
    }
    if kind != DLT_EN10MB {
        unsafe { (api.close)(capture) };
        return Err(data_plane_error(&format!(
            "pcap_datalink returned {kind}; raw Ethernet requires DLT_EN10MB (1)"
        )));
    }
    err = [0u8; ERRBUF];
    if unsafe { (api.set_nonblock)(capture, 1, err.as_mut_ptr()) } != 0 {
        let text = err_text(&err);
        unsafe { (api.close)(capture) };
        return Err(data_plane_error(&format!("pcap_setnonblock: {text}")));
    }
    /* 默认要攒够一大块才把帧交上来。设成 0，单帧也能被非阻塞读到。 */
    if unsafe { (api.set_mintocopy)(capture, 0) } != 0 {
        let text = last_error(api, capture);
        unsafe { (api.close)(capture) };
        return Err(data_plane_error(&format!("pcap_setmintocopy: {text}")));
    }
    let mut suppress_tx = true;
    if let Some(set) = api.set_direction {
        if unsafe { set(capture, PCAP_D_IN) } == 0 {
            suppress_tx = false;
        }
    }
    eprintln!("radio: Npcap ethernet {shown}");
    Ok((capture, suppress_tx))
}

fn device_names(api: &Api) -> Result<Vec<Vec<u8>>, String> {
    let mut all = ptr::null_mut();
    let mut err = [0u8; ERRBUF];
    let rc = unsafe { (api.find_all)(&mut all, err.as_mut_ptr()) };
    if rc != 0 {
        let text = err_text(&err);
        if !all.is_null() {
            unsafe { (api.free_all)(all) };
        }
        return Err(data_plane_error(&format!("pcap_findalldevs: {text}")));
    }
    let mut names = Vec::new();
    let mut cursor = all;
    let mut seen = 0usize;
    while !cursor.is_null() {
        seen += 1;
        if seen > DEVICE_LIMIT {
            unsafe { (api.free_all)(all) };
            return Err(data_plane_error(
                "pcap_findalldevs returned an unusable device list",
            ));
        }
        /* x64 上 pcap_if 的 name 在偏移 8，next 在偏移 0。描述文字不参与选择。 */
        let name_ptr = unsafe { ptr::read_unaligned(cursor.cast::<u8>().add(8).cast::<*const u8>()) };
        let next = unsafe { ptr::read_unaligned(cursor.cast::<*mut c_void>()) };
        if !name_ptr.is_null() {
            let bytes = unsafe { CStr::from_ptr(name_ptr.cast()) }.to_bytes();
            names.push(bytes.to_vec());
        }
        cursor = next;
    }
    if !all.is_null() {
        unsafe { (api.free_all)(all) };
    }
    Ok(names)
}

fn device_matches(name: &[u8], guid: &Guid) -> bool {
    let lower: Vec<u8> = name.iter().map(|byte| byte.to_ascii_lowercase()).collect();
    let needle = guid_text(guid).into_bytes();
    contains_window(&lower, b"npf_") && contains_window(&lower, &needle)
}

fn contains_window(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && haystack.windows(needle.len()).any(|window| window == needle)
}

fn consume_sent_echo(echo: &mut VecDeque<Vec<u8>>, frame: &[u8]) -> bool {
    let Some(index) = echo.iter().position(|item| item.as_slice() == frame) else {
        return false;
    };
    echo.remove(index);
    true
}

fn symbol<T>(module: *mut c_void, name: &[u8]) -> Result<T, String> {
    let found = unsafe { GetProcAddress(module, name.as_ptr()) };
    if found.is_null() {
        let label = String::from_utf8_lossy(name).trim_end_matches('\0').to_string();
        return Err(data_plane_error(&format!("wpcap.dll is missing {label}")));
    }
    Ok(unsafe { mem::transmute_copy(&found) })
}

fn symbol_opt<T>(module: *mut c_void, name: &[u8]) -> Option<T> {
    let found = unsafe { GetProcAddress(module, name.as_ptr()) };
    if found.is_null() {
        None
    } else {
        Some(unsafe { mem::transmute_copy(&found) })
    }
}

fn last_error(api: &Api, capture: *mut c_void) -> String {
    let text = unsafe { (api.get_err)(capture) };
    if text.is_null() {
        return "unknown".to_string();
    }
    let owned = unsafe { CStr::from_ptr(text.cast()) }.to_string_lossy().trim().to_string();
    if owned.is_empty() {
        "unknown".to_string()
    } else {
        owned
    }
}

fn err_text(buf: &[u8]) -> String {
    let end = buf.iter().position(|byte| *byte == 0).unwrap_or(buf.len());
    let text = String::from_utf8_lossy(&buf[..end]).trim().to_string();
    if text.is_empty() {
        "unknown".to_string()
    } else {
        text
    }
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
}

#[cfg(test)]
mod tests {
    use super::super::Guid;
    use super::{consume_sent_echo, device_matches, PcapPktHdr};
    use std::collections::VecDeque;
    use std::mem::{offset_of, size_of};

    fn sample() -> Guid {
        Guid {
            data1: 0xaabbccdd,
            data2: 0xeeff,
            data3: 0x0011,
            data4: [0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99],
        }
    }

    #[test]
    fn device_name_matches_the_npcap_guid_only() {
        let guid = sample();
        assert!(device_matches(br"\Device\NPF_{AABBCCDD-EEFF-0011-2233-445566778899}", &guid));
        assert!(device_matches(br"\Device\NPF_{aabbccdd-eeff-0011-2233-445566778899}", &guid));
        assert!(!device_matches(br"\Device\NPF_{AABBCCDD-EEFF-0011-2233-445566778898}", &guid));
        assert!(!device_matches(br"\Device\NPF_Loopback", &guid));
        assert!(!device_matches(br"\Device\WINTUN_{AABBCCDD-EEFF-0011-2233-445566778899}", &guid));
    }

    #[test]
    fn echo_queue_removes_one_identical_copy() {
        let frame = vec![0x11u8; 60];
        let mut echo = VecDeque::from([frame.clone(), frame.clone(), vec![0x22; 60]]);
        assert!(consume_sent_echo(&mut echo, &frame));
        assert_eq!(echo.len(), 2);
        assert!(consume_sent_echo(&mut echo, &frame));
        assert!(!consume_sent_echo(&mut echo, &frame));
        assert_eq!(echo.front().map(Vec::as_slice), Some(&[0x22u8; 60][..]));
    }

    #[test]
    fn packet_header_puts_lengths_after_two_longs() {
        assert_eq!(size_of::<PcapPktHdr>(), 16);
        assert_eq!(offset_of!(PcapPktHdr, caplen), 8);
        assert_eq!(offset_of!(PcapPktHdr, len), 12);
    }
}
