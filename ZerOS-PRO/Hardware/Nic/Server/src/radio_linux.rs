/* Linux 射频后端。扫描和连接走 nl80211，数据面只在 AF_PACKET 上搬以太网帧。
   不安装密钥，不解析 ARP/IP。权限不够或没有 station 接口时返回内核错误。 */

use std::collections::VecDeque;
use std::io;
use std::time::{Duration, Instant};

use crate::nl80211::{self, Attr, Message};
use crate::radio::{data_plane_error, Backend, Bss};

#[cfg(target_pointer_width = "64")]
mod sys {
    use std::io;

    pub const AF_NETLINK: i32 = 16;
    pub const AF_PACKET: i32 = 17;
    pub const SOCK_RAW: i32 = 3;
    pub const NETLINK_GENERIC: i32 = 16;
    pub const SOL_SOCKET: i32 = 1;
    pub const SO_RCVBUF: i32 = 8;
    pub const SO_RCVTIMEO: i32 = 20;
    pub const SOL_NETLINK: i32 = 270;
    pub const NETLINK_ADD_MEMBERSHIP: i32 = 1;
    pub const ETH_P_ALL_NET: u16 = 0x0300;
    pub const MSG_DONTWAIT: i32 = 0x40;
    pub const PACKET_OUTGOING: u8 = 4;

    #[repr(C)]
    struct TimeVal {
        sec: i64,
        usec: i64,
    }

    #[repr(C)]
    struct PollFd {
        fd: i32,
        events: i16,
        revents: i16,
    }

    unsafe extern "C" {
        fn socket(domain: i32, kind: i32, protocol: i32) -> i32;
        fn bind(fd: i32, addr: *const u8, len: u32) -> i32;
        fn send(fd: i32, buf: *const u8, len: usize, flags: i32) -> isize;
        fn recv(fd: i32, buf: *mut u8, len: usize, flags: i32) -> isize;
        fn recvfrom(fd: i32, buf: *mut u8, len: usize, flags: i32, addr: *mut u8, addrlen: *mut u32) -> isize;
        fn sendto(fd: i32, buf: *const u8, len: usize, flags: i32, addr: *const u8, addrlen: u32) -> isize;
        fn close(fd: i32) -> i32;
        fn setsockopt(fd: i32, level: i32, name: i32, value: *const u8, len: u32) -> i32;
        fn poll(fds: *mut PollFd, nfds: usize, timeout: i32) -> i32;
    }

    pub fn wait_readable(fd: i32, timeout: std::time::Duration) -> Result<bool, String> {
        if fd < 0 {
            return Err(crate::radio::data_plane_error("AF_PACKET is not open"));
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
            return Err(format!("AF_PACKET poll: {error}"));
        }
        Ok(code > 0)
    }

    pub fn open_netlink() -> Result<i32, String> {
        let fd = unsafe { socket(AF_NETLINK, SOCK_RAW, NETLINK_GENERIC) };
        if fd < 0 {
            return Err(format!("nl80211 socket: {}", io::Error::last_os_error()));
        }
        let mut addr = [0u8; 12];
        addr[..2].copy_from_slice(&(AF_NETLINK as u16).to_ne_bytes());
        if unsafe { bind(fd, addr.as_ptr(), addr.len() as u32) } < 0 {
            let error = io::Error::last_os_error();
            unsafe { close(fd) };
            return Err(format!("nl80211 bind: {error}"));
        }
        let size = (1024u32 * 1024).to_ne_bytes();
        unsafe { setsockopt(fd, SOL_SOCKET, SO_RCVBUF, size.as_ptr(), 4) };
        let timeout = TimeVal { sec: 1, usec: 0 };
        unsafe {
            setsockopt(
                fd,
                SOL_SOCKET,
                SO_RCVTIMEO,
                &timeout as *const TimeVal as *const u8,
                16,
            )
        };
        Ok(fd)
    }

    pub fn join(fd: i32, group: u32) -> Result<(), String> {
        let value = group.to_ne_bytes();
        if unsafe { setsockopt(fd, SOL_NETLINK, NETLINK_ADD_MEMBERSHIP, value.as_ptr(), 4) } < 0 {
            return Err(format!("nl80211 multicast {group}: {}", io::Error::last_os_error()));
        }
        Ok(())
    }

