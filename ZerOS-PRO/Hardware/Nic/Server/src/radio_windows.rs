/* Windows 射频后端。扫描和连接走 wlanapi.dll，不链接网络栈。
   数据面在 ethernet_windows.rs：只通过已安装的 Npcap 按原样收发以太网帧。
   类型 1、2、3 不经过数据面。打不开 Npcap 时返回失败，不改用 IP 或 HTTP。
   结构布局用本机 mingw 对 wlanapi.h 的 sizeof/offsetof 核对过。 */

#[path = "ethernet_windows.rs"]
mod ethernet;

use std::ffi::c_void;
use std::mem::{self, size_of};
use std::ptr;
use std::sync::{Condvar, Mutex};
use std::time::Duration;

use crate::radio::{clamp_dbm, channel_from_khz, data_plane_error, Backend, Bss};

#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq)]
struct Guid {
    data1: u32,
    data2: u16,
    data3: u16,
    data4: [u8; 8],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Dot11Ssid {
    len: u32,
    bytes: [u8; 32],
}

#[repr(C)]
struct WlanRateSet {
    length: u32,
    rates: [u16; 126],
}

#[repr(C)]
struct WlanBssEntry {
    ssid: Dot11Ssid,
    phy_id: u32,
    bssid: [u8; 6],
    bss_type: u32,
    phy_type: u32,
    rssi: i32,
    link_quality: u32,
    in_reg_domain: u8,
    beacon_period: u16,
    timestamp: u64,
    host_timestamp: u64,
    capability: u16,
    center_freq: u32,
    rates: WlanRateSet,
    ie_offset: u32,
    ie_size: u32,
}

#[repr(C)]
struct WlanInterfaceInfo {
    guid: Guid,
    description: [u16; 256],
    state: u32,
}

#[repr(C)]
struct WlanAssociationAttributes {
    ssid: Dot11Ssid,
    bss_type: u32,
    bssid: [u8; 6],
    phy_type: u32,
    phy_index: u32,
    signal_quality: u32,
    rx_rate: u32,
    tx_rate: u32,
}

#[repr(C)]
struct WlanConnectionAttributes {
    state: u32,
    mode: u32,
    profile: [u16; 256],
    association: WlanAssociationAttributes,
}

#[repr(C)]
struct WlanConnectionParameters {
    mode: u32,
    profile: *const u16,
    ssid: *mut Dot11Ssid,
    bssid_list: *mut c_void,
    bss_type: u32,
    flags: u32,
}

#[repr(C)]
struct WlanNotificationData {
    source: u32,
    code: u32,
    guid: Guid,
    data_size: u32,
    data: *mut c_void,
}

#[repr(C)]
struct WlanConnectionNotification {
    mode: u32,
    profile: [u16; 256],
    ssid: Dot11Ssid,
    bss_type: u32,
    security: i32,
    reason: u32,
    flags: u32,
}

type OpenFn = unsafe extern "system" fn(u32, *mut c_void, *mut u32, *mut *mut c_void) -> u32;
type CloseFn = unsafe extern "system" fn(*mut c_void, *mut c_void) -> u32;
type EnumFn = unsafe extern "system" fn(*mut c_void, *mut c_void, *mut *mut c_void) -> u32;
type ScanFn = unsafe extern "system" fn(*mut c_void, *const Guid, *const Dot11Ssid, *const c_void, *mut c_void) -> u32;
type BssFn = unsafe extern "system" fn(*mut c_void, *const Guid, *const Dot11Ssid, u32, i32, *mut c_void, *mut *mut c_void) -> u32;
type ConnectFn = unsafe extern "system" fn(*mut c_void, *const Guid, *const WlanConnectionParameters, *mut c_void) -> u32;
type QueryFn = unsafe extern "system" fn(*mut c_void, *const Guid, u32, *mut c_void, *mut u32, *mut *mut c_void, *mut u32) -> u32;
type RegisterFn = unsafe extern "system" fn(*mut c_void, u32, i32, *mut c_void, *mut c_void, *mut c_void, *mut u32) -> u32;
type FreeFn = unsafe extern "system" fn(*mut c_void);
type ReasonFn = unsafe extern "system" fn(u32, u32, *mut u16, *mut c_void) -> u32;

struct Api {
    open: OpenFn,
    close: CloseFn,
    enum_if: EnumFn,
    scan: ScanFn,
    get_bss: BssFn,
    connect: ConnectFn,
    query: QueryFn,
    register: RegisterFn,
    free: FreeFn,
    reason: Option<ReasonFn>,
}

#[derive(Clone)]
struct Notice {
    generation: u64,
    code: u32,
    reason: u32,
}

struct WaitState {
    generation: Mutex<u64>,
    guid: Mutex<Guid>,
    notes: Mutex<Vec<Notice>>,
    cv: Condvar,
}

struct InterfaceSeen {
    guid: Guid,
    description: String,
    state: u32,
}

struct Association {
    ssid: Vec<u8>,
    bssid: [u8; 6],
}

pub struct WindowsRadio {
    module: *mut c_void,
    api: Option<Api>,
    handle: *mut c_void,
    guid: Guid,
    description: String,
    wait: Option<Box<WaitState>>,
    /* 关联完成之后才打开。里面只有 Npcap 的句柄和原样收发。 */
    pipe: Option<ethernet::Pipe>,
}

unsafe impl Send for WindowsRadio {}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn LoadLibraryW(name: *const u16) -> *mut c_void;
    fn GetProcAddress(module: *mut c_void, name: *const u8) -> *mut c_void;
    fn FreeLibrary(module: *mut c_void) -> i32;
    fn FormatMessageW(flags: u32, source: *const c_void, code: u32, lang: u32, buf: *mut u16, size: u32, args: *mut c_void) -> u32;
    fn GetSystemDirectoryW(buffer: *mut u16, size: u32) -> u32;
    fn SetDllDirectoryW(path: *const u16) -> i32;
}

impl Drop for WindowsRadio {
    fn drop(&mut self) {
        /* 先关掉 Npcap，再摘 wlan 回调。两边的句柄没有互相引用。 */
        self.pipe.take();
        unsafe {
            if !self.handle.is_null() {
                if let Some(api) = self.api.as_ref() {
                    /* 先摘掉回调，再关句柄，避免回调碰到已经释放的 WaitState。 */
                    (api.register)(
                        self.handle,
                        0,
                        1,
                        ptr::null_mut(),
                        ptr::null_mut(),
                        ptr::null_mut(),
                        ptr::null_mut(),
                    );
                    (api.close)(self.handle, ptr::null_mut());
                }
                self.handle = ptr::null_mut();
            }
            if !self.module.is_null() {
                FreeLibrary(self.module);
                self.module = ptr::null_mut();
            }
        }
    }
}

