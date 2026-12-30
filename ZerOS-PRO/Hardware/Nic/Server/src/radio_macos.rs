/* macOS 射频后端。扫描和连接走 CoreWLAN。
   数据面只在 BPF 上搬以太网帧；打不开或头长度不可信时返回失败，不解析以太网类型。 */

use std::collections::VecDeque;
use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_void};
use std::ptr;

use crate::bpf;
use crate::radio::{clamp_dbm, data_plane_error, Backend, Bss};

#[cfg(target_pointer_width = "64")]
mod objc {
    use super::*;

    #[link(name = "objc")]
    unsafe extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_msgSend();
        fn objc_autoreleasePoolPush() -> *mut c_void;
        fn objc_autoreleasePoolPop(pool: *mut c_void);
    }

    #[link(name = "Foundation", kind = "framework")]
    unsafe extern "C" {}

    #[link(name = "CoreWLAN", kind = "framework")]
    unsafe extern "C" {}

    pub struct Pool(*mut c_void);

    impl Pool {
        pub fn new() -> Self {
            Self(unsafe { objc_autoreleasePoolPush() })
        }
    }

    impl Drop for Pool {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { objc_autoreleasePoolPop(self.0) };
            }
        }
    }

    pub fn class(name: &str) -> Result<*mut c_void, String> {
        let c_name = CString::new(name).map_err(|_| format!("{name} is not a C string"))?;
        let found = unsafe { objc_getClass(c_name.as_ptr()) };
        if found.is_null() {
            Err(format!("CoreWLAN class {name} is missing"))
        } else {
            Ok(found)
        }
    }

    pub fn sel(name: &str) -> Result<*mut c_void, String> {
        let c_name = CString::new(name).map_err(|_| format!("{name} is not a selector"))?;
        let found = unsafe { sel_registerName(c_name.as_ptr()) };
        if found.is_null() {
            Err(format!("selector {name} is missing"))
        } else {
            Ok(found)
        }
    }

    unsafe fn send<T>(function: unsafe extern "C" fn()) -> T {
        std::mem::transmute_copy(&function)
    }

    pub fn msg0(obj: *mut c_void, selector: *mut c_void) -> *mut c_void {
        type Fn = unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void;
        unsafe { send::<Fn>(objc_msgSend)(obj, selector) }
    }

    pub fn msg_scan(obj: *mut c_void, selector: *mut c_void, name: *mut c_void, error: *mut *mut c_void) -> *mut c_void {
        type Fn = unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void, *mut *mut c_void) -> *mut c_void;
        unsafe { send::<Fn>(objc_msgSend)(obj, selector, name, error) }
    }

    pub fn msg_data(obj: *mut c_void, selector: *mut c_void, bytes: *const u8, len: usize) -> *mut c_void {
        type Fn = unsafe extern "C" fn(*mut c_void, *mut c_void, *const u8, usize) -> *mut c_void;
        unsafe { send::<Fn>(objc_msgSend)(obj, selector, bytes, len) }
    }

    pub fn msg_idx(obj: *mut c_void, selector: *mut c_void, index: usize) -> *mut c_void {
        type Fn = unsafe extern "C" fn(*mut c_void, *mut c_void, usize) -> *mut c_void;
        unsafe { send::<Fn>(objc_msgSend)(obj, selector, index) }
    }

    pub fn msg_usize(obj: *mut c_void, selector: *mut c_void) -> usize {
        type Fn = unsafe extern "C" fn(*mut c_void, *mut c_void) -> usize;
        unsafe { send::<Fn>(objc_msgSend)(obj, selector) }
    }

    pub fn msg_isize(obj: *mut c_void, selector: *mut c_void) -> isize {
        type Fn = unsafe extern "C" fn(*mut c_void, *mut c_void) -> isize;
        unsafe { send::<Fn>(objc_msgSend)(obj, selector) }
    }

    pub fn msg_bool(obj: *mut c_void, selector: *mut c_void, network: *mut c_void, password: *mut c_void, error: *mut *mut c_void) -> i8 {
        type Fn = unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void, *mut c_void, *mut *mut c_void) -> i8;
        unsafe { send::<Fn>(objc_msgSend)(obj, selector, network, password, error) }
    }

    pub fn ns_string(value: *mut c_void) -> String {
        if value.is_null() {
            return String::new();
        }
        let Ok(selector) = sel("UTF8String") else {
            return String::new();
        };
        let bytes = msg0(value, selector) as *const c_char;
        if bytes.is_null() {
            return String::new();
        }
        unsafe { CStr::from_ptr(bytes).to_string_lossy().into_owned() }
    }

    pub fn error_text(error: *mut c_void) -> String {
        if error.is_null() {
            return "CoreWLAN failed".to_string();
        }
        let Ok(selector) = sel("localizedDescription") else {
            return "CoreWLAN failed".to_string();
        };
        let text = ns_string(msg0(error, selector));
        if text.is_empty() {
            "CoreWLAN failed".to_string()
        } else {
            text
        }
    }
}

