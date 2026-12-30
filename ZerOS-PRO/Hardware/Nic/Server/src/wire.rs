/* 网卡的"线"。只搬原始以太网帧，不解析任何协议。
   loopback 把发出的帧放回接收队列，自检用。
   udp 把一帧放进一个 UDP 数据报，是零依赖的虚拟以太网段。 */

use std::collections::VecDeque;
use std::io;
use std::net::{SocketAddr, ToSocketAddrs, UdpSocket};
use std::time::Duration;

use crate::radio;

#[derive(Debug)]
pub enum ConfigureError {
    BadArg(String),
    Io(String),
}

impl std::fmt::Display for ConfigureError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::BadArg(text) | Self::Io(text) => formatter.write_str(text),
        }
    }
}

fn lift(error: radio::RadioError) -> ConfigureError {
    match error {
        radio::RadioError::BadArg(text) => ConfigureError::BadArg(text),
        radio::RadioError::Failed(text) => ConfigureError::Io(text),
    }
}

fn io_from_radio(error: radio::RadioError) -> io::Error {
    let (kind, text) = match error {
        radio::RadioError::BadArg(text) => (io::ErrorKind::InvalidInput, text),
        radio::RadioError::Failed(text) => (io::ErrorKind::Other, text),
    };
    io::Error::new(kind, text)
}

const QUEUE_MAX: usize = 256;
const UDP_READ_MAX: usize = 64;
const UDP_DATAGRAM_MAX: usize = 65535;

pub enum Wire {
    Loopback {
        queue: VecDeque<Vec<u8>>,
    },
    Udp {
        socket: UdpSocket,
        peer: SocketAddr,
        queue: VecDeque<Vec<u8>>,
    },
    Radio(radio::Radio),
}

impl Wire {
    pub fn loopback() -> Self {
        Self::Loopback {
            queue: VecDeque::new(),
        }
    }

    pub fn configure(&mut self, text: &str) -> Result<(), ConfigureError> {
        if let Some(command) = radio::command(text) {
            return self.configure_radio(command);
        }
        let trimmed = text.trim();
        let lower = trimmed.to_ascii_lowercase();
        if lower == "loopback" || lower == "lo" {
            *self = Self::loopback();
            return Ok(());
        }
        let address_text = if let Some(rest) = lower.strip_prefix("udp:") {
            rest
        } else if let Some(rest) = lower.strip_prefix("udp=") {
            rest
        } else {
            lower.as_str()
        };
        if address_text.is_empty() {
            return Err(ConfigureError::BadArg("udp peer is missing".to_string()));
        }
        let mut chosen = None;
        for address in address_text.to_socket_addrs().map_err(|error| {
            ConfigureError::BadArg(format!("udp peer is invalid: {error}"))
        })? {
            chosen = Some(address);
            break;
        }
        let Some(peer) = chosen else {
            return Err(ConfigureError::BadArg("udp peer has no address".to_string()));
        };
        let local = if peer.is_ipv6() { "[::]:0" } else { "0.0.0.0:0" };
        let socket = UdpSocket::bind(local).map_err(|error| ConfigureError::BadArg(format!("udp bind failed: {error}")))?;
        socket
            .set_nonblocking(true)
            .map_err(|error| ConfigureError::BadArg(format!("udp nonblocking failed: {error}")))?;
        *self = Self::Udp {
            socket,
            peer,
            queue: VecDeque::new(),
        };
        Ok(())
    }

    pub fn send(&mut self, frame: &[u8]) -> io::Result<()> {
        match self {
            Self::Loopback { queue } => {
                if queue.len() >= QUEUE_MAX {
                    queue.pop_front();
                }
                queue.push_back(frame.to_vec());
                Ok(())
            }
            Self::Udp { socket, peer, .. } => {
                socket.send_to(frame, *peer)?;
                Ok(())
            }
            Self::Radio(radio) => radio.send(frame).map_err(io_from_radio),
        }
    }