impl WindowsRadio {
    pub fn new() -> Self {
        Self {
            module: ptr::null_mut(),
            api: None,
            handle: ptr::null_mut(),
            guid: Guid {
                data1: 0,
                data2: 0,
                data3: 0,
                data4: [0; 8],
            },
            description: String::new(),
            wait: None,
            pipe: None,
        }
    }

    pub fn label(&self) -> &str {
        &self.description
    }

    fn load(&mut self) -> Result<(), String> {
        if self.api.is_some() {
            return Ok(());
        }
        if !self.module.is_null() {
            unsafe { FreeLibrary(self.module) };
            self.module = ptr::null_mut();
        }
        let name: Vec<u16> = "wlanapi.dll".encode_utf16().chain(std::iter::once(0)).collect();
        let module = unsafe { LoadLibraryW(name.as_ptr()) };
        if module.is_null() {
            return Err(format!(
                "wlanapi.dll did not load: {}",
                win32_message(std::io::Error::last_os_error().raw_os_error().unwrap_or(0) as u32)
            ));
        }
        let loaded = (|| {
            Ok(Api {
                open: load_symbol(module, b"WlanOpenHandle\0")?,
                close: load_symbol(module, b"WlanCloseHandle\0")?,
                enum_if: load_symbol(module, b"WlanEnumInterfaces\0")?,
                scan: load_symbol(module, b"WlanScan\0")?,
                get_bss: load_symbol(module, b"WlanGetNetworkBssList\0")?,
                connect: load_symbol(module, b"WlanConnect\0")?,
                query: load_symbol(module, b"WlanQueryInterface\0")?,
                register: load_symbol(module, b"WlanRegisterNotification\0")?,
                free: load_symbol(module, b"WlanFreeMemory\0")?,
                reason: load_symbol(module, b"WlanReasonCodeToString\0").ok(),
            })
        })();
        match loaded {
            Ok(api) => {
                self.module = module;
                self.api = Some(api);
                Ok(())
            }
            Err(error) => {
                unsafe { FreeLibrary(module) };
                Err(error)
            }
        }
    }

    fn api(&self) -> Result<&Api, String> {
        self.api.as_ref().ok_or_else(|| "wlanapi.dll is not loaded".to_string())
    }

    fn open_handle(&mut self) -> Result<(), String> {
        if !self.handle.is_null() {
            return Ok(());
        }
        let api = self.api()?;
        let mut version = 0u32;
        let mut handle = ptr::null_mut();
        let code = unsafe { (api.open)(2, ptr::null_mut(), &mut version, &mut handle) };
        if code != 0 || handle.is_null() {
            return Err(format!("WlanOpenHandle failed: {}", win32_message(code)));
        }
        self.handle = handle;
        Ok(())
    }

    pub fn select_interface(&mut self) -> Result<(), String> {
        /* 重新选择接口时关掉旧的数据面，避免帧送到上一块网卡。 */
        self.pipe = None;
        self.load()?;
        self.open_handle()?;
        let interfaces = self.interfaces()?;
        if interfaces.is_empty() {
            return Err("no wireless interface".to_string());
        }
        let chosen = interfaces.iter().find(|item| item.state == 1).unwrap_or(&interfaces[0]);
        self.guid = chosen.guid;
        self.description = if chosen.description.is_empty() {
            guid_text(&chosen.guid)
        } else {
            chosen.description.clone()
        };
        if self.wait.is_none() {
            self.wait = Some(Box::new(WaitState {
                generation: Mutex::new(0),
                guid: Mutex::new(self.guid),
                notes: Mutex::new(Vec::new()),
                cv: Condvar::new(),
            }));
        }
        if let Some(wait) = &self.wait {
            if let Ok(mut guid) = wait.guid.lock() {
                *guid = self.guid;
            }
        }
        self.register()?;
        eprintln!(
            "radio: selected {} ({} interfaces)",
            self.description,
            interfaces.len()
        );
        Ok(())
    }

    fn register(&mut self) -> Result<(), String> {
        let api = self.api()?;
        let context = match self.wait.as_ref() {
            Some(wait) => wait.as_ref() as *const WaitState as *mut c_void,
            None => return Err("radio wait state is missing".to_string()),
        };
        let callback = on_notify as *const () as *mut c_void;
        let code = unsafe { (api.register)(self.handle, 8, 1, callback, context, ptr::null_mut(), ptr::null_mut()) };
        if code != 0 {
            return Err(format!("WlanRegisterNotification failed: {}", win32_message(code)));
        }
        Ok(())
    }

    fn interfaces(&self) -> Result<Vec<InterfaceSeen>, String> {
        let api = self.api()?;
        let mut list = ptr::null_mut();
        let code = unsafe { (api.enum_if)(self.handle, ptr::null_mut(), &mut list) };
        if code != 0 {
            return Err(format!("WlanEnumInterfaces failed: {}", win32_message(code)));
        }
        if list.is_null() {
            return Err("WlanEnumInterfaces returned no list".to_string());
        }
        let count = unsafe { ptr::read_unaligned(list as *const u32) } as usize;
        if count > 64 {
            unsafe { (api.free)(list) };
            return Err(format!("interface list count {count} is unusable"));
        }
        let mut out = Vec::with_capacity(count);
        let stride = size_of::<WlanInterfaceInfo>();
        for index in 0..count {
            let info = unsafe {
                ptr::read_unaligned((list as *const u8).add(8 + index * stride) as *const WlanInterfaceInfo)
            };
            out.push(InterfaceSeen {
                guid: info.guid,
                description: utf16_lossy(&info.description),
                state: info.state,
            });
        }
        unsafe { (api.free)(list) };
        Ok(out)
    }

    fn arm(&self) -> u64 {
        let Some(wait) = &self.wait else {
            return 0;
        };
        let current = wait
            .generation
            .lock()
            .map(|mut generation| {
                *generation = generation.wrapping_add(1);
                *generation
            })
            .unwrap_or(0);
        if let Ok(mut notes) = wait.notes.lock() {
            notes.clear();
        }
        current
    }

    fn wait_codes(&self, generation: u64, codes: &[u32], timeout: Duration) -> Option<Notice> {
        let wait = self.wait.as_ref()?;
        let guard = wait.notes.lock().ok()?;
        let (guard, _) = wait
            .cv
            .wait_timeout_while(guard, timeout, |notes| {
                !notes.iter().any(|note| note.generation == generation && codes.contains(&note.code))
            })
            .ok()?;
        guard
            .iter()
            .rev()
            .find(|note| note.generation == generation && codes.contains(&note.code))
            .cloned()
    }