#[cfg(target_pointer_width = "64")]
mod bpfio {
    use std::io;

    /* _IOW('B', 108, struct ifreq)，ifreq 32 字节。BIOCIMMEDIATE / BIOCSSEESENT / BIOCGBLEN 同理。 */
    const BIOCSETIF: u64 = 0x8020_426c;
    const BIOCIMMEDIATE: u64 = 0x8004_4270;
    const BIOCSSEESENT: u64 = 0x8004_4277;
    const BIOCGBLEN: u64 = 0x4004_4266;
    const O_RDWR: i32 = 0x2;
    const O_NONBLOCK: i32 = 0x4;

    #[repr(C)]
    struct PollFd {
        fd: i32,
        events: i16,
        revents: i16,
    }

    unsafe extern "C" {
        fn open(path: *const i8, flags: i32) -> i32;
        fn close(fd: i32) -> i32;
        fn read(fd: i32, buf: *mut u8, len: usize) -> isize;
        fn write(fd: i32, buf: *const u8, len: usize) -> isize;
        fn ioctl(fd: i32, request: u64, arg: *mut u8) -> i32;
        fn poll(fds: *mut PollFd, nfds: u32, timeout: i32) -> i32;
    }

    pub fn wait_readable(fd: i32, timeout: std::time::Duration) -> Result<bool, String> {
        if fd < 0 {
            return Err(data_plane_error("BPF is not open"));
        }
        let milliseconds = timeout.as_millis().min(i32::MAX as u128) as i32;
        let mut item = PollFd {
            fd,
            events: 1,
            revents: 0,
        };
        let code = unsafe { poll(&mut item, 1, milliseconds) };
        if code < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                return Ok(false);
            }
            return Err(format!("BPF poll: {error}"));
        }
        Ok(code > 0)
    }

    pub fn open_interface(name: &str) -> Result<(i32, usize), String> {
        if name.is_empty() || name.len() >= 16 {
            return Err(data_plane_error("CoreWLAN interface name does not fit ifreq"));
        }
        let mut fd = -1;
        let mut last = io::Error::from_raw_os_error(2);
        for index in 0..256 {
            let path = format!("/dev/bpf{index}\0");
            let opened = unsafe { open(path.as_ptr() as *const i8, O_RDWR | O_NONBLOCK) };
            if opened >= 0 {
                fd = opened;
                break;
            }
            last = io::Error::last_os_error();
            if last.raw_os_error() == Some(2) {
                break;
            }
        }
        if fd < 0 {
            return Err(data_plane_error(&format!("BPF open: {last}")));
        }
        let mut req = [0u8; 32];
        req[..name.len()].copy_from_slice(name.as_bytes());
        if unsafe { ioctl(fd, BIOCSETIF, req.as_mut_ptr()) } < 0 {
            let error = io::Error::last_os_error();
            unsafe { close(fd) };
            return Err(data_plane_error(&format!("BPF bind {name}: {error}")));
        }
        let mut immediate = 1u32;
        unsafe { ioctl(fd, BIOCIMMEDIATE, &mut immediate as *mut u32 as *mut u8) };
        let mut seesent = 0u32;
        unsafe { ioctl(fd, BIOCSSEESENT, &mut seesent as *mut u32 as *mut u8) };
        let mut blen = 0u32;
        if unsafe { ioctl(fd, BIOCGBLEN, &mut blen as *mut u32 as *mut u8) } < 0 || blen == 0 {
            blen = 4096;
        }
        Ok((fd, blen as usize))
    }

    pub fn close_fd(fd: i32) {
        if fd >= 0 {
            unsafe { close(fd) };
        }
    }

    pub fn read_buffer(fd: i32, buffer: &mut [u8]) -> Result<Option<usize>, String> {
        let size = unsafe { read(fd, buffer.as_mut_ptr(), buffer.len()) };
        if size < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::WouldBlock || error.kind() == io::ErrorKind::TimedOut {
                return Ok(None);
            }
            return Err(format!("BPF read: {error}"));
        }
        Ok(Some(size as usize))
    }

    pub fn write_frame(fd: i32, frame: &[u8]) -> Result<(), String> {
        let size = unsafe { write(fd, frame.as_ptr(), frame.len()) };
        if size < 0 {
            return Err(format!("BPF write: {}", io::Error::last_os_error()));
        }
        Ok(())
    }

    use crate::radio::data_plane_error;
}