    pub fn write_all(fd: i32, bytes: &[u8]) -> Result<(), String> {
        let sent = unsafe { send(fd, bytes.as_ptr(), bytes.len(), 0) };
        if sent < 0 || sent as usize != bytes.len() {
            return Err(format!("nl80211 send: {}", io::Error::last_os_error()));
        }
        Ok(())
    }

    pub fn read_timeout(fd: i32) -> Result<Option<Vec<u8>>, String> {
        let mut buffer = vec![0u8; 1024 * 1024];
        let size = unsafe { recv(fd, buffer.as_mut_ptr(), buffer.len(), 0) };
        if size < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::WouldBlock || error.kind() == io::ErrorKind::TimedOut {
                return Ok(None);
            }
            return Err(format!("nl80211 read: {error}"));
        }
        buffer.truncate(size as usize);
        Ok(Some(buffer))
    }

    pub fn close_fd(fd: i32) {
        if fd >= 0 {
            unsafe { close(fd) };
        }
    }

    pub fn open_packet(ifindex: i32) -> Result<i32, String> {
        if ifindex <= 0 {
            return Err(crate::radio::data_plane_error("nl80211 interface is not selected"));
        }
        let fd = unsafe { socket(AF_PACKET, SOCK_RAW, ETH_P_ALL_NET as i32) };
        if fd < 0 {
            return Err(crate::radio::data_plane_error(&format!(
                "AF_PACKET: {}",
                io::Error::last_os_error()
            )));
        }
        let mut addr = [0u8; 20];
        addr[..2].copy_from_slice(&(AF_PACKET as u16).to_ne_bytes());
        addr[2..4].copy_from_slice(&ETH_P_ALL_NET.to_ne_bytes());
        addr[4..8].copy_from_slice(&ifindex.to_ne_bytes());
        if unsafe { bind(fd, addr.as_ptr(), addr.len() as u32) } < 0 {
            let error = io::Error::last_os_error();
            unsafe { close(fd) };
            return Err(crate::radio::data_plane_error(&format!("AF_PACKET bind: {error}")));
        }
        Ok(fd)
    }

    pub fn packet_send(fd: i32, ifindex: i32, frame: &[u8]) -> Result<(), String> {
        let mut addr = [0u8; 20];
        addr[..2].copy_from_slice(&(AF_PACKET as u16).to_ne_bytes());
        addr[2..4].copy_from_slice(&ETH_P_ALL_NET.to_ne_bytes());
        addr[4..8].copy_from_slice(&ifindex.to_ne_bytes());
        let sent = unsafe { sendto(fd, frame.as_ptr(), frame.len(), 0, addr.as_ptr(), addr.len() as u32) };
        if sent < 0 {
            return Err(format!("AF_PACKET send: {}", io::Error::last_os_error()));
        }
        Ok(())
    }

    pub fn packet_recv(fd: i32) -> Result<Option<Vec<u8>>, String> {
        for _ in 0..32 {
            let mut buffer = vec![0u8; 65536];
            let mut addr = [0u8; 20];
            let mut len = addr.len() as u32;
            let size = unsafe {
                recvfrom(
                    fd,
                    buffer.as_mut_ptr(),
                    buffer.len(),
                    MSG_DONTWAIT,
                    addr.as_mut_ptr(),
                    &mut len,
                )
            };
            if size < 0 {
                let error = io::Error::last_os_error();
                if error.kind() == io::ErrorKind::WouldBlock || error.kind() == io::ErrorKind::TimedOut {
                    return Ok(None);
                }
                return Err(format!("AF_PACKET read: {error}"));
            }
            /* 自己发出去的帧不是进来的帧。pkttype 在 sockaddr_ll 偏移 10，不改帧内容。 */
            if addr.get(10).copied() == Some(PACKET_OUTGOING) {
                continue;
            }
            buffer.truncate(size as usize);
            return Ok(Some(buffer));
        }
        Ok(None)
    }
}