    pub fn scan_bss(&mut self) -> Result<Vec<Bss>, String> {
        if self.handle.is_null() {
            return Err("radio is not selected".to_string());
        }
        let generation = self.arm();
        let api = self.api()?;
        let code = unsafe { (api.scan)(self.handle, &self.guid, ptr::null(), ptr::null(), ptr::null_mut()) };
        if code != 0 {
            return Err(format!("WlanScan failed: {}", win32_message(code)));
        }
        match self.wait_codes(generation, &[7, 8], Duration::from_secs(12)) {
            Some(notice) if notice.code == 8 => Err(format!(
                "scan failed, reason {}: {}",
                notice.reason,
                self.reason_text(notice.reason)
            )),
            Some(_) => {
                let found = self.read_bss()?;
                eprintln!("radio: scan returned {} BSS", found.len());
                Ok(found)
            }
            None => Err("scan timed out".to_string()),
        }
    }

    fn read_bss(&self) -> Result<Vec<Bss>, String> {
        /* FALSE 和 TRUE 各取一次。两边都失败才算失败；重复的 BSSID 合并，不另造 SSID。 */
        let open = self.bss_query(0)?;
        let secure = self.bss_query(1)?;
        Ok(merge_bss(open, secure))
    }

    fn bss_query(&self, secure: i32) -> Result<Vec<Bss>, String> {
        let api = self.api()?;
        let mut list = ptr::null_mut();
        let code = unsafe { (api.get_bss)(self.handle, &self.guid, ptr::null(), 3, secure, ptr::null_mut(), &mut list) };
        if code != 0 {
            if !list.is_null() {
                unsafe { (api.free)(list) };
            }
            return Err(format!("WlanGetNetworkBssList failed: {}", win32_message(code)));
        }
        if list.is_null() {
            return Ok(Vec::new());
        }
        let total = unsafe { ptr::read_unaligned(list as *const u32) } as usize;
        if total < 8 || total > 8 * 1024 * 1024 {
            unsafe { (api.free)(list) };
            return Err(format!("BSS list size {total} is unusable"));
        }
        let bytes = unsafe { std::slice::from_raw_parts(list as *const u8, total).to_vec() };
        unsafe { (api.free)(list) };
        parse_bss_bytes(&bytes)
    }

    fn associated(&mut self) -> Result<Option<Association>, String> {
        if self.handle.is_null() {
            return Err("radio is not selected".to_string());
        }
        /* 通知注册之后，WlanQueryInterface 操作码 7 会停住。
           只读 netsh 里这一块网卡的段落。读不到 BSSID 或 SSID 就是未关联，不等待。 */
        interface_link_from_netsh(&self.guid)
    }

    pub fn connect_ssid(&mut self, ssid: &[u8]) -> Result<[u8; 6], String> {
        if ssid.is_empty() || ssid.len() > 32 {
            return Err("connect SSID length is invalid".to_string());
        }
        if self.handle.is_null() {
            return Err("radio is not selected".to_string());
        }
        let profile = self.connection_profile();
        let mut dot = Dot11Ssid {
            len: ssid.len() as u32,
            bytes: [0; 32],
        };
        dot.bytes[..ssid.len()].copy_from_slice(ssid);
        /* 先用主机已有的配置档。自动模式在这台系统上会返回 87，不能把它当成链路成功。 */
        let modes: &[(u32, *const u16)] = if profile.len() > 1 {
            &[(0, profile.as_ptr()), (4, ptr::null())]
        } else {
            &[(4, ptr::null())]
        };
        let api = self.api()?;
        let mut last = "WlanConnect was not called".to_string();
        for (mode, profile_name) in modes {
            let generation = self.arm();
            let params = WlanConnectionParameters {
                mode: *mode,
                profile: *profile_name,
                ssid: &mut dot,
                bssid_list: ptr::null_mut(),
                bss_type: 1,
                flags: 0,
            };
            let code = unsafe { (api.connect)(self.handle, &self.guid, &params, ptr::null_mut()) };
            let message = win32_message(code);
            eprintln!("radio: WlanConnect mode {mode} returned {code}: {message}");
            if code != 0 {
                last = format!("WlanConnect mode {mode} failed: {message}");
                continue;
            }
            /* 21 是重连过程中的断开，不是最终结果。只等完成、失败或超时后再看接口。 */
            return match self.wait_codes(generation, &[10, 11, 18], Duration::from_secs(20)) {
                Some(notice) if notice.code == 10 && notice.reason == 0 => self.confirm(ssid),
                Some(notice) => Err(format!(
                    "link failed, notification {}, reason {}: {}",
                    notice.code,
                    notice.reason,
                    self.reason_text(notice.reason)
                )),
                None => match self.confirm(ssid) {
                    Ok(bssid) => {
                        eprintln!("radio: connect notification timed out; the interface is associated to the requested SSID");
                        Ok(bssid)
                    }
                    Err(error) => Err(format!("connect timed out: {error}")),
                },
            };
        }
        Err(last)
    }

    fn connection_profile(&mut self) -> Vec<u16> {
        let Ok(Some(bytes)) = self.connection_bytes() else {
            return Vec::new();
        };
        if bytes.len() < 520 {
            return Vec::new();
        }
        let mut name = Vec::new();
        for index in 0..256 {
            let at = 8 + index * 2;
            let unit = u16::from_le_bytes([bytes[at], bytes[at + 1]]);
            if unit == 0 {
                break;
            }
            name.push(unit);
        }
        if name.is_empty() {
            Vec::new()
        } else {
            name.push(0);
            name
        }
    }

    fn connection_bytes(&mut self) -> Result<Option<Vec<u8>>, String> {
        if self.handle.is_null() {
            return Err("radio is not selected".to_string());
        }
        let api = self.api()?;
        let mut size = 0u32;
        let mut data = ptr::null_mut();
        let mut kind = 0u32;
        let code = unsafe {
            (api.query)(
                self.handle,
                &self.guid,
                7,
                ptr::null_mut(),
                &mut size,
                &mut data,
                &mut kind,
            )
        };
        if code != 0 {
            if code == 1168 || code == 5023 {
                return Ok(None);
            }
            return Err(format!("WlanQueryInterface failed: {}", win32_message(code)));
        }
        if data.is_null() || size < 566 {
            if !data.is_null() {
                unsafe { (api.free)(data) };
            }
            return Ok(None);
        }
        let bytes = unsafe { std::slice::from_raw_parts(data as *const u8, size as usize).to_vec() };
        unsafe { (api.free)(data) };
        Ok(Some(bytes))
    }