#[cfg(target_pointer_width = "64")]
pub struct MacRadio {
    ifname: String,
    bpf: i32,
    buffer: Vec<u8>,
    pending: VecDeque<Vec<u8>>,
}

#[cfg(target_pointer_width = "64")]
impl Drop for MacRadio {
    fn drop(&mut self) {
        bpfio::close_fd(self.bpf);
        self.bpf = -1;
    }
}

#[cfg(target_pointer_width = "64")]
impl MacRadio {
    pub fn new() -> Self {
        Self {
            ifname: String::new(),
            bpf: -1,
            buffer: Vec::new(),
            pending: VecDeque::new(),
        }
    }

    fn interface(&self) -> Result<*mut c_void, String> {
        let client = objc::class("CWWiFiClient")?;
        let shared = objc::sel("sharedWiFiClient")?;
        let object = objc::msg0(client, shared);
        if object.is_null() {
            return Err("CoreWLAN has no Wi-Fi client".to_string());
        }
        let iface_sel = objc::sel("interface")?;
        let iface = objc::msg0(object, iface_sel);
        if iface.is_null() {
            return Err("CoreWLAN has no Wi-Fi interface".to_string());
        }
        Ok(iface)
    }

    fn remember_name(&mut self, iface: *mut c_void) -> Result<(), String> {
        let selector = objc::sel("interfaceName")?;
        let name = objc::ns_string(objc::msg0(iface, selector));
        if name.is_empty() {
            return Err("CoreWLAN interface has no name".to_string());
        }
        self.ifname = name;
        Ok(())
    }

    fn network_bss(network: *mut c_void) -> Result<Option<Bss>, String> {
        let ssid_sel = objc::sel("ssidData")?;
        let data = objc::msg0(network, ssid_sel);
        let ssid = if data.is_null() {
            Vec::new()
        } else {
            let len = objc::msg_usize(data, objc::sel("length")?);
            if len > 32 {
                return Ok(None);
            }
            let bytes = objc::msg0(data, objc::sel("bytes")?) as *const u8;
            if bytes.is_null() && len != 0 {
                return Ok(None);
            }
            if len == 0 {
                Vec::new()
            } else {
                unsafe { std::slice::from_raw_parts(bytes, len).to_vec() }
            }
        };
        let bssid = parse_mac(&objc::ns_string(objc::msg0(network, objc::sel("bssid")?)));
        let Some(bssid) = bssid else {
            return Ok(None);
        };
        let rssi = clamp_dbm(objc::msg_isize(network, objc::sel("rssiValue")?) as i32);
        let channel_obj = objc::msg0(network, objc::sel("wlanChannel")?);
        let channel = if channel_obj.is_null() {
            0
        } else {
            let number = objc::msg_isize(channel_obj, objc::sel("channelNumber")?);
            if (0..=255).contains(&number) {
                number as u8
            } else {
                0
            }
        };
        Ok(Some(Bss {
            bssid,
            channel,
            rssi_dbm: rssi,
            ssid,
        }))
    }
}