    fn configure_radio(&mut self, command: radio::Command) -> Result<(), ConfigureError> {
        match command {
            radio::Command::Select => {
                let mut radio = radio::Radio::host();
                radio.select().map_err(lift)?;
                *self = Self::Radio(radio);
                Ok(())
            }
            radio::Command::Scan => {
                if !matches!(self, Self::Radio(_)) {
                    let mut radio = radio::Radio::host();
                    radio.select().map_err(lift)?;
                    *self = Self::Radio(radio);
                }
                match self {
                    Self::Radio(radio) => radio.scan().map_err(lift),
                    _ => Err(ConfigureError::Io("radio was not selected".to_string())),
                }
            }
            radio::Command::Link => {
                if !matches!(self, Self::Radio(_)) {
                    let mut radio = radio::Radio::host();
                    radio.select().map_err(lift)?;
                    *self = Self::Radio(radio);
                }
                match self {
                    Self::Radio(radio) => radio.link().map_err(lift),
                    _ => Err(ConfigureError::Io("radio was not selected".to_string())),
                }
            }
        }
    }

    pub fn recv(&mut self) -> io::Result<Option<Vec<u8>>> {
        match self {
            Self::Loopback { queue } => Ok(queue.pop_front()),
            Self::Udp { socket, queue, .. } => {
                let mut buffer = vec![0u8; UDP_DATAGRAM_MAX];
                for _ in 0..UDP_READ_MAX {
                    match socket.recv_from(&mut buffer) {
                        Ok((size, _)) => {
                            if queue.len() >= QUEUE_MAX {
                                queue.pop_front();
                            }
                            queue.push_back(buffer[..size].to_vec());
                        }
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                        Err(error) => return Err(error),
                    }
                }
                Ok(queue.pop_front())
            }
            Self::Radio(radio) => radio.recv().map_err(io_from_radio),
        }
    }

    pub fn kind(&self) -> u8 {
        match self {
            Self::Loopback { .. } => 0,
            Self::Udp { .. } => 1,
            Self::Radio(_) => radio::KIND,
        }
    }

    pub fn radio_linked(&self) -> bool {
        matches!(self, Self::Radio(radio) if radio.is_linked())
    }

    pub fn link_up(&self) -> bool {
        match self {
            Self::Loopback { .. } | Self::Udp { .. } => true,
            Self::Radio(radio) => radio.link_up(),
        }
    }

    /* 等这条线下一帧可读。回环与未连接射频没有外部生产者；UDP 用读超时窥视，
       射频走平台事件句柄。等待本身不改变帧内容。 */
    pub fn wait_readable(&mut self, timeout: Duration) -> io::Result<bool> {
        match self {
            Self::Loopback { .. } => {
                if !timeout.is_zero() {
                    std::thread::sleep(timeout);
                }
                Ok(false)
            }
            Self::Udp { socket, .. } => wait_udp(socket, timeout),
            Self::Radio(radio) => {
                if !radio.is_linked() {
                    return Ok(false);
                }
                radio.wait_readable(timeout).map_err(io_from_radio)
            }
        }
    }
}

fn wait_udp(socket: &UdpSocket, timeout: Duration) -> io::Result<bool> {
    if timeout.is_zero() {
        return Ok(false);
    }
    socket.set_nonblocking(false)?;
    let result = (|| {
        socket.set_read_timeout(Some(timeout))?;
        let mut byte = [0u8; 1];
        match socket.peek_from(&mut byte) {
            Ok(_) => Ok(true),
            Err(error)
                if error.kind() == io::ErrorKind::WouldBlock
                    || error.kind() == io::ErrorKind::TimedOut =>
            {
                Ok(false)
            }
            Err(error) => Err(error),
        }
    })();
    let _ = socket.set_read_timeout(None);
    let _ = socket.set_nonblocking(true);
    result
}

#[cfg(test)]
mod tests {
    use super::Wire;

    #[test]
    fn loopback_returns_the_same_frame() {
        let mut wire = Wire::loopback();
        wire.send(b"frame-one").unwrap();
        assert_eq!(wire.recv().unwrap().unwrap(), b"frame-one");
        assert!(wire.recv().unwrap().is_none());
    }