    fn confirm(&mut self, ssid: &[u8]) -> Result<[u8; 6], String> {
        match self.associated()? {
            Some(link) if link.ssid == ssid => Ok(link.bssid),
            Some(_) => Err("associated SSID does not match the connect command".to_string()),
            None => Err("interface is not associated".to_string()),
        }
    }

    fn reason_text(&self, reason: u32) -> String {
        let Some(api) = self.api.as_ref() else {
            return format!("{reason}");
        };
        let Some(function) = api.reason else {
            return format!("{reason}");
        };
        let mut buffer = [0u16; 512];
        let code = unsafe { function(reason, buffer.len() as u32, buffer.as_mut_ptr(), ptr::null_mut()) };
        if code != 0 {
            return format!("{reason}");
        }
        let text = utf16_lossy(&buffer);
        if text.is_empty() {
            format!("{reason}")
        } else {
            text
        }
    }

    pub fn data_plane(&mut self) -> Result<(), String> {
        if self.pipe.is_some() {
            return Ok(());
        }
        if self.handle.is_null() {
            return Err(data_plane_error("wireless interface is not selected"));
        }
        self.pipe = Some(ethernet::Pipe::open(&self.guid)?);
        Ok(())
    }
}

impl Backend for WindowsRadio {
    fn select(&mut self) -> Result<(), String> {
        self.select_interface()
    }

    fn scan(&mut self) -> Result<Vec<Bss>, String> {
        self.scan_bss()
    }

    fn connect(&mut self, ssid: &[u8]) -> Result<[u8; 6], String> {
        self.connect_ssid(ssid)
    }

    fn open_data(&mut self) -> Result<(), String> {
        self.data_plane()
    }

    fn send_ethernet(&mut self, frame: &[u8]) -> Result<(), String> {
        match self.pipe.as_mut() {
            Some(pipe) => pipe.send(frame),
            None => Err(data_plane_error("Npcap ethernet pipe is not open")),
        }
    }

    fn recv_ethernet(&mut self) -> Result<Option<Vec<u8>>, String> {
        match self.pipe.as_mut() {
            Some(pipe) => pipe.recv(),
            None => Err(data_plane_error("Npcap ethernet pipe is not open")),
        }
    }

    fn current_bssid(&mut self) -> Result<[u8; 6], String> {
        if self.handle.is_null() {
            return Err("radio is not selected".to_string());
        }
        /* 通知已经注册之后，WlanQueryInterface 会停住。
           这里只读当前接口的 BSSID，不扫描，也不去连接别的网络。 */
        bssid_from_netsh(&self.guid)
    }

    fn station_address(&mut self) -> Result<[u8; 6], String> {
        if self.handle.is_null() {
            return Err("radio is not selected".to_string());
        }
        station_mac(&self.guid)
    }

    fn wait_readable(&mut self, timeout: Duration) -> Result<bool, String> {
        match self.pipe.as_mut() {
            Some(pipe) => pipe.wait(timeout),
            None => Err(data_plane_error("Npcap ethernet pipe is not open")),
        }
    }
}

unsafe extern "system" fn on_notify(data: *mut WlanNotificationData, context: *mut c_void) {
    if data.is_null() || context.is_null() {
        return;
    }
    let data = &*data;
    if data.source != 8 || !matches!(data.code, 7 | 8 | 10 | 11 | 18 | 21) {
        return;
    }
    let wait = &*(context as *const WaitState);
    let guid = match wait.guid.lock() {
        Ok(guid) => *guid,
        Err(_) => return,
    };
    if data.guid != guid {
        return;
    }
    let generation = match wait.generation.lock() {
        Ok(generation) => *generation,
        Err(_) => return,
    };
    let mut reason = 0u32;
    if !data.data.is_null() && data.code == 8 && data.data_size >= 4 {
        reason = ptr::read_unaligned(data.data as *const u32);
    }
    if !data.data.is_null() && matches!(data.code, 10 | 11) && data.data_size >= 564 {
        reason = ptr::read_unaligned(data.data.cast::<u8>().add(560) as *const u32);
    }
    if let Ok(mut notes) = wait.notes.lock() {
        if notes.len() >= 64 {
            notes.remove(0);
        }
        notes.push(Notice {
            generation,
            code: data.code,
            reason,
        });
        wait.cv.notify_all();
    }
}

fn load_symbol<T>(module: *mut c_void, name: &[u8]) -> Result<T, String> {
    let ptr = unsafe { GetProcAddress(module, name.as_ptr()) };
    if ptr.is_null() {
        let label = String::from_utf8_lossy(name).trim_end_matches('\0').to_string();
        return Err(format!("wlanapi.dll is missing {label}"));
    }
    /* GetProcAddress 返回的就是这个 stdcall/x64 函数的地址。 */
    Ok(unsafe { mem::transmute_copy(&ptr) })
}

fn win32_message(code: u32) -> String {
    if code == 0 {
        return "0".to_string();
    }
    let mut buffer = [0u16; 512];
    let flags = 0x1000 | 0x200;
    let count = unsafe { FormatMessageW(flags, ptr::null(), code, 0, buffer.as_mut_ptr(), buffer.len() as u32, ptr::null_mut()) };
    let text = if count == 0 {
        String::new()
    } else {
        utf16_lossy(&buffer[..count as usize]).trim().to_string()
    };
    if text.is_empty() {
        format!("{code}")
    } else {
        format!("{code} {text}")
    }
}

fn utf16_lossy(words: &[u16]) -> String {
    let end = words.iter().position(|word| *word == 0).unwrap_or(words.len());
    String::from_utf16_lossy(&words[..end])
}

fn bssid_from_netsh(guid: &Guid) -> Result<[u8; 6], String> {
    match interface_link_from_netsh(guid)? {
        Some(link) => Ok(link.bssid),
        None => Err("interface is not associated".to_string()),
    }
}

/* 三秒内读不完就杀掉进程并当作未关联。不再调用会停住的 WlanQueryInterface。 */
fn interface_link_from_netsh(guid: &Guid) -> Result<Option<Association>, String> {
    use std::io::Read;
    use std::os::windows::process::CommandExt;
    use std::process::Stdio;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let mut child = std::process::Command::new("netsh")
        .args(["wlan", "show", "interfaces"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("netsh wlan show interfaces: {error}"))?;
    let started = std::time::Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() < Duration::from_secs(3) => {
                std::thread::sleep(Duration::from_millis(30));
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Ok(None);
            }
            Err(error) => return Err(format!("netsh wlan show interfaces: {error}")),
        }
    };
    if !status.success() {
        return Ok(None);
    }
    let mut stdout = Vec::new();
    if let Some(mut pipe) = child.stdout.take() {
        let _ = pipe.read_to_end(&mut stdout);
    }
    let text = String::from_utf8_lossy(&stdout);
    Ok(parse_interface_link(&text, guid))
}