#[cfg(target_pointer_width = "64")]
fn parse_mac(text: &str) -> Option<[u8; 6]> {
    let parts: Vec<&str> = text.split(|ch| ch == ':' || ch == '-').collect();
    if parts.len() != 6 {
        return None;
    }
    let mut mac = [0u8; 6];
    for (index, part) in parts.iter().enumerate() {
        mac[index] = u8::from_str_radix(part, 16).ok()?;
    }
    if mac == [0u8; 6] {
        None
    } else {
        Some(mac)
    }
}

#[cfg(target_pointer_width = "64")]
impl Backend for MacRadio {
    fn select(&mut self) -> Result<(), String> {
        let _pool = objc::Pool::new();
        let iface = self.interface()?;
        self.remember_name(iface)?;
        eprintln!("radio: selected {}", self.ifname);
        Ok(())
    }

    fn scan(&mut self) -> Result<Vec<Bss>, String> {
        if self.ifname.is_empty() {
            self.select()?;
        }
        let _pool = objc::Pool::new();
        let iface = self.interface()?;
        let mut error = ptr::null_mut();
        let set = objc::msg_scan(iface, objc::sel("scanForNetworksWithName:error:")?, ptr::null_mut(), &mut error);
        if set.is_null() {
            return Err(format!("CoreWLAN scan failed: {}", objc::error_text(error)));
        }
        let array = objc::msg0(set, objc::sel("allObjects")?);
        if array.is_null() {
            return Err("CoreWLAN scan returned no list".to_string());
        }
        let count = objc::msg_usize(array, objc::sel("count")?);
        if count > 4096 {
            return Err(format!("CoreWLAN scan count {count} is unusable"));
        }
        let mut found = Vec::new();
        for index in 0..count {
            let network = objc::msg_idx(array, objc::sel("objectAtIndex:")?, index);
            if network.is_null() {
                continue;
            }
            if let Some(bss) = MacRadio::network_bss(network)? {
                found.push(bss);
            }
        }
        eprintln!("radio: scan returned {} BSS", found.len());
        Ok(found)
    }

    fn connect(&mut self, ssid: &[u8]) -> Result<[u8; 6], String> {
        if ssid.is_empty() || ssid.len() > 32 {
            return Err("connect SSID length is invalid".to_string());
        }
        if self.ifname.is_empty() {
            self.select()?;
        }
        let _pool = objc::Pool::new();
        let iface = self.interface()?;
        let data_class = objc::class("NSData")?;
        let data = objc::msg_data(data_class, objc::sel("dataWithBytes:length:")?, ssid.as_ptr(), ssid.len());
        if data.is_null() {
            return Err("CoreWLAN could not hold the SSID".to_string());
        }
        let mut error = ptr::null_mut();
        let set = objc::msg_scan(iface, objc::sel("scanForNetworksWithSSID:error:")?, data, &mut error);
        if set.is_null() {
            return Err(format!("CoreWLAN SSID scan failed: {}", objc::error_text(error)));
        }
        let array = objc::msg0(set, objc::sel("allObjects")?);
        let count = if array.is_null() {
            0
        } else {
            objc::msg_usize(array, objc::sel("count")?)
        };
        if count == 0 {
            return Err("SSID was not found".to_string());
        }
        let network = objc::msg_idx(array, objc::sel("objectAtIndex:")?, 0);
        if network.is_null() {
            return Err("SSID was not found".to_string());
        }
        error = ptr::null_mut();
        let ok = objc::msg_bool(
            iface,
            objc::sel("associateToNetwork:password:error:")?,
            network,
            ptr::null_mut(),
            &mut error,
        );
        if ok == 0 {
            return Err(format!("CoreWLAN associate failed: {}", objc::error_text(error)));
        }
        let bssid = parse_mac(&objc::ns_string(objc::msg0(iface, objc::sel("bssid")?)))
            .or(parse_mac(&objc::ns_string(objc::msg0(network, objc::sel("bssid")?))));
        bssid.ok_or_else(|| "CoreWLAN associate returned no BSSID".to_string())
    }

    fn open_data(&mut self) -> Result<(), String> {
        if self.bpf >= 0 {
            return Ok(());
        }
        if self.ifname.is_empty() {
            return Err(data_plane_error("CoreWLAN interface is not selected"));
        }
        let (fd, blen) = bpfio::open_interface(&self.ifname)?;
        self.bpf = fd;
        self.buffer = vec![0u8; blen];
        Ok(())
    }