#[cfg(target_pointer_width = "64")]
pub struct LinuxRadio {
    netlink: i32,
    packet: i32,
    family: u16,
    seq: u32,
    ifindex: i32,
    ifname: String,
    groups: bool,
    pending: VecDeque<Message>,
}

#[cfg(target_pointer_width = "64")]
impl Drop for LinuxRadio {
    fn drop(&mut self) {
        sys::close_fd(self.packet);
        sys::close_fd(self.netlink);
        self.packet = -1;
        self.netlink = -1;
    }
}

#[cfg(target_pointer_width = "64")]
impl LinuxRadio {
    pub fn new() -> Self {
        Self {
            netlink: -1,
            packet: -1,
            family: 0,
            seq: 1,
            ifindex: 0,
            ifname: String::new(),
            groups: false,
            pending: VecDeque::new(),
        }
    }

    fn ensure_socket(&mut self) -> Result<(), String> {
        if self.netlink >= 0 {
            return Ok(());
        }
        self.netlink = sys::open_netlink()?;
        Ok(())
    }

    fn ingest(&mut self, datagram: &[u8]) -> Result<(), String> {
        for message in nl80211::messages(datagram) {
            if message.kind == nl80211::NLMSG_ERROR {
                let code = nl80211::error_code(&message.payload).unwrap_or(-1);
                if code != 0 {
                    let error = io::Error::from_raw_os_error(code.abs());
                    return Err(format!("nl80211: {error}"));
                }
            }
            self.pending.push_back(message);
        }
        Ok(())
    }

    fn pump(&mut self, deadline: Instant) -> Result<bool, String> {
        if Instant::now() >= deadline {
            return Ok(false);
        }
        match sys::read_timeout(self.netlink)? {
            Some(datagram) => {
                self.ingest(&datagram)?;
                Ok(true)
            }
            None => Ok(false),
        }
    }

    fn exchange(&mut self, family: u16, cmd: u8, flags: u16, attrs: &[Attr], timeout: Duration) -> Result<Vec<Message>, String> {
        self.seq = self.seq.wrapping_add(1);
        let seq = self.seq;
        let bytes = nl80211::request(family, cmd, seq, flags, attrs);
        sys::write_all(self.netlink, &bytes)?;
        let dump = flags & nl80211::NLM_F_DUMP != 0;
        let deadline = Instant::now() + timeout;
        loop {
            let acked = self.pending.iter().any(|message| message.kind == nl80211::NLMSG_ERROR && message.seq == seq);
            let done = self.pending.iter().any(|message| message.kind == nl80211::NLMSG_DONE && message.seq == seq);
            if (!dump && acked) || (dump && done) {
                let mut matched = Vec::new();
                self.pending.retain(|message| {
                    let mine = message.seq == seq && message.kind != nl80211::NLMSG_ERROR && message.kind != nl80211::NLMSG_DONE;
                    if mine {
                        matched.push(message.clone());
                    }
                    !mine && !(message.seq == seq && (message.kind == nl80211::NLMSG_ERROR || message.kind == nl80211::NLMSG_DONE))
                });
                return Ok(matched);
            }
            if !self.pump(deadline)? && Instant::now() >= deadline {
                return Err("nl80211 timed out".to_string());
            }
        }
    }