#[cfg(test)]
fn parse_interface_bssid(text: &str, guid: &Guid) -> Result<[u8; 6], String> {
    match parse_interface_link(text, guid) {
        Some(link) => Ok(link.bssid),
        None => Err("interface is not associated".to_string()),
    }
}

fn parse_interface_link(text: &str, guid: &Guid) -> Option<Association> {
    let needle = guid_text(guid);
    let block = interface_blocks(text)
        .into_iter()
        .find(|item| item.to_ascii_lowercase().contains(&needle))?;
    let mut ssid = None;
    let mut bssid = None;
    let mut saw_state = false;
    let mut connected = false;
    for line in block.lines() {
        let Some((label, value)) = split_field(line) else {
            continue;
        };
        let label_lower = label.to_ascii_lowercase();
        if label_lower == "ssid" {
            let bytes = value.as_bytes();
            if bytes.is_empty() || bytes.len() > 32 {
                return None;
            }
            ssid = Some(bytes.to_vec());
        } else if label_lower.contains("bssid") {
            bssid = mac_in_text(value).or_else(|| mac_in_text(line));
        } else if label_lower == "state" || label == "状态" {
            saw_state = true;
            connected = is_connected(value);
        }
    }
    if saw_state && !connected {
        return None;
    }
    Some(Association {
        ssid: ssid?,
        bssid: bssid?,
    })
}

fn interface_blocks(text: &str) -> Vec<String> {
    let mut blocks = Vec::new();
    let mut current = String::new();
    for line in text.lines() {
        if line.trim().is_empty() {
            if !current.is_empty() {
                blocks.push(std::mem::take(&mut current));
            }
        } else {
            current.push_str(line);
            current.push('\n');
        }
    }
    if !current.is_empty() {
        blocks.push(current);
    }
    blocks
}

fn split_field(line: &str) -> Option<(&str, &str)> {
    let (label, value) = line.split_once(':')?;
    Some((label.trim(), value.trim()))
}

fn is_connected(value: &str) -> bool {
    let value = value.trim();
    value == "已连接" || value.eq_ignore_ascii_case("connected")
}

fn mac_in_text(line: &str) -> Option<[u8; 6]> {
    let chars: Vec<char> = line.chars().collect();
    if chars.len() < 17 {
        return None;
    }
    let mut index = 0;
    while index + 17 <= chars.len() {
        if let Some(mac) = mac_at(&chars[index..index + 17]) {
            return Some(mac);
        }
        index += 1;
    }
    None
}

fn mac_at(chars: &[char]) -> Option<[u8; 6]> {
    let mut mac = [0u8; 6];
    for octet in 0..6 {
        let at = octet * 3;
        let hi = hex_digit(chars[at])?;
        let lo = hex_digit(chars[at + 1])?;
        if octet < 5 && chars[at + 2] != ':' && chars[at + 2] != '-' {
            return None;
        }
        mac[octet] = (hi << 4) | lo;
    }
    if mac == [0u8; 6] {
        None
    } else {
        Some(mac)
    }
}

fn hex_digit(unit: char) -> Option<u8> {
    match unit {
        '0'..='9' => Some(unit as u8 - b'0'),
        'a'..='f' => Some(unit as u8 - b'a' + 10),
        'A'..='F' => Some(unit as u8 - b'A' + 10),
        _ => None,
    }
}

fn same_guid(name: &str, guid: &Guid) -> bool {
    let trimmed = name.trim().trim_matches(|unit| unit == '{' || unit == '}');
    trimmed.eq_ignore_ascii_case(&guid_text(guid))
}

/* IP_ADAPTER_ADDRESSES 在 x64 上的前 92 个八位组是固定的。
   物理地址在偏移 80，长度在偏移 88。只认长度正好是 6 的那一个，不改写。 */
fn read_ptr(bytes: &[u8]) -> usize {
    let mut raw = [0u8; 8];
    let count = bytes.len().min(raw.len());
    raw[..count].copy_from_slice(&bytes[..count]);
    usize::try_from(u64::from_le_bytes(raw)).unwrap_or(0)
}

fn mac_from_adapter_list(buffer: &[u8], guid: &Guid) -> Result<[u8; 6], String> {
    if size_of::<usize>() != 8 {
        return Err("station address lookup is implemented for 64-bit Windows".to_string());
    }
    if buffer.len() < 92 {
        return Err("adapter list is truncated".to_string());
    }
    let base = buffer.as_ptr() as usize;
    let end = base + buffer.len();
    let mut cursor = base;
    let mut guard = 0u32;
    while cursor != 0 && guard < 256 {
        guard += 1;
        if cursor < base || cursor + 92 > end {
            return Err("adapter list pointer is outside the buffer".to_string());
        }
        let offset = cursor - base;
        let name_ptr = read_ptr(&buffer[offset + 16..offset + 24]);
        let name = cstr_inside(buffer, name_ptr);
        if name.as_deref().is_some_and(|text| same_guid(text, guid)) {
            let phys_len = u32::from_le_bytes(buffer[offset + 88..offset + 92].try_into().unwrap_or([0; 4]));
            if phys_len != 6 {
                return Err(format!("station address length {phys_len} is not 6"));
            }
            let mut mac = [0u8; 6];
            mac.copy_from_slice(&buffer[offset + 80..offset + 86]);
            if mac == [0u8; 6] {
                return Err("station address is empty".to_string());
            }
            return Ok(mac);
        }
        cursor = read_ptr(&buffer[offset + 8..offset + 16]);
    }
    Err(format!("no adapter address for {}", guid_text(guid)))
}

fn cstr_inside(buffer: &[u8], ptr: usize) -> Option<String> {
    let base = buffer.as_ptr() as usize;
    let end = base + buffer.len();
    if ptr < base || ptr >= end {
        return None;
    }
    let start = ptr - base;
    let stop = buffer[start..].iter().position(|unit| *unit == 0).unwrap_or(buffer.len() - start);
    Some(String::from_utf8_lossy(&buffer[start..start + stop]).into_owned())
}

