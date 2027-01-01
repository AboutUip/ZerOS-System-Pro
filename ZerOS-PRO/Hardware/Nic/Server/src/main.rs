/* ZNC2 参考网卡。
   一条 WebSocket 连接，串行 request/reply。
   回环、UDP 和虚拟交换机只搬原始以太网帧。
   radio 在链路打开前只认本地扫描/连接帧，链路打开后只搬原始以太网帧。
   不解析 ARP、ICMP、DHCP、TCP、HTTP。 */

mod base64;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod bpf;
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
mod nl80211;
mod port;
mod radio;
#[cfg(target_os = "linux")]
mod radio_linux;
#[cfg(target_os = "macos")]
mod radio_macos;
#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
mod radio_other;
#[cfg(windows)]
mod radio_windows;
mod sha1;
mod switch;
mod wire;
mod ws;
mod znc2;
#[allow(dead_code)]
mod protocol_constants_generated;

use std::env;
use std::io;
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use port::{OpenError, RadioGate, SessionPort};
use switch::{parse_startup_segment, LinkShape, VirtualSwitch};
use wire::Wire;

#[cfg(windows)]
fn tune_socket_buffers(stream: &TcpStream) {
    use std::os::windows::io::AsRawSocket;
    #[link(name = "ws2_32")]
    extern "system" {
        fn setsockopt(
            socket: usize,
            level: i32,
            optname: i32,
            optval: *const u8,
            optlen: i32,
        ) -> i32;
    }
    const SOL_SOCKET: i32 = 0xffff;
    const SO_RCVBUF: i32 = 0x1002;
    const SO_SNDBUF: i32 = 0x1001;
    let socket = stream.as_raw_socket() as usize;
    let size: i32 = 4 * 1024 * 1024;
    let value = &size as *const i32 as *const u8;
    unsafe {
        let _ = setsockopt(socket, SOL_SOCKET, SO_RCVBUF, value, 4);
        let _ = setsockopt(socket, SOL_SOCKET, SO_SNDBUF, value, 4);
    }
}

#[cfg(not(windows))]
fn tune_socket_buffers(_stream: &TcpStream) {}

const DEFAULT_ADDR: &str = "127.0.0.1:8766";
const PATH: &str = "/nic";
const FRAME_MAX: usize = 262_144;
const QUEUE_DEPTH: usize = 256;

const OP_INFO: u8 = 0;
const OP_SEND: u8 = 1;
const OP_RECV: u8 = 2;
const OP_CONFIG: u8 = 3;
const OP_PING: u8 = 4;

const STATUS_OK: u8 = 0;
const STATUS_EMPTY: u8 = 1;
const STATUS_BAD_OP: u8 = 3;
const STATUS_TOO_LONG: u8 = 4;
const STATUS_IO: u8 = 5;
const STATUS_BAD_ARG: u8 = 7;

/* 线种类：0 loopback、1 UDP、2 独立虚拟交换机。 */
const WIRE_VIRTUAL: u8 = 2;

const HELP_LINE: &str = "zeros-nic [--addr 127.0.0.1:8766] [--wire radio|virtual|virtual:SEGMENT|loopback|udp:HOST:PORT] [--delay-ms N] [--rate-mbit N] [--loss-percent N]";

#[derive(Clone, Debug)]
struct Options {
    addr: String,
    wire: String,
    delay_ms: Option<f64>,
    rate_mbit: Option<f64>,
    loss_percent: Option<f64>,
}

impl Options {
    fn shape(&self) -> Result<Option<LinkShape>, String> {
        if self.delay_ms.is_none() && self.rate_mbit.is_none() && self.loss_percent.is_none() {
            return Ok(None);
        }
        let delay_ms = self.delay_ms.unwrap_or(0.0);
        if !delay_ms.is_finite() || delay_ms < 0.0 {
            return Err("--delay-ms must be finite and >= 0".to_string());
        }
        if let Some(rate) = self.rate_mbit {
            if !rate.is_finite() || rate <= 0.0 {
                return Err("--rate-mbit must be finite and > 0".to_string());
            }
        }
        let loss_percent = self.loss_percent.unwrap_or(0.0);
        if !loss_percent.is_finite() || !(0.0..=100.0).contains(&loss_percent) {
            return Err("--loss-percent must be finite and in 0..=100".to_string());
        }
        let loss_ppm = (loss_percent * 10_000.0).round().clamp(0.0, 1_000_000.0) as u32;
        Ok(Some(LinkShape {
            one_way: std::time::Duration::from_secs_f64(delay_ms / 1000.0),
            rate_mbit: self.rate_mbit,
            loss_ppm,
        }))
    }
}