    fn send_ethernet(&mut self, frame: &[u8]) -> Result<(), String> {
        if self.bpf < 0 {
            return Err(data_plane_error("BPF is not open"));
        }
        bpfio::write_frame(self.bpf, frame)
    }

    fn recv_ethernet(&mut self) -> Result<Option<Vec<u8>>, String> {
        if let Some(frame) = self.pending.pop_front() {
            return Ok(Some(frame));
        }
        if self.bpf < 0 {
            return Err(data_plane_error("BPF is not open"));
        }
        let Some(size) = bpfio::read_buffer(self.bpf, &mut self.buffer)? else {
            return Ok(None);
        };
        let frames = bpf::packets(&self.buffer[..size]).map_err(|error| data_plane_error(&error))?;
        self.pending.extend(frames);
        Ok(self.pending.pop_front())
    }

    fn current_bssid(&mut self) -> Result<[u8; 6], String> {
        if self.ifname.is_empty() {
            self.select()?;
        }
        let _pool = objc::Pool::new();
        let iface = self.interface()?;
        let text = objc::ns_string(objc::msg0(iface, objc::sel("bssid")?));
        parse_mac(&text).ok_or_else(|| "interface is not associated".to_string())
    }

    fn station_address(&mut self) -> Result<[u8; 6], String> {
        if self.ifname.is_empty() {
            self.select()?;
        }
        let _pool = objc::Pool::new();
        let iface = self.interface()?;
        let text = objc::ns_string(objc::msg0(iface, objc::sel("hardwareAddress")?));
        parse_mac(&text).ok_or_else(|| "station address is unavailable".to_string())
    }

    fn wait_readable(&mut self, timeout: std::time::Duration) -> Result<bool, String> {
        if !self.pending.is_empty() {
            return Ok(true);
        }
        bpfio::wait_readable(self.bpf, timeout)
    }
}

#[cfg(not(target_pointer_width = "64"))]
pub struct MacRadio;

#[cfg(not(target_pointer_width = "64"))]
impl MacRadio {
    pub fn new() -> Self {
        Self
    }
}

#[cfg(not(target_pointer_width = "64"))]
impl Backend for MacRadio {
    fn select(&mut self) -> Result<(), String> {
        Err("CoreWLAN backend is implemented for 64-bit macOS".to_string())
    }

    fn scan(&mut self) -> Result<Vec<Bss>, String> {
        Err("CoreWLAN backend is implemented for 64-bit macOS".to_string())
    }

    fn connect(&mut self, _ssid: &[u8]) -> Result<[u8; 6], String> {
        Err("CoreWLAN backend is implemented for 64-bit macOS".to_string())
    }

    fn open_data(&mut self) -> Result<(), String> {
        Err(data_plane_error("CoreWLAN backend is implemented for 64-bit macOS"))
    }

    fn send_ethernet(&mut self, _frame: &[u8]) -> Result<(), String> {
        Err(data_plane_error("CoreWLAN backend is implemented for 64-bit macOS"))
    }

    fn recv_ethernet(&mut self) -> Result<Option<Vec<u8>>, String> {
        Err(data_plane_error("CoreWLAN backend is implemented for 64-bit macOS"))
    }

    fn current_bssid(&mut self) -> Result<[u8; 6], String> {
        Err("interface is not associated".to_string())
    }

    fn station_address(&mut self) -> Result<[u8; 6], String> {
        Err("station address is unavailable".to_string())
    }

    fn wait_readable(&mut self, _timeout: std::time::Duration) -> Result<bool, String> {
        Err(data_plane_error("CoreWLAN backend is implemented for 64-bit macOS"))
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn mac_text_parses_six_octets() {
        #[cfg(target_pointer_width = "64")]
        {
            assert_eq!(super::parse_mac("aa:bb:cc:dd:ee:ff"), Some([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]));
            assert_eq!(super::parse_mac("00:00:00:00:00:00"), None);
            assert_eq!(super::parse_mac("zz:bb:cc:dd:ee:ff"), None);
        }
    }
}