fn station_mac(guid: &Guid) -> Result<[u8; 6], String> {
    eprintln!("radio: reading station address {}", guid_text(guid));
    let name: Vec<u16> = "iphlpapi.dll".encode_utf16().chain(std::iter::once(0)).collect();
    let module = unsafe { LoadLibraryW(name.as_ptr()) };
    if module.is_null() {
        return Err(format!(
            "iphlpapi.dll did not load: {}",
            win32_message(std::io::Error::last_os_error().raw_os_error().unwrap_or(0) as u32)
        ));
    }
    let loaded: Result<GetAdaptersFn, String> = load_symbol(module, b"GetAdaptersAddresses\0");
    let function = match loaded {
        Ok(function) => function,
        Err(error) => {
            unsafe { FreeLibrary(module) };
            return Err(error);
        }
    };
    let mut size = 65536u32;
    let mut buffer = vec![0u8; size as usize];
    let mut code = unsafe { function(0, 0, ptr::null_mut(), buffer.as_mut_ptr(), &mut size) };
    if code == 111 {
        if size > 1024 * 1024 {
            unsafe { FreeLibrary(module) };
            return Err(format!("GetAdaptersAddresses asked for {size} bytes"));
        }
        buffer.resize(size as usize, 0);
        code = unsafe { function(0, 0, ptr::null_mut(), buffer.as_mut_ptr(), &mut size) };
    }
    unsafe { FreeLibrary(module) };
    if code != 0 {
        return Err(format!("GetAdaptersAddresses failed: {}", win32_message(code)));
    }
    mac_from_adapter_list(&buffer, guid)
}

type GetAdaptersFn = unsafe extern "system" fn(u32, u32, *mut c_void, *mut u8, *mut u32) -> u32;

fn guid_text(guid: &Guid) -> String {
    format!(
        "{:08x}-{:04x}-{:04x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        guid.data1,
        guid.data2,
        guid.data3,
        guid.data4[0],
        guid.data4[1],
        guid.data4[2],
        guid.data4[3],
        guid.data4[4],
        guid.data4[5],
        guid.data4[6],
        guid.data4[7]
    )
}

fn parse_bss_bytes(bytes: &[u8]) -> Result<Vec<Bss>, String> {
    if bytes.len() < 8 {
        return Err("BSS list is truncated".to_string());
    }
    let total = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    let count = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    if total < 8 || total > bytes.len() || count > 4096 {
        return Err(format!("BSS list count {count} size {total} is unusable"));
    }
    let entry_size = size_of::<WlanBssEntry>();
    let mut offset = 8usize;
    let mut out = Vec::new();
    for index in 0..count {
        if offset + entry_size > total {
            return Err(format!(
                "BSS entry was truncated: total={total} count={count} index={index} offset={offset} head={}",
                hex_prefix(bytes, 48)
            ));
        }
        let entry = unsafe { ptr::read_unaligned(bytes[offset..].as_ptr() as *const WlanBssEntry) };
        /* IE 紧跟在本条目后面时，偏移大约是结构大小。更大的偏移指向整张表末尾的 IE 池，条目本身仍是固定步长。 */
        let ie_off = entry.ie_offset as usize;
        let stride = if ie_off >= entry_size && ie_off <= entry_size + 512 {
            ie_off.saturating_add(entry.ie_size as usize).max(entry_size)
        } else {
            entry_size
        };
        if entry.ssid.len <= 32 && entry.bssid != [0u8; 6] {
            let len = entry.ssid.len as usize;
            out.push(Bss {
                bssid: entry.bssid,
                channel: channel_from_khz(entry.center_freq),
                rssi_dbm: clamp_dbm(entry.rssi),
                ssid: entry.ssid.bytes[..len].to_vec(),
            });
        }
        if index + 1 < count && offset.saturating_add(stride) + entry_size > total {
            return Err(format!(
                "BSS entry was truncated: total={total} count={count} index={index} offset={offset} stride={stride} ie_off={} ie_size={} ssid_len={} rssi={} freq={} bssid={} head={}",
                entry.ie_offset,
                entry.ie_size,
                entry.ssid.len,
                entry.rssi,
                entry.center_freq,
                hex_prefix(&entry.bssid, 6),
                hex_prefix(bytes, 48)
            ));
        }
        offset = offset.saturating_add(stride);
    }
    Ok(out)
}

fn hex_prefix(bytes: &[u8], limit: usize) -> String {
    bytes
        .iter()
        .take(limit)
        .map(|byte| format!("{byte:02x}"))
        .collect::<Vec<_>>()
        .join(" ")
}