fn parse_value(args: &mut impl Iterator<Item = String>, flag: &str) -> Result<String, String> {
    args.next().ok_or_else(|| format!("{flag} requires a value"))
}

fn parse_number(flag: &str, text: &str) -> Result<f64, String> {
    text.parse::<f64>()
        .map_err(|_| format!("{flag} expects a number, got {text}"))
}

fn parse_options<I: IntoIterator<Item = String>>(args: I) -> Result<Options, String> {
    let mut options = Options {
        addr: DEFAULT_ADDR.to_string(),
        wire: "radio".to_string(),
        delay_ms: None,
        rate_mbit: None,
        loss_percent: None,
    };
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--addr" => options.addr = parse_value(&mut args, "--addr")?,
            "--wire" => options.wire = parse_value(&mut args, "--wire")?,
            "--delay-ms" => {
                let value = parse_value(&mut args, "--delay-ms")?;
                options.delay_ms = Some(parse_number("--delay-ms", &value)?);
            }
            "--rate-mbit" => {
                let value = parse_value(&mut args, "--rate-mbit")?;
                options.rate_mbit = Some(parse_number("--rate-mbit", &value)?);
            }
            "--loss-percent" => {
                let value = parse_value(&mut args, "--loss-percent")?;
                options.loss_percent = Some(parse_number("--loss-percent", &value)?);
            }
            _ => return Err(format!("unknown argument: {arg}")),
        }
    }
    options.shape()?;
    Ok(options)
}

fn parse_args() -> Options {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.iter().any(|arg| arg == "--help" || arg == "-h") {
        println!("{HELP_LINE}");
        std::process::exit(0);
    }
    match parse_options(args) {
        Ok(options) => options,
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(2);
        }
    }
}

fn status_reply(status: u8) -> Vec<u8> {
    vec![status]
}

fn info_reply_values(wire_kind: u8) -> Vec<u8> {
    let mut reply = vec![STATUS_OK];
    reply.extend_from_slice(&(FRAME_MAX as u32).to_le_bytes());
    reply.extend_from_slice(&(QUEUE_DEPTH as u16).to_le_bytes());
    reply.push(wire_kind);
    reply
}

fn info_reply(wire: &Wire) -> Vec<u8> {
    info_reply_values(wire.kind())
}

fn process(wire: &mut Wire, message: &[u8]) -> Vec<u8> {
    let Some((&op, payload)) = message.split_first() else {
        return status_reply(STATUS_BAD_ARG);
    };
    match op {
        OP_INFO => info_reply(wire),
        OP_SEND => {
            if payload.len() > FRAME_MAX {
                return status_reply(STATUS_TOO_LONG);
            }
            match wire.send(payload) {
                Ok(()) => status_reply(STATUS_OK),
                Err(error) => send_status(error),
            }
        }
        OP_RECV => match wire.recv() {
            Ok(Some(frame)) if frame.len() <= FRAME_MAX => {
                let mut reply = vec![STATUS_OK];
                reply.extend_from_slice(&frame);
                reply
            }
            Ok(Some(_)) => status_reply(STATUS_TOO_LONG),
            Ok(None) => status_reply(STATUS_EMPTY),
            Err(error) => {
                radio::log_failure(&error.to_string());
                status_reply(STATUS_IO)
            }
        },
        OP_CONFIG => {
            let Ok(text) = std::str::from_utf8(payload) else {
                return status_reply(STATUS_BAD_ARG);
            };
            match wire.configure(text) {
                Ok(()) => status_reply(STATUS_OK),
                Err(error) => config_status(error),
            }
        }
        OP_PING => status_reply(STATUS_OK),
        _ => status_reply(STATUS_BAD_OP),
    }
}

fn send_status(error: std::io::Error) -> Vec<u8> {
    if error.kind() == std::io::ErrorKind::InvalidInput {
        return status_reply(STATUS_BAD_ARG);
    }
    radio::log_failure(&error.to_string());
    status_reply(STATUS_IO)
}

