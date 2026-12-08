/* ZNC1 参考网卡。
   一条 WebSocket 连接，串行 request/reply。只搬原始以太网帧，
   不解析以太网、IP、TCP、UDP、ARP、DNS，也不管理连接和重传。
   网络栈属于 Obr 驱动。 */

mod base64;
mod sha1;
mod switch;
mod wire;
mod ws;

use std::env;
use std::io;
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};

use switch::{parse_startup_segment, VirtualSwitch};
use wire::Wire;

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

struct Options {
    addr: String,
    wire: String,
}

fn parse_args() -> Options {
    let mut options = Options {
        addr: DEFAULT_ADDR.to_string(),
        wire: "virtual".to_string(),
    };
    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--addr" => {
                if let Some(value) = args.next() {
                    options.addr = value;
                }
            }
            "--wire" => {
                if let Some(value) = args.next() {
                    options.wire = value;
                }
            }
            "--help" | "-h" => {
                println!("zeros-nic [--addr 127.0.0.1:8766] [--wire virtual|virtual:SEGMENT|loopback|udp:HOST:PORT]");
                std::process::exit(0);
            }
            _ => {
                eprintln!("unknown argument: {arg}");
                std::process::exit(2);
            }
        }
    }
    options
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
                Err(_) => status_reply(STATUS_IO),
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
            Err(_) => status_reply(STATUS_IO),
        },
        OP_CONFIG => {
            let Ok(text) = std::str::from_utf8(payload) else {
                return status_reply(STATUS_BAD_ARG);
            };
            match wire.configure(text) {
                Ok(()) => status_reply(STATUS_OK),
                Err(_) => status_reply(STATUS_BAD_ARG),
            }
        }
        OP_PING => status_reply(STATUS_OK),
        _ => status_reply(STATUS_BAD_OP),
    }
}

fn process_virtual(switch: &Arc<Mutex<VirtualSwitch>>, port: usize, message: &[u8]) -> Vec<u8> {
    let Some((&op, payload)) = message.split_first() else {
        return status_reply(STATUS_BAD_ARG);
    };
    match op {
        OP_INFO => info_reply_values(WIRE_VIRTUAL),
        OP_SEND => {
            if payload.is_empty() || payload.len() > FRAME_MAX {
                return status_reply(STATUS_TOO_LONG);
            }
            println!("virtual port {port} send {}", payload.len());
            if let Ok(mut switch) = switch.lock() {
                switch.offer(port, payload);
                return status_reply(STATUS_OK);
            }
            status_reply(STATUS_IO)
        }
        OP_RECV => {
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
            println!("virtual port {port} config {}", text.trim());
            if let Ok(mut switch) = switch.lock() {
                return match switch.configure_port(port, text) {
                    Ok(()) => status_reply(STATUS_OK),
                    Err(()) => status_reply(STATUS_BAD_ARG),
                };
            }
            status_reply(STATUS_IO)
        }
        OP_PING => status_reply(STATUS_OK),
        _ => status_reply(STATUS_BAD_OP),
    }
}

fn handle_client_virtual(
    mut stream: TcpStream,
    switch: Arc<Mutex<VirtualSwitch>>,
) -> io::Result<()> {
    let request = match ws::read_request(&mut stream) {
        Ok(request) => request,
        Err(_) => {
            ws::write_http_error(&mut stream, "400 Bad Request")?;
            return Ok(());
        }
    };
    if request.path != PATH {
        ws::write_http_error(&mut stream, "404 Not Found")?;
        return Ok(());
    }
    ws::write_handshake(&mut stream, &request.key)?;
    let port = match switch.lock() {
        Ok(mut switch) => switch.register(),
        Err(_) => return Ok(()),
    };
    println!("virtual port {port} open");
    let result = loop {
        let frame = match ws::read_frame(&mut stream) {
            Ok(Some(frame)) => frame,
            Ok(None) => break Ok(()),
            Err(_) => break Ok(()),
        };
        match frame {
            ws::Frame::Binary(message) | ws::Frame::Text(message) => {
                let reply = process_virtual(&switch, port, &message);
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
    if let Ok(mut switch) = switch.lock() {
        switch.unregister(port);
    }
    println!("virtual port {port} close");
    result
}

fn handle_client(mut stream: TcpStream, gate: Arc<Mutex<()>>, initial_wire: String) -> io::Result<()> {
    let _guard = match gate.try_lock() {
        Ok(guard) => guard,
        Err(_) => {
            ws::write_http_error(&mut stream, "503 Service Unavailable")?;
            return Ok(());
        }
    };
    let request = match ws::read_request(&mut stream) {
        Ok(request) => request,
        Err(_) => {
            ws::write_http_error(&mut stream, "400 Bad Request")?;
            return Ok(());
        }
    };
    if request.path != PATH {
        ws::write_http_error(&mut stream, "404 Not Found")?;
        return Ok(());
    }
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
    println!("ZNC1 NIC ws://{0}{1}", options.addr, PATH);
    println!("wire {0}", options.wire);
    let switch = Arc::new(Mutex::new(VirtualSwitch::with_segment(
        startup_segment.unwrap_or_else(|| "default".to_string()),
    )));
    let gate = Arc::new(Mutex::new(()));
    for incoming in listener.incoming() {
        let stream = match incoming {
            Ok(stream) => stream,
            Err(_) => continue,
        };
        if virtual_wire {
            let switch = Arc::clone(&switch);
            std::thread::spawn(move || {
                let _ = handle_client_virtual(stream, switch);
            });
        } else {
            let gate = Arc::clone(&gate);
            let initial_wire = options.wire.clone();
            std::thread::spawn(move || {
                let _ = handle_client(stream, gate, initial_wire);
            });
        }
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
}
