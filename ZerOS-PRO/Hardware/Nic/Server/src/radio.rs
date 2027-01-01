/* 主机无线射频。
   驱动用同一套帧，不按操作系统分支：
   类型 1 扫描指示，类型 2 连接命令，类型 3 链路打开，类型 4 本机以太网地址，之后才是原始以太网帧。
   类型 2 留在本机，不送上网。类型 3 只有 BSSID，不写 IPv4、网关或 DNS。
   类型 4 在链路打开并且数据面就绪之后放进接收队列：u16 小端的 4，随后 6 个八位组是这块网卡自己的以太网地址。
   它不是以太网帧，不交给发送路径，也不改写调用方稍后发出的源地址。
   不解析 ARP、ICMP、DHCP、TCP、HTTP，也不代答。 */

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

pub const KIND: u8 = 3;
const QUEUE_MAX: usize = 256;
const SSID_MAX: usize = 32;
const SCAN_INDICATION: u16 = 1;
const CONNECT_COMMAND: u16 = 2;
const LINK_INDICATION: u16 = 3;
const STATION_INDICATION: u16 = 4;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Bss {
    pub bssid: [u8; 6],
    pub channel: u8,
    pub rssi_dbm: i8,
    pub ssid: Vec<u8>,
}

pub trait Backend: Send {
    fn select(&mut self) -> Result<(), String>;
    fn scan(&mut self) -> Result<Vec<Bss>, String>;
    fn connect(&mut self, ssid: &[u8]) -> Result<[u8; 6], String>;
    fn open_data(&mut self) -> Result<(), String>;
    fn send_ethernet(&mut self, frame: &[u8]) -> Result<(), String>;
    fn recv_ethernet(&mut self) -> Result<Option<Vec<u8>>, String>;
    /* 已经关联着的 BSSID。不扫描，也不去连接别的网络。 */
    fn current_bssid(&mut self) -> Result<[u8; 6], String>;
    /* 这块网卡自己的以太网地址。读不到就失败，不编一个地址。 */
    fn station_address(&mut self) -> Result<[u8; 6], String>;
    /* 等数据面下一帧可读或超时。没有事件句柄的后端睡满 timeout 再返回 false。 */
    fn wait_readable(&mut self, timeout: Duration) -> Result<bool, String> {
        std::thread::sleep(timeout);
        Ok(false)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Command {
    Select,
    Scan,
    Link,
}

#[derive(Debug)]
pub enum RadioError {
    BadArg(String),
    Failed(String),
}

impl RadioError {
    pub fn text(&self) -> &str {
        match self {
            Self::BadArg(text) | Self::Failed(text) => text,
        }
    }

    pub fn status(&self) -> u8 {
        match self {
            Self::BadArg(_) => 7,
            Self::Failed(_) => 5,
        }
    }
}

impl std::fmt::Display for RadioError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.text())
    }
}

pub fn command(text: &str) -> Option<Command> {
    match text.trim().to_ascii_lowercase().as_str() {
        "radio" => Some(Command::Select),
        "radio:scan" => Some(Command::Scan),
        "radio:link" => Some(Command::Link),
        _ => None,
    }
}

pub fn data_plane_error(detail: &str) -> String {
    format!("raw ethernet is unavailable: {detail}")
}

pub fn log_failure(text: &str) {
    if text.starts_with("raw ethernet is unavailable") {
        static ONCE: AtomicBool = AtomicBool::new(false);
        if ONCE.swap(true, Ordering::Relaxed) {
            return;
        }
    }
    eprintln!("radio: {text}");
}

pub fn clamp_dbm(value: i32) -> i8 {
    value.clamp(-128, 127) as i8
}