fn config_status(error: wire::ConfigureError) -> Vec<u8> {
    match error {
        wire::ConfigureError::BadArg(_) => status_reply(STATUS_BAD_ARG),
        wire::ConfigureError::Io(text) => {
            radio::log_failure(&text);
            status_reply(STATUS_IO)
        }
    }
}

#[cfg(test)]
fn process_virtual(switch: &Arc<Mutex<VirtualSwitch>>, port: usize, message: &[u8]) -> Vec<u8> {
    let mut radio = None;
    dispatch(switch, port, &mut radio, message)
}

fn dispatch(
    switch: &Arc<Mutex<VirtualSwitch>>,
    port: usize,
    radio_port: &mut Option<radio::Radio>,
    message: &[u8],
) -> Vec<u8> {
    let Some((&op, payload)) = message.split_first() else {
        return status_reply(STATUS_BAD_ARG);
    };
    match op {
        OP_INFO => {
            if radio_port.is_some() {
                info_reply_values(radio::KIND)
            } else {
                info_reply_values(WIRE_VIRTUAL)
            }
        }
        OP_SEND => {
            if payload.is_empty() || payload.len() > FRAME_MAX {
                return status_reply(STATUS_TOO_LONG);
            }
            if let Some(radio) = radio_port.as_mut() {
                return match radio.send(payload) {
                    Ok(()) => status_reply(STATUS_OK),
                    Err(error) => {
                        radio::log_failure(error.text());
                        status_reply(error.status())
                    }
                };
            }
            println!("virtual port {port} send {}", payload.len());
            if let Ok(mut switch) = switch.lock() {
                switch.offer(port, payload);
                return status_reply(STATUS_OK);
            }
            status_reply(STATUS_IO)
        }
        OP_RECV => {
            if let Some(radio) = radio_port.as_mut() {
                return match radio.recv() {
                    Ok(Some(frame)) if frame.len() <= FRAME_MAX => {
                        let mut reply = vec![STATUS_OK];
                        reply.extend_from_slice(&frame);
                        reply
                    }
                    Ok(Some(_)) => status_reply(STATUS_TOO_LONG),
                    Ok(None) => status_reply(STATUS_EMPTY),
                    Err(error) => {
                        radio::log_failure(error.text());
                        status_reply(error.status())
                    }
                };
            }
            if let Ok(mut switch) = switch.lock() {
                return match switch.carry(port) {
                    Some(frame) if frame.len() <= FRAME_MAX => {
                        println!("virtual port {port} recv {}", frame.len());
                        let mut reply = vec![STATUS_OK];
                        reply.extend_from_slice(&frame);
                        reply
                    }
                    Some(_) => status_reply(STATUS_TOO_LONG),
                    None => status_reply(STATUS_EMPTY),
                };
            }
            status_reply(STATUS_IO)
        }
        OP_CONFIG => {
            let Ok(text) = std::str::from_utf8(payload) else {
                return status_reply(STATUS_BAD_ARG);
            };
            if let Some(command) = radio::command(text) {
                let was_radio = radio_port.is_some();
                return match radio::apply(radio_port, command) {
                    Ok(()) => {
                        if !was_radio {
                            if let Ok(mut switch) = switch.lock() {
                                switch.drain(port);
                            }
                        }
                        status_reply(STATUS_OK)
                    }
                    Err(error) => {
                        if !was_radio && radio_port.is_some() {
                            if let Ok(mut switch) = switch.lock() {
                                switch.drain(port);
                            }
                        }
                        radio::log_failure(error.text());
                        status_reply(error.status())
                    }
                };
            }
            println!("virtual port {port} config {}", text.trim());
            if let Ok(mut switch) = switch.lock() {
                return match switch.configure_port(port, text) {
                    Ok(()) => {
                        if radio_port.is_some() {
                            *radio_port = None;
                            switch.drain(port);
                        }
                        status_reply(STATUS_OK)
                    }
                    Err(()) => status_reply(STATUS_BAD_ARG),
                };
            }
            status_reply(STATUS_IO)
        }
        OP_PING => status_reply(STATUS_OK),
        _ => status_reply(STATUS_BAD_OP),
    }
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0usize;
    while at < bytes.len() {
        match bytes[at] {
            b'%' => {
                if at + 2 >= bytes.len() {
                    return None;
                }
                let high = hex_value(bytes[at + 1])?;
                let low = hex_value(bytes[at + 2])?;
                out.push((high << 4) | low);
                at += 3;
            }
            b'+' => {
                out.push(b' ');
                at += 1;
            }
            value => {
                out.push(value);
                at += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

fn query_wire(query: &str) -> Option<String> {
    for part in query.split('&') {
        if let Some(value) = part.strip_prefix("wire=") {
            return percent_decode(value);
        }
    }
    None
}

const RADIO_SESSION_WAIT: Duration = Duration::from_millis(500);

#[derive(Clone)]
struct ServerState {
    startup_virtual: bool,
    default_znc2_wire: String,
    switch: Arc<Mutex<VirtualSwitch>>,
    legacy_gate: Arc<Mutex<()>>,
    radio_gate: Arc<RadioGate>,
    next_endpoint: Arc<std::sync::atomic::AtomicU64>,
}

fn handle_znc2_client(
    mut stream: TcpStream,
    request: ws::Request,
    query: &str,
    state: ServerState,
) -> io::Result<()> {
    let requested = query_wire(query).unwrap_or_else(|| state.default_znc2_wire.clone());
    let endpoint = state
        .next_endpoint
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        .wrapping_add(1)
        .max(1);
    let mut session = match SessionPort::open(
        &state.switch,
        &state.radio_gate,
        &requested,
        endpoint,
        RADIO_SESSION_WAIT,
    ) {
        Ok(session) => session,
        Err(error) => {
            eprintln!("wire: {error}");
            let status = match error {
                OpenError::BadArg(_) => "400 Bad Request",
                OpenError::Failed(_) => "503 Service Unavailable",
            };
            ws::write_http_error(&mut stream, status)?;
            return Ok(());
        }
    };
    ws::write_handshake(&mut stream, &request.key)?;
    println!("nic2 open wire {} kind {}", requested.trim(), session.backend_mut().kind());
    let result = znc2::handle_session(&mut stream, session.backend_mut());
    println!("nic2 close wire {}", requested.trim());
    result
}

fn handle_legacy_virtual(
    mut stream: TcpStream,
    request: ws::Request,
    state: ServerState,
) -> io::Result<()> {
    ws::write_handshake(&mut stream, &request.key)?;
    let port = match state.switch.lock() {
        Ok(mut switch) => switch.register(),
        Err(_) => return Ok(()),
    };
    println!("virtual port {port} open");
    let mut radio_port = None;
    let result = loop {
        let frame = match ws::read_frame(&mut stream) {
            Ok(Some(frame)) => frame,
            Ok(None) => break Ok(()),
            Err(_) => break Ok(()),
        };
        match frame {
            ws::Frame::Binary(message) | ws::Frame::Text(message) => {
                let reply = dispatch(&state.switch, port, &mut radio_port, &message);
                if ws::write_binary(&mut stream, &reply).is_err() {
                    break Ok(());
                }
            }
            ws::Frame::Ping(payload) => {
                if ws::write_pong(&mut stream, &payload).is_err() {
                    break Ok(());
                }
            }
            ws::Frame::Pong => {}
            ws::Frame::Close => {
                let _ = ws::write_close(&mut stream);
                break Ok(());
            }
        }
    };
    if let Ok(mut switch) = state.switch.lock() {
        switch.unregister(port);
    }
    println!("virtual port {port} close");
    result
}

fn handle_legacy_wire(
    mut stream: TcpStream,
    request: ws::Request,
    gate: Arc<Mutex<()>>,
    initial_wire: String,
) -> io::Result<()> {
    let _guard = match gate.try_lock() {
        Ok(guard) => guard,
        Err(_) => {
            ws::write_http_error(&mut stream, "503 Service Unavailable")?;
            return Ok(());
        }
    };
    ws::write_handshake(&mut stream, &request.key)?;
    let mut wire = Wire::loopback();
    if wire.configure(&initial_wire).is_err() {
        return Ok(());
    }
    loop {
        let frame = match ws::read_frame(&mut stream) {
            Ok(Some(frame)) => frame,
            Ok(None) => break,
            Err(_) => break,
        };
        match frame {
            ws::Frame::Binary(message) | ws::Frame::Text(message) => {
                let reply = process(&mut wire, &message);
                if ws::write_binary(&mut stream, &reply).is_err() {
                    break;
                }
            }
            ws::Frame::Ping(payload) => {
                if ws::write_pong(&mut stream, &payload).is_err() {
                    break;
                }
            }
            ws::Frame::Pong => {}
            ws::Frame::Close => {
                let _ = ws::write_close(&mut stream);
                break;
            }
        }
    }
    Ok(())
}

fn handle_connection(mut stream: TcpStream, state: ServerState) -> io::Result<()> {
    let request = match ws::read_request(&mut stream) {
        Ok(request) => request,
        Err(_) => {
            ws::write_http_error(&mut stream, "400 Bad Request")?;
            return Ok(());
        }
    };
    let (path, query) = match request.path.split_once('?') {
        Some((path, query)) => (path.to_string(), query.to_string()),
        None => (request.path.clone(), String::new()),
    };
    if path == znc2::PATH_ZNC2 {
        return handle_znc2_client(stream, request, &query, state);
    }
    if path != PATH {
        ws::write_http_error(&mut stream, "404 Not Found")?;
        return Ok(());
    }
    if state.startup_virtual {
        return handle_legacy_virtual(stream, request, state);
    }
    handle_legacy_wire(stream, request, state.legacy_gate, state.default_znc2_wire)
}

fn main() {
    let options = parse_args();
    let startup_segment = match parse_startup_segment(&options.wire) {
        Ok(segment) => segment,
        Err(()) => {
            eprintln!("wire: invalid virtual segment");
            std::process::exit(2);
        }
    };
    let virtual_wire = startup_segment.is_some();
    let shape = match options.shape() {
        Ok(shape) => shape,
        Err(error) => {
            eprintln!("shape: {error}");
            std::process::exit(2);
        }
    };
    if shape.is_some() && !virtual_wire {
        eprintln!("shape: --delay-ms/--rate-mbit/--loss-percent require --wire virtual[:SEGMENT]");
        std::process::exit(2);
    }
    if !virtual_wire {
        let mut startup_wire = Wire::loopback();
        if let Err(error) = startup_wire.configure(&options.wire) {
            eprintln!("wire: {error}");
            std::process::exit(2);
        }
    }
    let listener = match TcpListener::bind(&options.addr) {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("listen {0}: {1}", options.addr, error);
            std::process::exit(1);
        }
    };
    println!("NIC legacy ws://{0}{1}", options.addr, PATH);
    let bound = listener.local_addr().expect("bound NIC listener address");
    println!("ZNC2 NIC ws://{bound}{}", znc2::PATH_ZNC2);
    println!("wire {0}", options.wire);
    if let Some(active) = shape {
        println!(
            "shape one_way_ms={:.3} rate_mbit={} loss_percent={:.3}",
            active.one_way.as_secs_f64() * 1000.0,
            active
                .rate_mbit
                .map(|value| format!("{value:.3}"))
                .unwrap_or_else(|| "off".to_string()),
            active.loss_ppm as f64 / 10_000.0
        );
    }
    let default_segment = startup_segment.unwrap_or_else(|| "default".to_string());
    let mut switch_state = VirtualSwitch::with_segment(default_segment);
    if let Some(active) = shape {
        switch_state.set_link_shape(active);
    }
    let state = ServerState {
        startup_virtual: virtual_wire,
        default_znc2_wire: if virtual_wire {
            "virtual".to_string()
        } else {
            options.wire.clone()
        },
        switch: Arc::new(Mutex::new(switch_state)),
        legacy_gate: Arc::new(Mutex::new(())),
        radio_gate: Arc::new(RadioGate::new()),
        next_endpoint: Arc::new(std::sync::atomic::AtomicU64::new(0)),
    };
    for incoming in listener.incoming() {
        let stream = match incoming {
            Ok(stream) => stream,
            Err(_) => continue,
        };
        let _ = stream.set_nodelay(true);
        tune_socket_buffers(&stream);
        let state = state.clone();
        std::thread::spawn(move || {
            let _ = handle_connection(stream, state);
        });
    }
}

#[cfg(test)]
mod virtual_config_tests {
    use super::{process, process_virtual, Wire, FRAME_MAX, VirtualSwitch};
    use std::sync::{Arc, Mutex};

    #[test]
    fn config_opcode_rejects_a_bad_segment_and_does_not_cross() {
        let switch = Arc::new(Mutex::new(VirtualSwitch::new()));
        let (left, right, other) = {
            let mut guard = switch.lock().expect("switch lock");
            (guard.register(), guard.register(), guard.register())
        };
        let joined = process_virtual(&switch, other, b"\x03virtual:lab");
        assert_eq!(joined, vec![0]);
        let rejected = process_virtual(&switch, right, b"\x03virtual:");
        assert_eq!(rejected, vec![7]);

        let mut outbound = vec![1];
        outbound.extend_from_slice(&[0xff; 6]);
        outbound.extend_from_slice(&[0x10; 6]);
        outbound.extend_from_slice(&[0x08, 0x00]);
        outbound.extend_from_slice(b"ping");
        assert_eq!(process_virtual(&switch, left, &outbound), vec![0]);

        let stayed = process_virtual(&switch, right, &[2]);
        assert_eq!(stayed[0], 0, "bad segment config must leave the port on the startup segment");
        assert_eq!(&stayed[1..], &outbound[1..]);
        let isolated = process_virtual(&switch, other, &[2]);
        assert_eq!(isolated, vec![1], "a frame must not be delivered across segments");
    }

    fn send(switch: &Arc<Mutex<VirtualSwitch>>, port: usize, frame: &[u8]) -> Vec<u8> {
        let mut message = Vec::with_capacity(1 + frame.len());
        message.push(1);
        message.extend_from_slice(frame);
        process_virtual(switch, port, &message)
    }

    #[test]
    fn virtual_frame_bounds_keep_short_frames_and_reject_overlong() {
        let switch = Arc::new(Mutex::new(VirtualSwitch::new()));
        let (left, right) = {
            let mut guard = switch.lock().expect("switch lock");
            (guard.register(), guard.register())
        };

        assert_eq!(send(&switch, left, &[]), vec![4], "an empty virtual frame is not queued");
        assert_eq!(process_virtual(&switch, right, &[2]), vec![1]);

        let five = [0x11, 0x22, 0x33, 0x44, 0x55];
        assert_eq!(send(&switch, left, &five), vec![0]);
        assert_eq!(process_virtual(&switch, right, &[2]), [vec![0], five.to_vec()].concat());

        let mut arp = vec![0u8; 42];
        arp[..6].copy_from_slice(&[0xff; 6]);
        arp[6..12].copy_from_slice(&[0x02, 0x00, 0x00, 0x00, 0x00, 0x01]);
        arp[12] = 0x08;
        arp[13] = 0x06;
        assert_eq!(send(&switch, left, &arp), vec![0]);
        assert_eq!(process_virtual(&switch, right, &[2]), [vec![0], arp.clone()].concat());

        let mut exact = vec![0xabu8; FRAME_MAX];
        exact[..6].copy_from_slice(&[0xff; 6]);
        exact[6..12].copy_from_slice(&[0x10; 6]);
        assert_eq!(send(&switch, left, &exact), vec![0]);
        let full = process_virtual(&switch, right, &[2]);
        assert_eq!(full.len(), 1 + FRAME_MAX);
        assert_eq!(full[0], 0);
        assert_eq!(&full[1..], &exact[..]);

        let mut too_long = vec![0u8; FRAME_MAX + 1];
        too_long[..6].copy_from_slice(&[0xff; 6]);
        assert_eq!(send(&switch, left, &too_long), vec![4]);
        assert_eq!(
            process_virtual(&switch, right, &[2]),
            vec![1],
            "an overlong send must not enqueue a partial frame"
        );

        {
            let mut guard = switch.lock().expect("switch lock");
            let mut queued = vec![0u8; FRAME_MAX + 8];
            queued[..6].copy_from_slice(&[0xff; 6]);
            queued[6..12].copy_from_slice(&[0x10; 6]);
            guard.offer(left, &queued);
        }
        assert_eq!(
            process_virtual(&switch, right, &[2]),
            vec![4],
            "an overlong queued frame is not delivered in part"
        );
        assert_eq!(process_virtual(&switch, right, &[2]), vec![1]);
    }

    #[test]
    fn loopback_frame_bounds_reject_overlong_and_keep_the_frame() {
        let mut wire = Wire::loopback();
        let mut arp = vec![0u8; 42];
        arp[..6].copy_from_slice(&[0xff; 6]);
        arp[6..12].copy_from_slice(&[0x02, 0x00, 0x00, 0x00, 0x00, 0x02]);
        arp[12] = 0x08;
        arp[13] = 0x06;
        assert_eq!(process(&mut wire, &[1]), vec![0], "loopback still accepts an empty frame");
        assert_eq!(process(&mut wire, &[2]), vec![0]);
        assert_eq!(process(&mut wire, &[2]), vec![1]);

        let mut message = vec![1];
        message.extend_from_slice(&arp);
        assert_eq!(process(&mut wire, &message), vec![0]);
        let reply = process(&mut wire, &[2]);
        assert_eq!(reply[0], 0);
        assert_eq!(&reply[1..], &arp[..]);

        let mut over = vec![1];
        over.resize(1 + FRAME_MAX + 1, 0xcd);
        assert_eq!(process(&mut wire, &over), vec![4]);
        assert_eq!(process(&mut wire, &[2]), vec![1]);
    }

    #[test]
    fn configure_word_tail_is_not_a_segment_name() {
        let switch = Arc::new(Mutex::new(VirtualSwitch::new()));
        let (left, right, extra, other) = {
            let mut guard = switch.lock().expect("switch lock");
            (
                guard.register(),
                guard.register(),
                guard.register(),
                guard.register(),
            )
        };
        assert_eq!(process_virtual(&switch, other, b"\x03virtual:lab"), vec![0]);

        let mut learn = vec![1, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
        learn.extend_from_slice(&[0x22; 6]);
        learn.extend_from_slice(&[0x08, 0x00]);
        assert_eq!(process_virtual(&switch, right, &learn), vec![0]);
        assert_eq!(process_virtual(&switch, left, &[2])[0], 0);
        assert_eq!(process_virtual(&switch, extra, &[2])[0], 0);
        assert_eq!(process_virtual(&switch, other, &[2]), vec![1]);

        let word = [3, 1, 2, b'l', b'a', b'b', b'-', b'0', b'1'];
        assert_eq!(process_virtual(&switch, right, &word), vec![7]);
        assert_eq!(process_virtual(&switch, right, b"\x03lab-01"), vec![7]);
        assert_eq!(process_virtual(&switch, right, b"\x03virtual:bad name"), vec![7]);
        assert_eq!(process_virtual(&switch, right, b"\x03virtual:../x"), vec![7]);
        assert_eq!(
            process_virtual(&switch, right, &[3, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
            vec![7]
        );
        {
            let guard = switch.lock().expect("switch lock");
            assert_eq!(guard.segment(right), Some("default"));
            assert!(!guard.loopback(right));
        }

        let mut unicast = vec![1];
        unicast.extend_from_slice(&[0x22; 6]);
        unicast.extend_from_slice(&[0x10; 6]);
        unicast.extend_from_slice(&[0x08, 0x00]);
        unicast.extend_from_slice(b"stay");
        assert_eq!(process_virtual(&switch, left, &unicast), vec![0]);
        let at_right = process_virtual(&switch, right, &[2]);
        assert_eq!(at_right[0], 0);
        assert_eq!(&at_right[1..], &unicast[1..]);
        assert_eq!(process_virtual(&switch, extra, &[2]), vec![1]);
        assert_eq!(process_virtual(&switch, other, &[2]), vec![1]);

        assert_eq!(process_virtual(&switch, right, b"\x03virtual:lab-01"), vec![0]);
        assert_eq!(process_virtual(&switch, left, &unicast), vec![0]);
        assert_eq!(process_virtual(&switch, right, &[2]), vec![1]);
        assert_eq!(process_virtual(&switch, other, &[2]), vec![1]);
        let flooded = process_virtual(&switch, extra, &[2]);
        assert_eq!(flooded[0], 0);
        assert_eq!(&flooded[1..], &unicast[1..]);
    }

    #[test]
    fn radio_commands_stay_off_the_switch_until_the_link_frame() {
        use std::sync::Arc;

        use crate::radio::{override_host, Bss, Script};

        let script = Script::new();
        *script.scan_result.lock().expect("scan") = Ok(vec![Bss {
            bssid: [0x10, 0x20, 0x30, 0x40, 0x50, 0x60],
            channel: 6,
            rssi_dbm: -40,
            ssid: b"lab".to_vec(),
        }]);
        *script.data_result.lock().expect("data") = Err("raw ethernet is unavailable: test".to_string());
        let _guard = override_host(Arc::clone(&script));
        let switch = Arc::new(Mutex::new(VirtualSwitch::new()));
        let (left, right) = {
            let mut guard = switch.lock().expect("switch lock");
            (guard.register(), guard.register())
        };
        let mut radio = None;

        let command = [2, 0, 3, b'l', b'a', b'b'];
        let mut bare = vec![1];
        bare.extend_from_slice(&command);
        assert_eq!(super::dispatch(&switch, left, &mut None, &bare), vec![0]);
        let forwarded = super::dispatch(&switch, right, &mut None, &[2]);
        assert_eq!(&forwarded[1..], &command);

        assert_eq!(super::dispatch(&switch, left, &mut radio, b"\x03radio"), vec![0]);
        assert_eq!(super::dispatch(&switch, left, &mut radio, &[0])[7], 3);
        assert_eq!(super::dispatch(&switch, left, &mut radio, b"\x03radio:scan"), vec![0]);
        let scan = super::dispatch(&switch, left, &mut radio, &[2]);
        assert_eq!(
            &scan[1..],
            &[1, 0, 0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 6, 0xd8, 3, b'l', b'a', b'b']
        );
        assert_eq!(super::dispatch(&switch, right, &mut None, &[2]), vec![1]);

        assert_eq!(super::dispatch(&switch, left, &mut radio, &bare), vec![0]);
        assert!(script.ethernet_tx.lock().expect("tx").is_empty());
        let link = super::dispatch(&switch, left, &mut radio, &[2]);
        assert_eq!(link, vec![0, 3, 0, 2, 0, 0, 0, 0, 0x21]);
        assert_eq!(super::dispatch(&switch, right, &mut None, &[2]), vec![1]);

        let mut ethernet = vec![1];
        ethernet.extend_from_slice(&[0xff; 14]);
        assert_eq!(super::dispatch(&switch, left, &mut radio, &ethernet), vec![5]);
        assert!(script.ethernet_tx.lock().expect("tx").is_empty());
        assert_eq!(super::dispatch(&switch, left, &mut radio, &[2]), vec![5]);

        assert_eq!(super::dispatch(&switch, left, &mut radio, b"\x03virtual"), vec![0]);
        assert!(radio.is_none());
        assert_eq!(super::dispatch(&switch, left, &mut radio, &ethernet), vec![0]);
        assert_eq!(super::dispatch(&switch, right, &mut None, &[2])[0], 0);
    }

    #[test]
    fn shaping_cli_options_parse_and_validate() {
        let options = super::parse_options(
            [
                "--addr",
                "127.0.0.1:18770",
                "--wire",
                "virtual:lab",
                "--delay-ms",
                "10",
                "--rate-mbit",
                "100",
                "--loss-percent",
                "0",
            ]
            .iter()
            .map(|value| value.to_string()),
        )
        .unwrap();
        assert_eq!(options.addr, "127.0.0.1:18770");
        assert_eq!(options.wire, "virtual:lab");
        let shape = options.shape().unwrap().unwrap();
        assert_eq!(shape.one_way, std::time::Duration::from_millis(10));
        assert_eq!(shape.rate_mbit, Some(100.0));
        assert_eq!(shape.loss_ppm, 0);

        let defaults = super::parse_options(Vec::<String>::new()).unwrap();
        assert_eq!(defaults.wire, "radio");
        assert!(defaults.shape().unwrap().is_none());
        for bad in [
            vec!["--delay-ms", "-1"],
            vec!["--delay-ms", "nan"],
            vec!["--rate-mbit", "0"],
            vec!["--loss-percent", "101"],
            vec!["--delay-ms"],
            vec!["--unknown"],
        ] {
            assert!(
                super::parse_options(bad.iter().map(|value| value.to_string())).is_err(),
                "{bad:?} should be rejected"
            );
        }
    }
}