fn merge_bss(mut base: Vec<Bss>, more: Vec<Bss>) -> Vec<Bss> {
    for bss in more {
        if let Some(found) = base
            .iter_mut()
            .find(|item| item.bssid == bss.bssid && item.ssid == bss.ssid && item.channel == bss.channel)
        {
            if bss.rssi_dbm > found.rssi_dbm {
                found.rssi_dbm = bss.rssi_dbm;
            }
        } else {
            base.push(bss);
        }
    }
    base
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::radio::{decode_scan, encode_link, encode_scan, Backend};

    #[test]
    fn wlan_layout_matches_the_system_header() {
        assert_eq!(size_of::<WlanRateSet>(), 256);
        assert_eq!(size_of::<WlanBssEntry>(), 360);
        assert_eq!(mem::offset_of!(WlanBssEntry, bssid), 40);
        assert_eq!(mem::offset_of!(WlanBssEntry, rssi), 56);
        assert_eq!(mem::offset_of!(WlanBssEntry, center_freq), 92);
        assert_eq!(mem::offset_of!(WlanBssEntry, ie_offset), 352);
        assert_eq!(mem::offset_of!(WlanBssEntry, ie_size), 356);
        assert_eq!(
            mem::offset_of!(WlanConnectionAttributes, association) + mem::offset_of!(WlanAssociationAttributes, bssid),
            560
        );
        assert_eq!(
            mem::offset_of!(WlanConnectionAttributes, association) + mem::offset_of!(WlanAssociationAttributes, ssid),
            520
        );
        assert_eq!(size_of::<WlanNotificationData>(), 40);
        assert_eq!(mem::offset_of!(WlanNotificationData, data), 32);
        assert_eq!(mem::offset_of!(WlanConnectionNotification, reason), 560);
        assert_eq!(size_of::<WlanConnectionParameters>(), 40);
        assert_eq!(size_of::<WlanInterfaceInfo>(), 532);
        assert_eq!(mem::offset_of!(WlanInterfaceInfo, state), 528);
    }

    fn put_entry(bytes: &mut Vec<u8>, ssid: &[u8], bssid: [u8; 6], rssi: i32, khz: u32, ie_size: u32) {
        let mut entry = unsafe { mem::zeroed::<WlanBssEntry>() };
        entry.ssid.len = ssid.len() as u32;
        entry.ssid.bytes[..ssid.len()].copy_from_slice(ssid);
        entry.bssid = bssid;
        entry.rssi = rssi;
        entry.center_freq = khz;
        entry.ie_offset = 360;
        entry.ie_size = ie_size;
        let raw = unsafe { std::slice::from_raw_parts(&entry as *const WlanBssEntry as *const u8, size_of::<WlanBssEntry>()) };
        bytes.extend_from_slice(raw);
        bytes.extend(std::iter::repeat(0).take(ie_size as usize));
    }

    #[test]
    fn parser_walks_variable_entries_and_skips_a_zero_bssid() {
        let mut body = Vec::new();
        put_entry(&mut body, b"lab", [0x10, 0x20, 0x30, 0x40, 0x50, 0x60], -40, 2_437_000, 5);
        put_entry(&mut body, b"a\xff", [1, 2, 3, 4, 5, 6], -70, 5_180_000, 0);
        put_entry(&mut body, b"nope", [0; 6], -20, 2_412_000, 0);
        let mut bytes = Vec::new();
        let total = (8 + body.len()) as u32;
        bytes.extend_from_slice(&total.to_le_bytes());
        bytes.extend_from_slice(&3u32.to_le_bytes());
        bytes.extend_from_slice(&body);
        let found = parse_bss_bytes(&bytes).unwrap();
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].ssid, b"lab");
        assert_eq!(found[0].channel, 6);
        assert_eq!(found[0].rssi_dbm, -40);
        assert_eq!(found[1].ssid, b"a\xff");
        assert_eq!(found[1].channel, 36);
        assert_eq!(found[1].rssi_dbm, -70);
    }

    #[test]
    fn adapter_list_reads_the_matching_station_address() {
        let guid = Guid {
            data1: 0xaabbccdd,
            data2: 0xeeff,
            data3: 0x0011,
            data4: [0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99],
        };
        let mut buffer = vec![0u8; 160];
        let mac = [0x40, 0xc7, 0x3c, 0x17, 0x9b, 0x43];
        buffer[80..86].copy_from_slice(&mac);
        buffer[88..92].copy_from_slice(&6u32.to_le_bytes());
        let name = b"{AABBCCDD-EEFF-0011-2233-445566778899}\0";
        buffer[96..96 + name.len()].copy_from_slice(name);
        let name_ptr = unsafe { buffer.as_ptr().add(96) } as u64;
        buffer[16..24].copy_from_slice(&name_ptr.to_le_bytes());
        assert_eq!(mac_from_adapter_list(&buffer, &guid).unwrap(), mac);

        let other = Guid { data1: 1, ..guid };
        assert!(mac_from_adapter_list(&buffer, &other).is_err());
    }

    #[test]
    fn netsh_block_returns_only_the_bssid_of_the_selected_guid() {
        let guid = Guid {
            data1: 0x57543798,
            data2: 0x521c,
            data3: 0x4fd0,
            data4: [0x8e, 0x3a, 0x03, 0x40, 0xba, 0x1b, 0xde, 0x02],
        };
        let text = "\
There is 1 interface on the system:\n\
\n\
    Name                        : WLAN\n\
    GUID                        : 57543798-521c-4fd0-8e3a-0340ba1bde02\n\
    Physical address            : 40:c7:3c:17:9b:43\n\
    State                       : connected\n\
    SSID                        : lab\n\
    AP BSSID                    : 82:5a:c4:59:a7:a8\n\
\n\
    GUID                        : 11111111-1111-1111-1111-111111111111\n\
    State                       : connected\n\
    SSID                        : bench\n\
    AP BSSID                    : 10:20:30:40:50:60\n\
\n\
    GUID                        : 22222222-2222-2222-2222-222222222222\n\
    State                       : disconnected\n\
    SSID                        : gone\n\
    AP BSSID                    : aa:bb:cc:dd:ee:ff\n\
";
        let link = parse_interface_link(text, &guid).unwrap();
        assert_eq!(link.bssid, [0x82, 0x5a, 0xc4, 0x59, 0xa7, 0xa8]);
        assert_eq!(link.ssid, b"lab");
        assert_eq!(
            parse_interface_bssid(text, &guid).unwrap(),
            [0x82, 0x5a, 0xc4, 0x59, 0xa7, 0xa8]
        );
        let other = Guid { data1: 0x11111111, data2: 0x1111, data3: 0x1111, data4: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11] };
        assert_eq!(parse_interface_link(text, &other).unwrap().ssid, b"bench");
        let down = Guid { data1: 0x22222222, data2: 0x2222, data3: 0x2222, data4: [0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22, 0x22] };
        assert!(parse_interface_link(text, &down).is_none());
        assert!(parse_interface_bssid(text, &down).is_err());
    }

    #[test]
    #[ignore = "reads the current association with netsh and does not connect"]
    fn host_associated_returns() {
        let mut radio = WindowsRadio::new();
        radio.select_interface().expect("select");
        println!("选择: 成功 {}", radio.label());
        match radio.associated().expect("associated") {
            Some(link) => println!(
                "关联前: BSSID={} SSID={}",
                mac(&link.bssid),
                show_ssid(&link.ssid)
            ),
            None => println!("关联前: 未关联"),
        }
    }

    #[test]
    #[ignore = "uses the host WLAN API"]
    fn host_radio_probe() {
        let mut radio = WindowsRadio::new();
        if let Err(error) = radio.select_interface() {
            println!("选择: 失败 {error}");
            return;
        }
        println!("选择: 成功 {}", radio.label());
        match radio.associated() {
            Ok(Some(link)) => println!(
                "关联前: BSSID={} SSID={}",
                mac(&link.bssid),
                show_ssid(&link.ssid)
            ),
            Ok(None) => println!("关联前: 未关联"),
            Err(error) => println!("关联前: 失败 {error}"),
        }
        let before = radio.associated().ok().flatten();
        match radio.scan_bss() {
            Ok(list) => {
                println!("扫描: {} 个 BSS", list.len());
                for (index, bss) in list.iter().enumerate() {
                    println!(
                        "  {index} BSSID={} 信道={} RSSI={}dBm SSID={}",
                        mac(&bss.bssid),
                        bss.channel,
                        bss.rssi_dbm,
                        show_ssid(&bss.ssid)
                    );
                }
                if let Some(frame) = list.first().and_then(encode_scan) {
                    println!("类型1帧: {}", hex(&frame));
                    println!("类型1解码: {:?}", decode_scan(&frame).map(|item| (mac(&item.bssid), item.channel, item.rssi_dbm, item.ssid)));
                }
                if !list.is_empty() && list.iter().all(|bss| bss.channel == 0) {
                    println!("扫描: 信道全是 0，频率没有落在标准信道上");
                }
            }
            Err(error) => println!("扫描: 失败 {error}"),
        }
        let target = before.as_ref().map(|link| link.ssid.clone());
        match target {
            Some(ssid) => {
                println!("连接目标: 当前关联 {}", show_ssid(&ssid));
                match radio.connect_ssid(&ssid) {
                    Ok(bssid) => {
                        println!("连接: 成功 BSSID={}", mac(&bssid));
                        if let Some(frame) = encode_link(bssid) {
                            println!("类型3帧: {} 长度={}", hex(&frame), frame.len());
                        }
                    }
                    Err(error) => println!("连接: 失败 {error}"),
                }
            }
            None => {
                println!("连接目标: 当前没有关联，调用一次不存在的 SSID");
                match radio.connect_ssid(b"zeros-radio-probe-absent") {
                    Ok(bssid) => println!("连接: 成功 BSSID={}（这不是预期的空结果）", mac(&bssid)),
                    Err(error) => println!("连接: 失败 {error}"),
                }
            }
        }
        match radio.associated() {
            Ok(Some(link)) => println!("关联后: BSSID={} SSID={}", mac(&link.bssid), show_ssid(&link.ssid)),
            Ok(None) => println!("关联后: 无"),
            Err(error) => println!("关联后: 失败 {error}"),
        }
        match radio.data_plane() {
            Ok(()) => println!("数据面: 已打开"),
            Err(error) => println!("数据面: {error}"),
        }
    }

    fn mac(bytes: &[u8; 6]) -> String {
        format!(
            "{:02x}:{:02x}:{:02x}:{:02x}:{:02x}:{:02x}",
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]
        )
    }

    fn show_ssid(ssid: &[u8]) -> String {
        format!("len={} {:?}", ssid.len(), String::from_utf8_lossy(ssid))
    }

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|byte| format!("{byte:02x}")).collect::<Vec<_>>().join(" ")
    }

    fn parse_mac_address(text: &str) -> Option<[u8; 6]> {
        let hex: String = text.chars().filter(|ch| ch.is_ascii_hexdigit()).collect();
        if hex.len() != 12 {
            return None;
        }
        let mut mac = [0u8; 6];
        for index in 0..6 {
            mac[index] = u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16).ok()?;
        }
        if mac == [0; 6] {
            None
        } else {
            Some(mac)
        }
    }

    fn parse_counter_pair(text: &str) -> Option<(u64, u64)> {
        let mut parts = text.split_whitespace();
        let packets = parts.next()?.parse().ok()?;
        let bytes = parts.next()?.parse().ok()?;
        if parts.next().is_some() {
            return None;
        }
        Some((packets, bytes))
    }

    #[test]
    fn mac_and_counter_parsers_ignore_the_separator() {
        assert_eq!(parse_mac_address("40-C7-3C-17-9B-43"), Some([0x40, 0xc7, 0x3c, 0x17, 0x9b, 0x43]));
        assert_eq!(parse_mac_address("\u{feff}02:00:5a:52:41:57"), Some([0x02, 0x00, 0x5a, 0x52, 0x41, 0x57]));
        assert_eq!(parse_mac_address("00-00-00-00-00-00"), None);
        assert_eq!(parse_counter_pair("73 6793"), Some((73, 6793)));
        assert_eq!(parse_counter_pair("73"), None);
    }

    struct StationSnap {
        mac: [u8; 6],
        broadcast_packets: u64,
        broadcast_bytes: u64,
    }

    fn powershell(script: &str) -> Result<String, String> {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let output = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|error| error.to_string())?;
        if !output.status.success() {
            return Err(format!(
                "powershell exited {}: {}",
                output.status,
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    }

    fn station_snap() -> Result<StationSnap, String> {
        let text = powershell(
            r#"
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$adapter = Get-NetAdapter | Where-Object { $_.Status -eq 'Up' -and $_.HardwareInterface -and $_.NdisPhysicalMedium -eq 9 } | Select-Object -First 1
if (-not $adapter) { Write-Error 'no associated wireless adapter'; exit 2 }
$stats = Get-NetAdapterStatistics -Name $adapter.Name
Write-Output $adapter.MacAddress
Write-Output ("{0} {1}" -f $stats.SentBroadcastPackets, $stats.SentBroadcastBytes)
"#,
        )?;
        let lines: Vec<&str> = text.lines().map(str::trim).filter(|line| !line.is_empty()).collect();
        if lines.len() < 2 {
            return Err(format!("wireless statistics were incomplete: {text}"));
        }
        let mac = parse_mac_address(lines[0]).ok_or_else(|| format!("wireless MAC was missing: {text}"))?;
        let (broadcast_packets, broadcast_bytes) =
            parse_counter_pair(lines[1]).ok_or_else(|| format!("wireless counters were missing: {text}"))?;
        Ok(StationSnap {
            mac,
            broadcast_packets,
            broadcast_bytes,
        })
    }

    fn station_counters() -> Result<(u64, u64), String> {
        let text = powershell(
            r#"
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$adapter = Get-NetAdapter | Where-Object { $_.Status -eq 'Up' -and $_.HardwareInterface -and $_.NdisPhysicalMedium -eq 9 } | Select-Object -First 1
if (-not $adapter) { Write-Error 'no associated wireless adapter'; exit 2 }
$stats = Get-NetAdapterStatistics -Name $adapter.Name
Write-Output ("{0} {1}" -f $stats.SentBroadcastPackets, $stats.SentBroadcastBytes)
"#,
        )?;
        let line = text.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or("");
        parse_counter_pair(line).ok_or_else(|| format!("wireless counters were missing: {text}"))
    }

    #[test]
    #[ignore = "opens Npcap on the host wireless adapter and sends one frame"]
    fn host_ethernet_send() {
        let before = station_snap().expect("wireless counters before send");
        let mut radio = WindowsRadio::new();
        radio.select_interface().expect("select wireless interface");
        radio.open_data().expect("open ethernet pipe");
        let mut frame = vec![0u8; 60];
        frame[..6].fill(0xff);
        frame[6..12].copy_from_slice(&before.mac);
        frame[12] = 0x88;
        frame[13] = 0xb5;
        frame[14..23].copy_from_slice(b"ZEROSRAW3");
        radio.send_ethernet(&frame).expect("pcap_sendpacket");
        let (packets, bytes) = station_counters().expect("wireless counters after send");
        println!(
            "host ethernet: pcap_sendpacket ok, broadcast packets {} -> {}, broadcast bytes {} -> {}",
            before.broadcast_packets, packets, before.broadcast_bytes, bytes
        );
        assert_eq!(
            (packets, bytes),
            (before.broadcast_packets + 1, before.broadcast_bytes + frame.len() as u64),
            "WLAN broadcast counters did not record this frame"
        );
        for _ in 0..64 {
            match radio.recv_ethernet().expect("pcap_next_ex") {
                Some(got) if got == frame => panic!("transmitted frame was delivered back as a receive"),
                Some(_) => {}
                None => break,
            }
        }
    }
}