    fn wait_command(&mut self, commands: &[u8], timeout: Duration) -> Result<Message, String> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(index) = self.pending.iter().position(|message| {
                message.kind == self.family && nl80211::command(&message.payload).is_some_and(|cmd| commands.contains(&cmd))
            }) {
                if let Some(message) = self.pending.remove(index) {
                    return Ok(message);
                }
            }
            if !self.pump(deadline)? && Instant::now() >= deadline {
                return Err("nl80211 event timed out".to_string());
            }
        }
    }

    fn resolve_family(&mut self) -> Result<(), String> {
        if self.family != 0 && self.groups {
            return Ok(());
        }
        let reply = self.exchange(
            nl80211::GENL_ID_CTRL,
            nl80211::CTRL_CMD_GETFAMILY,
            nl80211::NLM_F_REQUEST | nl80211::NLM_F_ACK,
            &[nl80211::attr_bytes(nl80211::CTRL_ATTR_FAMILY_NAME, b"nl80211\0")],
            Duration::from_secs(3),
        )?;
        let mut family = 0u16;
        let mut scan = None;
        let mut mlme = None;
        for message in &reply {
            let attrs = nl80211::attributes(&message.payload);
            if let Some(id) = nl80211::find_u32(&attrs, nl80211::CTRL_ATTR_FAMILY_ID) {
                family = id as u16;
            }
            if let Some(groups) = nl80211::find(&attrs, nl80211::CTRL_ATTR_MCAST_GROUPS) {
                for group in nl80211::parse_attrs(groups) {
                    let fields = nl80211::parse_attrs(&group.value);
                    let name = nl80211::find(&fields, nl80211::CTRL_ATTR_MCAST_GRP_NAME)
                        .map(nl80211::c_string)
                        .unwrap_or_default();
                    let id = nl80211::find_u32(&fields, nl80211::CTRL_ATTR_MCAST_GRP_ID);
                    if name == "scan" {
                        scan = id;
                    } else if name == "mlme" {
                        mlme = id;
                    }
                }
            }
        }
        if family == 0 {
            return Err("nl80211 is not available".to_string());
        }
        let scan = scan.ok_or_else(|| "nl80211 has no scan multicast group".to_string())?;
        let mlme = mlme.ok_or_else(|| "nl80211 has no mlme multicast group".to_string())?;
        sys::join(self.netlink, scan)?;
        sys::join(self.netlink, mlme)?;
        self.family = family;
        self.groups = true;
        Ok(())
    }

    fn choose_interface(&mut self) -> Result<(), String> {
        let reply = self.exchange(
            self.family,
            nl80211::CMD_GET_INTERFACE,
            nl80211::NLM_F_REQUEST | nl80211::NLM_F_DUMP,
            &[],
            Duration::from_secs(3),
        )?;
        let mut station = None;
        let mut client = None;
        let mut seen = Vec::new();
        for message in &reply {
            let cmd = nl80211::command(&message.payload);
            if cmd != Some(nl80211::CMD_NEW_INTERFACE) && cmd != Some(nl80211::CMD_GET_INTERFACE) {
                continue;
            }
            let attrs = nl80211::attributes(&message.payload);
            let Some(index) = nl80211::find_u32(&attrs, nl80211::ATTR_IFINDEX) else {
                continue;
            };
            let name = nl80211::find(&attrs, nl80211::ATTR_IFNAME)
                .map(nl80211::c_string)
                .unwrap_or_else(|| index.to_string());
            let kind = nl80211::find_u32(&attrs, nl80211::ATTR_IFTYPE).unwrap_or(0);
            seen.push(format!("{name}:{kind}"));
            if kind == nl80211::IFTYPE_STATION && station.is_none() {
                station = Some((index as i32, name));
            } else if kind == nl80211::IFTYPE_P2P_CLIENT && client.is_none() {
                client = Some((index as i32, name));
            }
        }
        let Some((index, name)) = station.or(client) else {
            if seen.is_empty() {
                return Err("nl80211 returned no interfaces".to_string());
            }
            return Err(format!("nl80211 has no station interface; saw {}", seen.join(", ")));
        };
        self.ifindex = index;
        self.ifname = name;
        eprintln!("radio: selected {} ifindex {}", self.ifname, self.ifindex);
        Ok(())
    }

    fn select_interface(&mut self) -> Result<(), String> {
        self.ensure_socket()?;
        self.resolve_family()?;
        self.choose_interface()
    }

    fn scan_bss(&mut self) -> Result<Vec<Bss>, String> {
        if self.family == 0 || self.ifindex <= 0 {
            return Err("radio is not selected".to_string());
        }
        self.exchange(
            self.family,
            nl80211::CMD_TRIGGER_SCAN,
            nl80211::NLM_F_REQUEST | nl80211::NLM_F_ACK,
            &[nl80211::attr_u32(nl80211::ATTR_IFINDEX, self.ifindex as u32)],
            Duration::from_secs(5),
        )?;
        let event = self.wait_command(
            &[nl80211::CMD_NEW_SCAN_RESULTS, nl80211::CMD_SCAN_ABORTED],
            Duration::from_secs(12),
        )?;
        if nl80211::command(&event.payload) == Some(nl80211::CMD_SCAN_ABORTED) {
            return Err("nl80211 scan was aborted".to_string());
        }
        let dump = self.exchange(
            self.family,
            nl80211::CMD_GET_SCAN,
            nl80211::NLM_F_REQUEST | nl80211::NLM_F_DUMP,
            &[nl80211::attr_u32(nl80211::ATTR_IFINDEX, self.ifindex as u32)],
            Duration::from_secs(5),
        )?;
        let mut found = Vec::new();
        for message in &dump {
            if let Some(bss) = nl80211::bss_from_attributes(&nl80211::attributes(&message.payload)) {
                found.push(bss);
            }
        }
        eprintln!("radio: scan returned {} BSS", found.len());
        Ok(found)
    }

    fn connect_ssid(&mut self, ssid: &[u8]) -> Result<[u8; 6], String> {
        if ssid.is_empty() || ssid.len() > 32 {
            return Err("connect SSID length is invalid".to_string());
        }
        if self.family == 0 || self.ifindex <= 0 {
            return Err("radio is not selected".to_string());
        }
        self.exchange(
            self.family,
            nl80211::CMD_CONNECT,
            nl80211::NLM_F_REQUEST | nl80211::NLM_F_ACK,
            &[
                nl80211::attr_u32(nl80211::ATTR_IFINDEX, self.ifindex as u32),
                nl80211::attr_bytes(nl80211::ATTR_SSID, ssid),
            ],
            Duration::from_secs(5),
        )?;
        let event = self.wait_command(
            &[nl80211::CMD_CONNECT, nl80211::CMD_DISCONNECT],
            Duration::from_secs(20),
        )?;
        if nl80211::command(&event.payload) == Some(nl80211::CMD_DISCONNECT) {
            return Err("nl80211 disconnected before the link opened".to_string());
        }
        match nl80211::connect_result(&event.payload) {
            Some(Ok(bssid)) => Ok(bssid),
            Some(Err(status)) => Err(format!("nl80211 connect status {status}")),
            None => Err("nl80211 connect event had no BSSID".to_string()),
        }
    }
}