    #[test]
    fn configure_switches_to_udp() {
        let mut wire = Wire::loopback();
        wire.configure("udp:127.0.0.1:9").unwrap();
        assert_eq!(wire.kind(), 1);
        wire.configure("loopback").unwrap();
        assert_eq!(wire.kind(), 0);
    }

    fn ethernet(destination: [u8; 6], source: [u8; 6], ethertype: u16, payload: &[u8]) -> Vec<u8> {
        let mut frame = Vec::with_capacity(14 + payload.len());
        frame.extend_from_slice(&destination);
        frame.extend_from_slice(&source);
        frame.extend_from_slice(&ethertype.to_be_bytes());
        frame.extend_from_slice(payload);
        frame
    }

    #[test]
    fn loopback_returns_arp_icmp_and_udp_frames() {
        let client = [0x02, 0x00, 0x00, 0x00, 0x00, 0x02];
        let gateway = [0x02, 0x00, 0x00, 0x00, 0x00, 0x01];
        let mut arp_payload = vec![0x00, 0x01, 0x08, 0x00, 0x06, 0x04, 0x00, 0x01];
        arp_payload.extend_from_slice(&client);
        arp_payload.extend_from_slice(&[10, 0, 0, 2]);
        arp_payload.extend_from_slice(&[0; 6]);
        arp_payload.extend_from_slice(&[10, 0, 0, 1]);
        let arp = ethernet([0xff; 6], client, 0x0806, &arp_payload);
        let icmp = ethernet(
            gateway,
            client,
            0x0800,
            &[
                0x45, 0x00, 0x00, 0x1c, 0x00, 0x01, 0x00, 0x00, 0x40, 0x01, 0x00, 0x00, 10, 0, 0, 2, 10, 0, 0, 1,
                0x08, 0x00, 0x00, 0x00, 0x07, 0xd1, 0x00, 0x01,
            ],
        );
        let udp = ethernet(
            gateway,
            client,
            0x0800,
            &[
                0x45, 0x00, 0x00, 0x23, 0x00, 0x00, 0x00, 0x00, 0x40, 0x11, 0x00, 0x00, 10, 0, 0, 2, 10, 0, 0, 1,
                0x04, 0x00, 0x00, 0x07, 0x00, 0x0f, 0x00, 0x00, b'n', b'e', b't', b'e', b'c', b'h', b'o',
            ],
        );
        assert_eq!(arp.len(), 42);
        assert_eq!(icmp.len(), 42);
        assert_eq!(udp.len(), 49);

        let mut wire = Wire::loopback();
        for frame in [&arp, &icmp, &udp] {
            wire.send(frame).unwrap();
            assert_eq!(wire.recv().unwrap().as_deref(), Some(frame.as_slice()));
        }
        assert!(wire.recv().unwrap().is_none());
    }

    #[test]
    fn radio_configure_does_not_become_a_udp_address() {
        use std::sync::atomic::Ordering;
        use std::sync::Arc;

        use crate::radio::{override_host, Bss, Script};

        let script = Script::new();
        let _guard = override_host(Arc::clone(&script));
        let mut wire = Wire::loopback();
        wire.configure("radio").unwrap();
        assert_eq!(wire.kind(), 3);
        *script.scan_result.lock().unwrap() = Ok(vec![Bss {
            bssid: [0x10, 0x20, 0x30, 0x40, 0x50, 0x60],
            channel: 6,
            rssi_dbm: -40,
            ssid: b"lab".to_vec(),
        }]);
        wire.configure("radio:scan").unwrap();
        let frame = wire.recv().unwrap().unwrap();
        assert_eq!(
            frame,
            vec![1, 0, 0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 6, 0xd8, 3, b'l', b'a', b'b']
        );
        assert_eq!(script.selects.load(Ordering::Relaxed), 1);
        assert_eq!(script.scans.load(Ordering::Relaxed), 1);
        wire.configure("loopback").unwrap();
        assert_eq!(wire.kind(), 0);
    }
}