/* 频率对不上标准信道时返回 0。0 表示主机没给出可换算的信道，不是编出来的 1。 */
pub fn channel_from_mhz(mhz: u32) -> u8 {
    if mhz == 2484 {
        return 14;
    }
    if (2412..=2472).contains(&mhz) && (mhz - 2412) % 5 == 0 {
        return (1 + (mhz - 2412) / 5) as u8;
    }
    if (5160..=5885).contains(&mhz) && mhz >= 5000 && (mhz - 5000) % 5 == 0 {
        let channel = (mhz - 5000) / 5;
        if (1..=255).contains(&channel) {
            return channel as u8;
        }
    }
    if (5955..=7115).contains(&mhz) && (mhz - 5955) % 5 == 0 {
        let channel = (mhz - 5955) / 5 + 1;
        if (1..=255).contains(&channel) {
            return channel as u8;
        }
    }
    0
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn channel_from_khz(khz: u32) -> u8 {
    if khz % 1000 != 0 {
        return 0;
    }
    channel_from_mhz(khz / 1000)
}

/* 只认元素 0。截断或超过 32 个八位组时返回 None，调用方丢掉这一条，不截断 SSID。 */
pub fn ssid_from_ies(ie: &[u8]) -> Option<Vec<u8>> {
    let mut index = 0;
    while index + 2 <= ie.len() {
        let id = ie[index];
        let len = ie[index + 1] as usize;
        index += 2;
        if index + len > ie.len() {
            return None;
        }
        if id == 0 {
            if len > SSID_MAX {
                return None;
            }
            return Some(ie[index..index + len].to_vec());
        }
        index += len;
    }
    None
}

pub fn encode_scan(bss: &Bss) -> Option<Vec<u8>> {
    if bss.ssid.len() > 255 || bss.bssid == [0u8; 6] {
        return None;
    }
    let mut frame = Vec::with_capacity(11 + bss.ssid.len());
    frame.extend_from_slice(&SCAN_INDICATION.to_le_bytes());
    frame.extend_from_slice(&bss.bssid);
    frame.push(bss.channel);
    frame.push(bss.rssi_dbm as u8);
    frame.push(bss.ssid.len() as u8);
    frame.extend_from_slice(&bss.ssid);
    Some(frame)
}

pub fn encode_link(bssid: [u8; 6]) -> Option<Vec<u8>> {
    if bssid == [0u8; 6] {
        return None;
    }
    let mut frame = Vec::with_capacity(8);
    frame.extend_from_slice(&LINK_INDICATION.to_le_bytes());
    frame.extend_from_slice(&bssid);
    Some(frame)
}

/* 类型 4 固定 8 个八位组。全 0 不是这块网卡的地址，不编这一帧。 */
pub fn encode_station(mac: [u8; 6]) -> Option<Vec<u8>> {
    if mac == [0u8; 6] {
        return None;
    }
    let mut frame = Vec::with_capacity(8);
    frame.extend_from_slice(&STATION_INDICATION.to_le_bytes());
    frame.extend_from_slice(&mac);
    Some(frame)
}

#[cfg(test)]
pub fn decode_scan(frame: &[u8]) -> Option<Bss> {
    if frame.len() < 11 || u16::from_le_bytes([frame[0], frame[1]]) != SCAN_INDICATION {
        return None;
    }
    let mut bssid = [0u8; 6];
    bssid.copy_from_slice(&frame[2..8]);
    let len = frame[10] as usize;
    if frame.len() != 11 + len {
        return None;
    }
    Some(Bss {
        bssid,
        channel: frame[8],
        rssi_dbm: frame[9] as i8,
        ssid: frame[11..].to_vec(),
    })
}

#[cfg(test)]
pub fn decode_link(frame: &[u8]) -> Option<[u8; 6]> {
    if frame.len() != 8 || u16::from_le_bytes([frame[0], frame[1]]) != LINK_INDICATION {
        return None;
    }
    let mut bssid = [0u8; 6];
    bssid.copy_from_slice(&frame[2..8]);
    Some(bssid)
}

fn parse_connect(frame: &[u8]) -> Result<&[u8], RadioError> {
    if frame.len() < 3 || u16::from_le_bytes([frame[0], frame[1]]) != CONNECT_COMMAND {
        return Err(RadioError::BadArg(
            "radio send before link is not a connect command".to_string(),
        ));
    }
    let len = frame[2] as usize;
    if len == 0 || len > SSID_MAX || frame.len() != 3 + len {
        return Err(RadioError::BadArg(
            "radio connect command must be type 2, a 1..=32 byte SSID, and no extra bytes".to_string(),
        ));
    }
    Ok(&frame[3..])
}

pub struct Radio {
    backend: Box<dyn Backend>,
    queue: VecDeque<Vec<u8>>,
    selected: bool,
    linked: bool,
    station: Option<[u8; 6]>,
    data_error: Option<String>,
}

impl Radio {
    pub fn host() -> Self {
        #[cfg(test)]
        if let Some(radio) = test_host::overridden() {
            return radio;
        }
        Self::platform()
    }

    fn with_backend(backend: Box<dyn Backend>) -> Self {
        Self {
            backend,
            queue: VecDeque::new(),
            selected: false,
            linked: false,
            station: None,
            data_error: None,
        }
    }

    fn platform() -> Self {
        #[cfg(windows)]
        let backend = Box::new(crate::radio_windows::WindowsRadio::new()) as Box<dyn Backend>;
        #[cfg(target_os = "linux")]
        let backend = Box::new(crate::radio_linux::LinuxRadio::new()) as Box<dyn Backend>;
        #[cfg(target_os = "macos")]
        let backend = Box::new(crate::radio_macos::MacRadio::new()) as Box<dyn Backend>;
        #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
        let backend = Box::new(crate::radio_other::OtherRadio) as Box<dyn Backend>;
        Self::with_backend(backend)
    }

    pub fn select(&mut self) -> Result<(), RadioError> {
        self.backend.select().map_err(RadioError::Failed)?;
        self.queue.clear();
        self.linked = false;
        self.station = None;
        self.data_error = None;
        self.selected = true;
        Ok(())
    }

    pub fn scan(&mut self) -> Result<(), RadioError> {
        if !self.selected {
            self.select()?;
        }
        let found = self.backend.scan().map_err(RadioError::Failed)?;
        let mut frames = Vec::with_capacity(found.len());
        for bss in &found {
            let Some(frame) = encode_scan(bss) else {
                continue;
            };
            frames.push(frame);
        }
        for frame in frames {
            self.push(frame);
        }
        Ok(())
    }

    pub fn send(&mut self, frame: &[u8]) -> Result<(), RadioError> {
        if !self.selected {
            return Err(RadioError::Failed("radio is not selected".to_string()));
        }
        /* 链路打开前，只有长度刚好的类型 2 是本地命令。其它字节都不上网。 */
        if !self.linked {
            let ssid = parse_connect(frame)?;
            let bssid = self.backend.connect(ssid).map_err(RadioError::Failed)?;
            return self.finish_link(bssid);
        }
        if let Some(text) = &self.data_error {
            log_failure(text);
            return Err(RadioError::Failed(text.clone()));
        }
        self.backend.send_ethernet(frame).map_err(RadioError::Failed)
    }

    /* 沿用已经关联的网络，不调用连接，也不看扫描列表。 */
    pub fn link(&mut self) -> Result<(), RadioError> {
        if !self.selected {
            self.select()?;
        }
        if self.linked {
            return Ok(());
        }
        eprintln!("radio: using the associated link");
        let bssid = self.backend.current_bssid().map_err(RadioError::Failed)?;
        self.finish_link(bssid)
    }

    fn finish_link(&mut self, bssid: [u8; 6]) -> Result<(), RadioError> {
        let Some(link) = encode_link(bssid) else {
            return Err(RadioError::Failed("link BSSID is empty".to_string()));
        };
        match self.backend.open_data() {
            Ok(()) => {
                eprintln!("radio: data plane open");
                self.data_error = None;
            }
            Err(text) => {
                log_failure(&text);
                self.data_error = Some(text);
            }
        }
        self.linked = true;
        self.push(link);
        /* 数据面没打开时没有可核对的发送地址，不编类型 4。读不到地址也不编，避免驱动拿一个假 MAC 去发送。 */
        if self.data_error.is_none() {
            match self.backend.station_address() {
                Ok(mac) => {
                    if let Some(frame) = encode_station(mac) {
                        self.station = Some(mac);
                        self.push(frame);
                    } else {
                        log_failure("station address is empty");
                    }
                }
                Err(text) => log_failure(&text),
            }
        }
        Ok(())
    }

    pub fn recv(&mut self) -> Result<Option<Vec<u8>>, RadioError> {
        if let Some(frame) = self.queue.pop_front() {
            return Ok(Some(frame));
        }
        if !self.linked {
            return Ok(None);
        }
        if let Some(text) = &self.data_error {
            log_failure(text);
            return Err(RadioError::Failed(text.clone()));
        }
        self.backend.recv_ethernet().map_err(RadioError::Failed)
    }

    pub fn is_linked(&self) -> bool {
        self.linked
    }

    pub fn link_up(&self) -> bool {
        self.linked && self.data_error.is_none()
    }

    pub fn station_mac(&self) -> Option<u64> {
        self.station.map(|mac| mac.into_iter().fold(0, |word, octet| (word << 8) | u64::from(octet)))
    }

    pub fn prepare_data_session(&mut self) -> Result<(), RadioError> {
        if self.station.is_none() || !self.link_up() {
            return Err(RadioError::Failed("associated wireless data link has no station address".to_string()));
        }
        self.queue.clear();
        Ok(())
    }

    /* 队列里已有控制帧或数据帧时立即返回；没链路就立即返回，不占用等待预算。 */
    pub fn wait_readable(&mut self, timeout: Duration) -> Result<bool, RadioError> {
        if !self.queue.is_empty() {
            return Ok(true);
        }
        if !self.linked {
            return Ok(false);
        }
        if let Some(text) = &self.data_error {
            log_failure(text);
            return Err(RadioError::Failed(text.clone()));
        }
        self.backend.wait_readable(timeout).map_err(RadioError::Failed)
    }

    fn push(&mut self, frame: Vec<u8>) {
        if self.queue.len() >= QUEUE_MAX {
            self.queue.pop_front();
            eprintln!("radio: receive queue dropped the oldest frame");
        }
        self.queue.push_back(frame);
    }
}

pub fn apply(slot: &mut Option<Radio>, command: Command) -> Result<(), RadioError> {
    match command {
        Command::Select => {
            let mut radio = Radio::host();
            radio.select()?;
            *slot = Some(radio);
            Ok(())
        }
        Command::Scan => {
            if slot.is_none() {
                let mut radio = Radio::host();
                radio.select()?;
                *slot = Some(radio);
            }
            match slot.as_mut() {
                Some(radio) => radio.scan(),
                None => Err(RadioError::Failed("radio was not selected".to_string())),
            }
        }
        Command::Link => {
            if slot.is_none() {
                let mut radio = Radio::host();
                radio.select()?;
                *slot = Some(radio);
            }
            match slot.as_mut() {
                Some(radio) => radio.link(),
                None => Err(RadioError::Failed("radio was not selected".to_string())),
            }
        }
    }
}

#[cfg(test)]
mod test_host {
    use super::*;
    use std::cell::RefCell;
    use std::sync::{Arc, Condvar, Mutex};
    use std::sync::atomic::AtomicUsize;

    thread_local! {
        static HOST_OVERRIDE: RefCell<Option<Arc<Script>>> = const { RefCell::new(None) };
    }

    pub struct Script {
        pub selects: AtomicUsize,
        pub scans: AtomicUsize,
        pub connect_ssid: Mutex<Vec<Vec<u8>>>,
        pub ethernet_tx: Mutex<Vec<Vec<u8>>>,
        pub connect_result: Mutex<Result<[u8; 6], String>>,
        pub current_bssid: Mutex<Result<[u8; 6], String>>,
        pub station_address: Mutex<Result<[u8; 6], String>>,
        pub scan_result: Mutex<Result<Vec<Bss>, String>>,
        pub data_result: Mutex<Result<(), String>>,
        pub ethernet_rx: Mutex<VecDeque<Vec<u8>>>,
        pub ethernet_signal: Condvar,
    }

    impl Script {
        pub fn new() -> Arc<Self> {
            Arc::new(Self {
                selects: AtomicUsize::new(0),
                scans: AtomicUsize::new(0),
                connect_ssid: Mutex::new(Vec::new()),
                ethernet_tx: Mutex::new(Vec::new()),
                connect_result: Mutex::new(Ok([0x02, 0x00, 0x00, 0x00, 0x00, 0x21])),
                current_bssid: Mutex::new(Ok([0x02, 0x00, 0x00, 0x00, 0x00, 0x21])),
                station_address: Mutex::new(Ok([0x02, 0x00, 0x5a, 0x52, 0x41, 0x57])),
                scan_result: Mutex::new(Ok(Vec::new())),
                data_result: Mutex::new(Ok(())),
                ethernet_rx: Mutex::new(VecDeque::new()),
                ethernet_signal: Condvar::new(),
            })
        }

        pub fn push_ethernet(&self, frame: Vec<u8>) {
            if let Ok(mut queue) = self.ethernet_rx.lock() {
                queue.push_back(frame);
            }
            self.ethernet_signal.notify_all();
        }
    }

    struct ScriptBackend {
        script: Arc<Script>,
    }

    impl Backend for ScriptBackend {
        fn select(&mut self) -> Result<(), String> {
            self.script.selects.fetch_add(1, Ordering::Relaxed);
            Ok(())
        }

        fn scan(&mut self) -> Result<Vec<Bss>, String> {
            self.script.scans.fetch_add(1, Ordering::Relaxed);
            self.script
                .scan_result
                .lock()
                .map_err(|_| "radio test backend lock poisoned".to_string())?
                .clone()
        }

        fn connect(&mut self, ssid: &[u8]) -> Result<[u8; 6], String> {
            self.script
                .connect_ssid
                .lock()
                .map_err(|_| "radio test backend lock poisoned".to_string())?
                .push(ssid.to_vec());
            self.script
                .connect_result
                .lock()
                .map_err(|_| "radio test backend lock poisoned".to_string())?
                .clone()
        }

        fn open_data(&mut self) -> Result<(), String> {
            self.script
                .data_result
                .lock()
                .map_err(|_| "radio test backend lock poisoned".to_string())?
                .clone()
        }

        fn send_ethernet(&mut self, frame: &[u8]) -> Result<(), String> {
            self.script
                .ethernet_tx
                .lock()
                .map_err(|_| "radio test backend lock poisoned".to_string())?
                .push(frame.to_vec());
            Ok(())
        }

        fn recv_ethernet(&mut self) -> Result<Option<Vec<u8>>, String> {
            Ok(self
                .script
                .ethernet_rx
                .lock()
                .map_err(|_| "radio test backend lock poisoned".to_string())?
                .pop_front())
        }

        fn current_bssid(&mut self) -> Result<[u8; 6], String> {
            self.script
                .current_bssid
                .lock()
                .map_err(|_| "radio test backend lock poisoned".to_string())?
                .clone()
        }

        fn station_address(&mut self) -> Result<[u8; 6], String> {
            self.script
                .station_address
                .lock()
                .map_err(|_| "radio test backend lock poisoned".to_string())?
                .clone()
        }

        fn wait_readable(&mut self, timeout: Duration) -> Result<bool, String> {
            let guard = self
                .script
                .ethernet_rx
                .lock()
                .map_err(|_| "radio test backend lock poisoned".to_string())?;
            if !guard.is_empty() {
                return Ok(true);
            }
            let (guard, _) = self
                .script
                .ethernet_signal
                .wait_timeout_while(guard, timeout, |queue| queue.is_empty())
                .map_err(|_| "radio test backend lock poisoned".to_string())?;
            Ok(!guard.is_empty())
        }
    }

    pub(super) fn overridden() -> Option<Radio> {
        HOST_OVERRIDE.with(|slot| slot.borrow().clone()).map(|script| Radio::with_backend(Box::new(ScriptBackend { script })))
    }

    pub struct Guard;

    impl Drop for Guard {
        fn drop(&mut self) {
            HOST_OVERRIDE.with(|slot| *slot.borrow_mut() = None);
        }
    }

    pub fn install(script: Arc<Script>) -> Guard {
        HOST_OVERRIDE.with(|slot| *slot.borrow_mut() = Some(script));
        Guard
    }
}

#[cfg(test)]
pub use test_host::{install as override_host, Script};

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::Ordering;
    use std::sync::Arc;

    fn lab() -> Bss {
        Bss {
            bssid: [0x10, 0x20, 0x30, 0x40, 0x50, 0x60],
            channel: 6,
            rssi_dbm: -40,
            ssid: b"lab".to_vec(),
        }
    }

    #[test]
    fn channels_follow_the_center_frequency() {
        assert_eq!(channel_from_mhz(2412), 1);
        assert_eq!(channel_from_mhz(2437), 6);
        assert_eq!(channel_from_mhz(2484), 14);
        assert_eq!(channel_from_mhz(5180), 36);
        assert_eq!(channel_from_mhz(5955), 1);
        assert_eq!(channel_from_mhz(2413), 0);
        assert_eq!(channel_from_khz(2_437_000), 6);
        assert_eq!(channel_from_khz(2_437_500), 0);
    }

    #[test]
    fn scan_and_link_frames_have_the_fixed_layout() {
        let frame = encode_scan(&lab()).unwrap();
        assert_eq!(
            frame,
            vec![1, 0, 0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 6, 0xd8, 3, b'l', b'a', b'b']
        );
        assert_eq!(decode_scan(&frame).unwrap(), lab());
        let raw = Bss {
            ssid: vec![0xff, 0xfe],
            ..lab()
        };
        let frame = encode_scan(&raw).unwrap();
        assert_eq!(&frame[11..], &[0xff, 0xfe]);
        let link = encode_link([2, 0, 0, 0, 0, 0x21]).unwrap();
        assert_eq!(link.len(), 8);
        assert_eq!(decode_link(&link), Some([2, 0, 0, 0, 0, 0x21]));
        let station = encode_station([0x02, 0x00, 0x5a, 0x52, 0x41, 0x57]).unwrap();
        assert_eq!(station, vec![4, 0, 0x02, 0x00, 0x5a, 0x52, 0x41, 0x57]);
        assert!(encode_station([0; 6]).is_none());
        assert!(encode_link([0; 6]).is_none());
        assert!(encode_scan(&Bss {
            bssid: [0; 6],
            ..lab()
        })
        .is_none());
    }

    #[test]
    fn connect_command_stays_local_and_link_is_only_the_bssid() {
        let script = Script::new();
        let _guard = override_host(Arc::clone(&script));
        let mut radio = Radio::host();
        radio.select().unwrap();
        let ethernet = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 2, 0, 0, 0, 0, 1, 0x08, 0x06, 1, 2, 3];
        assert!(radio.send(&ethernet).is_err());
        assert!(script.ethernet_tx.lock().unwrap().is_empty());
        assert!(script.connect_ssid.lock().unwrap().is_empty());

        assert!(radio.send(&[2, 0, 0]).is_err());
        assert!(radio.send(&[2, 0, 3, b'l', b'a']).is_err());
        assert!(radio.send(&[2, 0, 3, b'l', b'a', b'b', 0]).is_err());
        assert!(script.connect_ssid.lock().unwrap().is_empty());

        radio.send(&[2, 0, 3, b'l', b'a', b'b']).unwrap();
        assert_eq!(script.connect_ssid.lock().unwrap().as_slice(), &[b"lab".to_vec()]);
        assert!(script.ethernet_tx.lock().unwrap().is_empty());
        let link = radio.recv().unwrap().unwrap();
        assert_eq!(link, vec![3, 0, 2, 0, 0, 0, 0, 0x21]);
        let station = radio.recv().unwrap().unwrap();
        assert_eq!(station, vec![4, 0, 0x02, 0x00, 0x5a, 0x52, 0x41, 0x57]);
        assert!(script.ethernet_tx.lock().unwrap().is_empty());
        assert!(radio.recv().unwrap().is_none());

        let later = [2, 0, 3, b'n', b'o', b'w', 0x08, 0x00];
        radio.send(&later).unwrap();
        assert_eq!(script.ethernet_tx.lock().unwrap().as_slice(), &[later.to_vec()]);
        assert_eq!(script.connect_ssid.lock().unwrap().len(), 1);
    }

    #[test]
    fn failed_scan_and_failed_connect_queue_nothing() {
        let script = Script::new();
        *script.scan_result.lock().unwrap() = Err("scan broke".to_string());
        let _guard = override_host(Arc::clone(&script));
        let mut radio = Radio::host();
        assert!(radio.scan().is_err());
        assert!(radio.recv().unwrap().is_none());

        *script.scan_result.lock().unwrap() = Ok(vec![lab()]);
        radio.scan().unwrap();
        assert_eq!(decode_scan(&radio.recv().unwrap().unwrap()).unwrap().ssid, b"lab");

        *script.connect_result.lock().unwrap() = Err("no profile".to_string());
        assert!(radio.send(&[2, 0, 4, b'n', b'o', b'n', b'e']).is_err());
        assert!(radio.recv().unwrap().is_none());
        assert!(script.ethernet_tx.lock().unwrap().is_empty());
        assert!(!radio.linked);
    }

    #[test]
    fn data_plane_failure_is_after_the_link_indication() {
        let script = Script::new();
        *script.data_result.lock().unwrap() = Err(data_plane_error("windows wlanapi has no ethernet socket"));
        let _guard = override_host(Arc::clone(&script));
        let mut radio = Radio::host();
        radio.select().unwrap();
        radio.send(&[2, 0, 3, b'l', b'a', b'b']).unwrap();
        assert_eq!(radio.recv().unwrap().unwrap().len(), 8);
        assert!(radio.recv().unwrap_err().text().starts_with("raw ethernet is unavailable"));
        assert!(radio.send(&[0x11; 14]).is_err());
        assert!(script.ethernet_tx.lock().unwrap().is_empty());
        assert_eq!(script.selects.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn existing_link_queues_the_station_address_without_connecting_or_sending() {
        let script = Script::new();
        let _guard = override_host(Arc::clone(&script));
        let mut radio = Radio::host();
        radio.link().unwrap();
        assert!(script.connect_ssid.lock().unwrap().is_empty());
        assert!(script.ethernet_tx.lock().unwrap().is_empty());
        assert_eq!(radio.recv().unwrap().unwrap(), vec![3, 0, 2, 0, 0, 0, 0, 0x21]);
        assert_eq!(
            radio.recv().unwrap().unwrap(),
            vec![4, 0, 0x02, 0x00, 0x5a, 0x52, 0x41, 0x57]
        );
        let frame = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02, 0x00, 0x5a, 0x52, 0x41, 0x57, 0x08, 0x06];
        radio.send(&frame).unwrap();
        assert_eq!(script.ethernet_tx.lock().unwrap().as_slice(), &[frame.to_vec()]);
        assert_eq!(script.connect_ssid.lock().unwrap().len(), 0);
    }
}