#[cfg(target_pointer_width = "64")]
impl Backend for LinuxRadio {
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
        if self.packet >= 0 {
            return Ok(());
        }
        self.packet = sys::open_packet(self.ifindex)?;
        Ok(())
    }

    fn send_ethernet(&mut self, frame: &[u8]) -> Result<(), String> {
        if self.packet < 0 {
            return Err(data_plane_error("AF_PACKET is not open"));
        }
        sys::packet_send(self.packet, self.ifindex, frame)
    }

    fn recv_ethernet(&mut self) -> Result<Option<Vec<u8>>, String> {
        if self.packet < 0 {
            return Err(data_plane_error("AF_PACKET is not open"));
        }
        sys::packet_recv(self.packet)
    }

    fn current_bssid(&mut self) -> Result<[u8; 6], String> {
        if self.ifname.is_empty() {
            return Err("interface is not associated".to_string());
        }
        wireless_ap(&self.ifname)
    }

    fn station_address(&mut self) -> Result<[u8; 6], String> {
        if self.ifname.is_empty() {
            return Err("station address is unavailable".to_string());
        }
        let path = format!("/sys/class/net/{}/address", self.ifname);
        let text = std::fs::read_to_string(&path)
            .map_err(|error| format!("station address is unavailable: {error}"))?;
        parse_mac_text(text.trim())
            .ok_or_else(|| "station address is unavailable".to_string())
    }

    fn wait_readable(&mut self, timeout: Duration) -> Result<bool, String> {
        if self.packet < 0 {
            return Err(data_plane_error("AF_PACKET is not open"));
        }
        sys::wait_readable(self.packet, timeout)
    }
}

#[cfg(target_pointer_width = "64")]
fn parse_mac_text(text: &str) -> Option<[u8; 6]> {
    let parts: Vec<&str> = text.split(':').collect();
    if parts.len() != 6 {
        return None;
    }
    let mut mac = [0u8; 6];
    for (index, part) in parts.iter().enumerate() {
        mac[index] = u8::from_str_radix(part, 16).ok()?;
    }
    if mac == [0u8; 6] || mac == [0xff; 6] {
        None
    } else {
        Some(mac)
    }
}

/* 只读当前关联 BSSID，不扫描，也不改接口状态。WEXT 的 SIOCGIWAP 在 cfg80211
   兼容层仍返回当前 AP 的以太网地址；不支持时给出明确错误。 */
#[cfg(target_pointer_width = "64")]
fn wireless_ap(ifname: &str) -> Result<[u8; 6], String> {
    use std::io;

    const AF_INET: i32 = 2;
    const SOCK_DGRAM: i32 = 2;
    const SIOCGIWAP: u64 = 0x8b15;

    unsafe extern "C" {
        fn socket(domain: i32, kind: i32, protocol: i32) -> i32;
        fn ioctl(fd: i32, request: u64, arg: *mut u8) -> i32;
        fn close(fd: i32) -> i32;
    }

    if ifname.is_empty() || ifname.len() >= 16 {
        return Err("interface is not associated".to_string());
    }
    let fd = unsafe { socket(AF_INET, SOCK_DGRAM, 0) };
    if fd < 0 {
        return Err(format!(
            "interface is not associated: {}",
            io::Error::last_os_error()
        ));
    }
    let mut request = [0u8; 32];
    request[..ifname.len()].copy_from_slice(ifname.as_bytes());
    let code = unsafe { ioctl(fd, SIOCGIWAP, request.as_mut_ptr()) };
    let error = io::Error::last_os_error();
    unsafe { close(fd) };
    if code < 0 {
        return Err(format!("interface is not associated: {error}"));
    }
    let family = u16::from_ne_bytes([request[16], request[17]]);
    if family != 1 {
        return Err("interface is not associated".to_string());
    }
    let mut mac = [0u8; 6];
    mac.copy_from_slice(&request[18..24]);
    if mac == [0u8; 6] || mac == [0xff; 6] {
        return Err("interface is not associated".to_string());
    }
    Ok(mac)
}

#[cfg(not(target_pointer_width = "64"))]
pub struct LinuxRadio;

#[cfg(not(target_pointer_width = "64"))]
impl LinuxRadio {
    pub fn new() -> Self {
        Self
    }
}

#[cfg(not(target_pointer_width = "64"))]
impl Backend for LinuxRadio {
    fn select(&mut self) -> Result<(), String> {
        Err("nl80211 backend is implemented for 64-bit Linux".to_string())
    }

    fn scan(&mut self) -> Result<Vec<Bss>, String> {
        Err("nl80211 backend is implemented for 64-bit Linux".to_string())
    }

    fn connect(&mut self, _ssid: &[u8]) -> Result<[u8; 6], String> {
        Err("nl80211 backend is implemented for 64-bit Linux".to_string())
    }

    fn open_data(&mut self) -> Result<(), String> {
        Err(data_plane_error("nl80211 backend is implemented for 64-bit Linux"))
    }

    fn send_ethernet(&mut self, _frame: &[u8]) -> Result<(), String> {
        Err(data_plane_error("nl80211 backend is implemented for 64-bit Linux"))
    }

    fn recv_ethernet(&mut self) -> Result<Option<Vec<u8>>, String> {
        Err(data_plane_error("nl80211 backend is implemented for 64-bit Linux"))
    }

    fn current_bssid(&mut self) -> Result<[u8; 6], String> {
        Err("interface is not associated".to_string())
    }

    fn station_address(&mut self) -> Result<[u8; 6], String> {
        Err("station address is unavailable".to_string())
    }

    fn wait_readable(&mut self, _timeout: Duration) -> Result<bool, String> {
        Err(data_plane_error("nl80211 backend is implemented for 64-bit Linux"))
    }
}
