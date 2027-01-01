/* ZNC2 binary wire and queue endpoint for the virtual switch.
 *
 * Each /nic2 WebSocket starts with one 68-byte config frame
 * (text("ZNC2"), endpoint, generation, frameBytes, batchBytes, packets,
 * rxQueues, txQueues). Subsequent binary frames carry one ZNC2 operation:
 * link=1, tx=2, rx=3, stats=4. Frame batches use repeated (u64 size, bytes).
 * The endpoint joins the same VirtualSwitch as legacy /nic ports, so a ZNC2
 * guest and an existing /nic peer interoperate on the same segment.
 */
use std::cell::RefCell;
use std::collections::HashMap;
use std::io;
use std::net::TcpStream;
use std::sync::Arc;

use crate::port::{PortBackend, PortError, PortRx, TxFrame};
use crate::radio;
use crate::ws;

pub const PATH_ZNC2: &str = "/nic2";
pub const MAX_FRAME_BYTES: u64 = 32 * 1024 * 1024;
pub const MAX_BATCH_BYTES: u64 = 64 * 1024 * 1024 - 64;
pub const MAX_PACKETS: u64 = 65536;
pub const MAX_QUEUES: u64 = 1024;
pub const MAX_RX_WAIT_MS: u64 = 60_000;

pub const STATUS_OK: u64 = 0;
pub const STATUS_INVALID: u64 = 1;
pub const STATUS_AGAIN: u64 = 7;
pub const STATUS_SMALL: u64 = 11;
pub const STATUS_IO: u64 = 14;
pub const STATUS_LOST: u64 = 15;

const OP_LINK: u64 = 1;
const OP_TX: u64 = 2;
const OP_RX: u64 = 3;
const OP_STATS: u64 = 4;
const OP_TX_QUEUE: u64 = 5;
const OP_RX_QUEUE: u64 = 6;
const OP_STATS_QUEUE: u64 = 7;
const ETH_HEADER: u64 = 14;

thread_local! {
    static RX_REPLY_SCRATCH: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Config {
    pub endpoint: u64,
    pub generation: u64,
    pub frame_bytes: u64,
    pub batch_bytes: u64,
    pub packets: u64,
    pub rx_queues: u64,
    pub tx_queues: u64,
}

fn read_u64(bytes: &[u8], at: usize) -> Option<u64> {
    let slice = bytes.get(at..at + 8)?;
    let mut value = 0u64;
    for (index, byte) in slice.iter().enumerate() {
        value |= (*byte as u64) << (index * 8);
    }
    Some(value)
}

fn push_u64(out: &mut Vec<u8>, value: u64) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn error_reply(status: u64) -> Vec<u8> {
    let mut out = Vec::with_capacity(8);
    push_u64(&mut out, status);
    out
}

pub fn decode_config(bytes: &[u8]) -> Option<Config> {
    if bytes.len() != 68 {
        return None;
    }
    if read_u64(bytes, 0)? != 4 {
        return None;
    }
    if &bytes[8..12] != b"ZNC2" {
        return None;
    }
    let endpoint = read_u64(bytes, 12)?;
    let generation = read_u64(bytes, 20)?;
    let frame_bytes = read_u64(bytes, 28)?;
    let batch_bytes = read_u64(bytes, 36)?;
    let packets = read_u64(bytes, 44)?;
    let rx_queues = read_u64(bytes, 52)?;
    let tx_queues = read_u64(bytes, 60)?;
    if endpoint == 0
        || generation == 0
        || frame_bytes == 0
        || frame_bytes > MAX_FRAME_BYTES
        || batch_bytes == 0
        || batch_bytes > MAX_BATCH_BYTES
        || packets == 0
        || packets > MAX_PACKETS
        || rx_queues == 0
        || rx_queues > MAX_QUEUES
        || tx_queues == 0
        || tx_queues > MAX_QUEUES
    {
        return None;
    }
    Some(Config {
        endpoint,
        generation,
        frame_bytes,
        batch_bytes,
        packets,
        rx_queues,
        tx_queues,
    })
}

pub fn encode_config(config: &Config) -> Vec<u8> {
    let mut out = Vec::with_capacity(68);
    push_u64(&mut out, 4);
    out.extend_from_slice(b"ZNC2");
    push_u64(&mut out, config.endpoint);
    push_u64(&mut out, config.generation);
    push_u64(&mut out, config.frame_bytes);
    push_u64(&mut out, config.batch_bytes);
    push_u64(&mut out, config.packets);
    push_u64(&mut out, config.rx_queues);
    push_u64(&mut out, config.tx_queues);
    out
}

fn parse_batch<'a>(
    batch: &'a [u8],
    config: &Config,
    min_frame_bytes: u64,
) -> Result<Vec<&'a [u8]>, ()> {
    if batch.is_empty() || batch.len() as u64 > config.batch_bytes {
        return Err(());
    }
    let mut frames = Vec::new();
    let mut at = 0usize;
    while at < batch.len() {
        if frames.len() as u64 >= config.packets {
            return Err(());
        }
        let size = read_u64(batch, at).ok_or(())?;
        at += 8;
        if size < min_frame_bytes || size > config.frame_bytes {
            return Err(());
        }
        let size_usize = usize::try_from(size).map_err(|_| ())?;
        let end = at.checked_add(size_usize).ok_or(())?;
        if end > batch.len() {
            return Err(());
        }
        frames.push(&batch[at..end]);
        at = end;
    }
    if frames.is_empty() {
        return Err(());
    }
    Ok(frames)
}

fn encode_batch(frames: &[Vec<u8>], total: u64) -> Vec<u8> {
    let mut out = Vec::with_capacity(total as usize);
    for frame in frames {
        push_u64(&mut out, frame.len() as u64);
        out.extend_from_slice(frame);
    }
    out
}

fn link_reply(config: &Config, mac: u64, up: bool, internal: bool) -> Vec<u8> {
    let mtu = if internal { config.frame_bytes } else { config.frame_bytes.saturating_sub(ETH_HEADER) };
    let mut out = Vec::with_capacity(40);
    push_u64(&mut out, STATUS_OK);
    push_u64(&mut out, if up { 1 } else { 0 });
    push_u64(&mut out, mtu);
    push_u64(&mut out, mac);
    push_u64(&mut out, u64::from(internal));
    out
}

#[derive(Default)]
pub(crate) struct Counters {
    tx_frames: u64,
    rx_frames: u64,
    tx_by_queue: HashMap<u64, u64>,
    rx_by_queue: HashMap<u64, u64>,
}

fn tx_reply(ok: bool, frames: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(16);
    push_u64(&mut out, if ok { STATUS_OK } else { STATUS_INVALID });
    push_u64(&mut out, frames as u64);
    out
}

fn stats_reply(status: u64, tx: u64, rx: u64, dropped: u64, backlog: u64) -> Vec<u8> {
    let mut out = Vec::with_capacity(40);
    push_u64(&mut out, status);
    push_u64(&mut out, tx);
    push_u64(&mut out, rx);
    push_u64(&mut out, dropped);
    push_u64(&mut out, backlog);
    out
}

fn port_error_reply(error: PortError) -> Vec<u8> {
    match error {
        PortError::BadArg(_) => error_reply(STATUS_INVALID),
        PortError::Lost => error_reply(STATUS_LOST),
        PortError::Io(text) => {
            radio::log_failure(&text);
            error_reply(STATUS_IO)
        }
    }
}

pub(crate) fn process_request(
    message: &[u8],
    shared_batch: Option<&Arc<Vec<u8>>>,
    config: &Config,
    backend: &mut dyn PortBackend,
    counters: &mut Counters,
) -> Vec<u8> {
    let Some(op) = read_u64(message, 0) else {
        return error_reply(STATUS_INVALID);
    };
    backend.set_rx_queues(config.rx_queues);
    if config.rx_queues > 1 {
        backend.enable_rx_hash();
    }
    match op {
        OP_LINK => {
            if message.len() != 8 {
                return error_reply(STATUS_INVALID);
            }
            link_reply(
                config,
                backend.link_mac(config.endpoint),
                backend.link_up(),
                backend.kind() == 0,
            )
        }
        OP_TX | OP_TX_QUEUE => {
            let (queue, length, batch_bytes) = if op == OP_TX_QUEUE {
                if message.len() < 24 {
                    return error_reply(STATUS_INVALID);
                }
                let Some(queue) = read_u64(message, 8) else {
                    return error_reply(STATUS_INVALID);
                };
                let Some(length) = read_u64(message, 16) else {
                    return error_reply(STATUS_INVALID);
                };
                (queue, length, &message[24..])
            } else {
                if message.len() < 16 {
                    return error_reply(STATUS_INVALID);
                }
                let Some(length) = read_u64(message, 8) else {
                    return error_reply(STATUS_INVALID);
                };
                (1, length, &message[16..])
            };
            if queue == 0 || queue > config.tx_queues {
                return error_reply(STATUS_INVALID);
            }
            if length != batch_bytes.len() as u64 {
                return error_reply(STATUS_INVALID);
            }
            let min_frame = backend.min_tx_frame_bytes();
            let Ok(frames) = parse_batch(batch_bytes, config, min_frame) else {
                return error_reply(STATUS_INVALID);
            };
            let tx_frames: Vec<TxFrame<'_>> = frames
                .iter()
                .map(|frame| TxFrame {
                    bytes: frame,
                    offset: shared_batch.map_or(0, |batch| {
                        frame.as_ptr() as usize - batch.as_ptr() as usize
                    }),
                })
                .collect();
            match backend.tx(queue, &tx_frames, shared_batch) {
                Ok(_accepted) => {
                    let accepted = frames.len() as u64;
                    counters.tx_frames = counters.tx_frames.saturating_add(accepted);
                    let entry = counters.tx_by_queue.entry(queue).or_insert(0);
                    *entry = entry.saturating_add(accepted);
                    tx_reply(true, frames.len())
                }
                Err(error) => port_error_reply(error),
            }
        }
        OP_RX | OP_RX_QUEUE => {
            let (queue, limit, wait_ms) = if op == OP_RX_QUEUE {
                if message.len() != 24 && message.len() != 32 {
                    return error_reply(STATUS_INVALID);
                }
                let (Some(queue), Some(limit)) = (read_u64(message, 8), read_u64(message, 16)) else {
                    return error_reply(STATUS_INVALID);
                };
                let wait_ms = if message.len() == 32 {
                    match read_u64(message, 24) {
                        Some(value) => value.min(MAX_RX_WAIT_MS),
                        None => return error_reply(STATUS_INVALID),
                    }
                } else {
                    0
                };
                (queue, limit, wait_ms)
            } else {
                if message.len() != 16 && message.len() != 24 {
                    return error_reply(STATUS_INVALID);
                }
                let Some(limit) = read_u64(message, 8) else {
                    return error_reply(STATUS_INVALID);
                };
                let wait_ms = if message.len() == 24 {
                    match read_u64(message, 16) {
                        Some(value) => value.min(MAX_RX_WAIT_MS),
                        None => return error_reply(STATUS_INVALID),
                    }
                } else {
                    0
                };
                (1, limit, wait_ms)
            };
            if queue == 0 || queue > config.rx_queues {
                return error_reply(STATUS_INVALID);
            }
            match backend.rx(
                queue,
                limit,
                wait_ms,
                config.packets,
                config.frame_bytes,
            ) {
                PortRx::Frames(frames) => {
                    let total: u64 = frames
                        .iter()
                        .map(|frame| 8u64.saturating_add(frame.len() as u64))
                        .sum();
                    let received = frames.len() as u64;
                    counters.rx_frames = counters.rx_frames.saturating_add(received);
                    let entry = counters.rx_by_queue.entry(queue).or_insert(0);
                    *entry = entry.saturating_add(received);
                    let mut out = RX_REPLY_SCRATCH.with(|cell| {
                        let mut scratch = cell.borrow_mut();
                        scratch.clear();
                        std::mem::take(&mut *scratch)
                    });
                    let needed = 16usize.saturating_add(total as usize);
                    if out.capacity() < needed {
                        out.reserve(needed - out.len());
                    }
                    push_u64(&mut out, STATUS_OK);
                    push_u64(&mut out, total);
                    for frame in &frames {
                        push_u64(&mut out, frame.len() as u64);
                        out.extend_from_slice(frame.as_slice());
                    }
                    out
                }
                PortRx::Again => error_reply(STATUS_AGAIN),
                PortRx::Small(needed) => {
                    let _ = needed;
                    error_reply(STATUS_SMALL)
                }
                PortRx::Invalid => error_reply(STATUS_INVALID),
                PortRx::Lost => error_reply(STATUS_LOST),
                PortRx::Io(text) => {
                    radio::log_failure(&text);
                    error_reply(STATUS_IO)
                }
            }
        }
        OP_STATS => {
            if message.len() != 8 {
                return error_reply(STATUS_INVALID);
            }
            match backend.stats() {
                Ok((dropped, backlog)) => stats_reply(
                    STATUS_OK,
                    counters.tx_frames,
                    counters.rx_frames,
                    dropped,
                    backlog,
                ),
                Err(error) => port_error_reply(error),
            }
        }
        OP_STATS_QUEUE => {
            if message.len() != 16 {
                return error_reply(STATUS_INVALID);
            }
            let Some(queue) = read_u64(message, 8) else {
                return error_reply(STATUS_INVALID);
            };
            let max_queue = config.rx_queues.max(config.tx_queues);
            if queue == 0 || queue > max_queue {
                return error_reply(STATUS_INVALID);
            }
            match backend.queue_stats(queue) {
                Ok((dropped, backlog)) => {
                    let tx = counters.tx_by_queue.get(&queue).copied().unwrap_or(0);
                    let rx = counters.rx_by_queue.get(&queue).copied().unwrap_or(0);
                    stats_reply(STATUS_OK, tx, rx, dropped, backlog)
                }
                Err(error) => port_error_reply(error),
            }
        }
        _ => error_reply(STATUS_INVALID),
    }
}

pub fn handle_session(
    stream: &mut TcpStream,
    backend: &mut dyn PortBackend,
) -> io::Result<()> {
    /* First frame is the mandatory ZNC2 configuration. */
    let config = loop {
        let frame = match ws::read_frame(stream)? {
            Some(frame) => frame,
            None => return Ok(()),
        };
        match frame {
            ws::Frame::Binary(bytes) | ws::Frame::Text(bytes) => {
                match decode_config(&bytes) {
                    Some(config) => break config,
                    None => {
                        let _ = ws::write_close(stream);
                        return Ok(());
                    }
                }
            }
            ws::Frame::Ping(payload) => {
                ws::write_pong(stream, &payload)?;
            }
            ws::Frame::Pong => {}
            ws::Frame::Close => {
                let _ = ws::write_close(stream);
                return Ok(());
            }
        }
    };
    backend.set_rx_queues(config.rx_queues);
    if config.rx_queues > 1 {
        backend.enable_rx_hash();
    }
    let mut counters = Counters::default();
    let mut pool: Vec<Arc<Vec<u8>>> = Vec::new();
    loop {
        let frame = match ws::read_frame_pooled(stream, &mut pool)? {
            Some(frame) => frame,
            None => break,
        };
        match frame {
            ws::PooledFrame::Data { bytes, length, .. } => {
                let shared = bytes;
                let reply = process_request(
                    &shared[..length],
                    Some(&shared),
                    &config,
                    backend,
                    &mut counters,
                );
                ws::write_binary(stream, &reply)?;
                RX_REPLY_SCRATCH.with(|cell| {
                    let mut scratch = cell.borrow_mut();
                    if reply.capacity() > scratch.capacity() {
                        *scratch = reply;
                    }
                });
                if pool.len() < 8 {
                    pool.push(shared);
                }
            }
            ws::PooledFrame::Ping(payload) => {
                ws::write_pong(stream, &payload)?;
            }
            ws::PooledFrame::Pong => {}
            ws::PooledFrame::Close => {
                let _ = ws::write_close(stream);
                break;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::port::VirtualEndpoint;
    use crate::switch::VirtualSwitch;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    fn process(
        message: &[u8],
        config: &Config,
        port: usize,
        switch: &Arc<Mutex<VirtualSwitch>>,
        counters: &mut Counters,
    ) -> Vec<u8> {
        let mut backend = VirtualEndpoint::new(Arc::clone(switch), port);
        process_request(message, None, config, &mut backend, counters)
    }

    fn config() -> Config {
        Config {
            endpoint: 7,
            generation: 3,
            frame_bytes: 4096,
            batch_bytes: 65536,
            packets: 64,
            rx_queues: 8,
            tx_queues: 8,
        }
    }

    fn frame(tag: u8, length: usize) -> Vec<u8> {
        let mut out = vec![0u8; length];
        out[..6].copy_from_slice(&[0xff; 6]);
        out[6] = 0x02;
        out[12] = 0x08;
        out[13] = 0x00;
        out[14] = tag;
        out
    }

    #[test]
    fn config_round_trip_and_bounds() {
        let cfg = config();
        let bytes = encode_config(&cfg);
        assert_eq!(bytes.len(), 68);
        assert_eq!(decode_config(&bytes), Some(cfg));
        let mut bad = bytes.clone();
        bad[0] = 5;
        assert_eq!(decode_config(&bad), None);
        assert_eq!(decode_config(&bytes[..67]), None);
        let mut zero = bytes.clone();
        zero[28..36].copy_from_slice(&0u64.to_le_bytes());
        assert_eq!(decode_config(&zero), None);
    }

    #[test]
    fn tx_rx_batch_link_and_stats_are_binary_compatible() {
        let switch = Arc::new(Mutex::new(VirtualSwitch::new()));
        let (a, b) = {
            let mut guard = switch.lock().unwrap();
            (guard.register(), guard.register())
        };
        let cfg = Config { rx_queues: 1, ..config() };
        let mut ca = Counters::default();
        let mut cb = Counters::default();

        let link = process(&[1, 0, 0, 0, 0, 0, 0, 0], &cfg, a, &switch, &mut ca);
        assert_eq!(link.len(), 40);
        assert_eq!(read_u64(&link, 0), Some(STATUS_OK));
        assert_eq!(read_u64(&link, 8), Some(1));
        assert_eq!(read_u64(&link, 16), Some(4082));
        assert_eq!(read_u64(&link, 32), Some(0));

        let f1 = frame(1, 32);
        let f2 = frame(2, 40);
        let mut batch = Vec::new();
        push_u64(&mut batch, f1.len() as u64);
        batch.extend_from_slice(&f1);
        push_u64(&mut batch, f2.len() as u64);
        batch.extend_from_slice(&f2);
        let mut tx = Vec::new();
        push_u64(&mut tx, OP_TX);
        push_u64(&mut tx, batch.len() as u64);
        tx.extend_from_slice(&batch);
        let tx_reply = process(&tx, &cfg, a, &switch, &mut ca);
        assert_eq!(read_u64(&tx_reply, 0), Some(STATUS_OK));
        assert_eq!(read_u64(&tx_reply, 8), Some(2));
        assert_eq!(ca.tx_frames, 2);

        let rx_req = {
            let mut out = Vec::new();
            push_u64(&mut out, OP_RX);
            push_u64(&mut out, 4096);
            out
        };
        let rx_reply = process(&rx_req, &cfg, b, &switch, &mut cb);
        assert_eq!(read_u64(&rx_reply, 0), Some(STATUS_OK));
        assert_eq!(read_u64(&rx_reply, 8), Some(batch.len() as u64));
        assert_eq!(&rx_reply[16..], &batch[..]);
        assert_eq!(cb.rx_frames, 2);

        let again = process(&rx_req, &cfg, b, &switch, &mut cb);
        assert_eq!(read_u64(&again, 0), Some(STATUS_AGAIN));

        let mut small_req = Vec::new();
        push_u64(&mut small_req, OP_RX);
        push_u64(&mut small_req, 8 + 31);
        process(&tx, &cfg, a, &switch, &mut ca);
        let small = process(&small_req, &cfg, b, &switch, &mut cb);
        assert_eq!(read_u64(&small, 0), Some(STATUS_SMALL));

        let stats_req = [4, 0, 0, 0, 0, 0, 0, 0];
        let stats = process(&stats_req, &cfg, b, &switch, &mut cb);
        assert_eq!(stats.len(), 40);
        assert_eq!(read_u64(&stats, 0), Some(STATUS_OK));
        assert_eq!(read_u64(&stats, 16), Some(2)); // rxFrames
        assert_eq!(read_u64(&stats, 24), Some(0)); // dropped
        assert_eq!(read_u64(&stats, 32), Some(2)); // both small-rejected frames remain queued

        let bad_tx = {
            let mut out = Vec::new();
            push_u64(&mut out, OP_TX);
            push_u64(&mut out, 8);
            push_u64(&mut out, 100); // truncated frame
            out
        };
        let bad = process(&bad_tx, &cfg, a, &switch, &mut ca);
        assert_eq!(read_u64(&bad, 0), Some(STATUS_INVALID));
    }

    fn rx_request(limit: u64, wait_ms: Option<u64>) -> Vec<u8> {
        let mut out = Vec::new();
        push_u64(&mut out, OP_RX);
        push_u64(&mut out, limit);
        if let Some(wait) = wait_ms {
            push_u64(&mut out, wait);
        }
        out
    }

    #[test]
    fn rx_wait_times_out_then_wakes_on_frame() {
        let switch = Arc::new(Mutex::new(VirtualSwitch::new()));
        let (a, b) = {
            let mut guard = switch.lock().unwrap();
            (guard.register(), guard.register())
        };
        let cfg = Config { rx_queues: 1, ..config() };
        let ca = Counters::default();
        let mut cb = Counters::default();

        let started = Instant::now();
        let timeout = process(&rx_request(4096, Some(40)), &cfg, b, &switch, &mut cb);
        let elapsed = started.elapsed();
        assert_eq!(read_u64(&timeout, 0), Some(STATUS_AGAIN));
        assert!(elapsed >= Duration::from_millis(25), "quick timeout: {:?}", elapsed);
        assert!(elapsed < Duration::from_millis(1000), "slow timeout: {:?}", elapsed);

        let wake_switch = Arc::clone(&switch);
        let sender = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(30));
            let frame = frame(9, 32);
            let mut batch = Vec::new();
            push_u64(&mut batch, frame.len() as u64);
            batch.extend_from_slice(&frame);
            let mut tx = Vec::new();
            push_u64(&mut tx, OP_TX);
            push_u64(&mut tx, batch.len() as u64);
            tx.extend_from_slice(&batch);
            let mut sender_counters = Counters::default();
            let reply = process(&tx, &config(), a, &wake_switch, &mut sender_counters);
            assert_eq!(read_u64(&reply, 0), Some(STATUS_OK));
            frame
        });
        let wait_started = Instant::now();
        let woke = process(&rx_request(4096, Some(1000)), &cfg, b, &switch, &mut cb);
        let wait_elapsed = wait_started.elapsed();
        let sent = sender.join().unwrap();
        assert_eq!(read_u64(&woke, 0), Some(STATUS_OK));
        assert_eq!(read_u64(&woke, 8), Some(40));
        assert_eq!(&woke[24..], &sent[..]);
        assert_eq!(cb.rx_frames, 1);
        assert!(wait_elapsed >= Duration::from_millis(20), "woke too early: {:?}", wait_elapsed);
        assert!(wait_elapsed < Duration::from_millis(800), "woke too late: {:?}", wait_elapsed);
        assert_eq!(ca.tx_frames, 0);
    }

    #[test]
    fn rx_wait_respects_shaped_delivery_schedule() {
        use crate::switch::LinkShape;
        let switch = Arc::new(Mutex::new(VirtualSwitch::new()));
        {
            let mut guard = switch.lock().unwrap();
            guard.set_link_shape(LinkShape {
                one_way: Duration::from_millis(20),
                rate_mbit: None,
                loss_ppm: 0,
            });
        }
        let (a, b) = {
            let mut guard = switch.lock().unwrap();
            (guard.register(), guard.register())
        };
        let cfg = config();
        let mut ca = Counters::default();
        let mut cb = Counters::default();
        let sent = frame(5, 32);
        let mut batch = Vec::new();
        push_u64(&mut batch, sent.len() as u64);
        batch.extend_from_slice(&sent);
        let mut tx = Vec::new();
        push_u64(&mut tx, OP_TX);
        push_u64(&mut tx, batch.len() as u64);
        tx.extend_from_slice(&batch);
        let reply = process(&tx, &cfg, a, &switch, &mut ca);
        assert_eq!(read_u64(&reply, 0), Some(STATUS_OK));

        let started = Instant::now();
        let woke = process(&rx_request(4096, Some(1000)), &cfg, b, &switch, &mut cb);
        let elapsed = started.elapsed();
        assert_eq!(read_u64(&woke, 0), Some(STATUS_OK));
        assert_eq!(&woke[24..], &sent[..]);
        assert!(elapsed >= Duration::from_millis(15), "shaped rx woke too early: {:?}", elapsed);
        assert!(elapsed < Duration::from_millis(800), "shaped rx woke too late: {:?}", elapsed);
    }

    fn flow_frame(seq: u32, length: usize, dst_port: u16) -> Vec<u8> {
        let mut out = vec![0u8; length.max(54)];
        out[0..6].copy_from_slice(&[0x02, 0, 0, 0, 0, 1]);
        out[6..12].copy_from_slice(&[0x02, 0, 0, 0, 0, 2]);
        out[12] = 0x08;
        out[13] = 0x00;
        out[14] = 0x45;
        out[23] = 6;
        out[26..30].copy_from_slice(&[10, 0, 0, 2]);
        out[30..34].copy_from_slice(&[10, 0, 0, 1]);
        out[34..36].copy_from_slice(&4444u16.to_be_bytes());
        out[36..38].copy_from_slice(&dst_port.to_be_bytes());
        out[38..42].copy_from_slice(&seq.to_be_bytes());
        if length > 54 {
            out[54] = (seq & 0xff) as u8;
            out[length - 1] = (length & 0xff) as u8;
        }
        out
    }

    fn tx_queue_request(queue: u64, frames: &[Vec<u8>]) -> Vec<u8> {
        let mut batch = Vec::new();
        for frame in frames {
            push_u64(&mut batch, frame.len() as u64);
            batch.extend_from_slice(frame);
        }
        let mut out = Vec::new();
        push_u64(&mut out, OP_TX_QUEUE);
        push_u64(&mut out, queue);
        push_u64(&mut out, batch.len() as u64);
        out.extend_from_slice(&batch);
        out
    }

    fn rx_queue_request(queue: u64, limit: u64, wait_ms: Option<u64>) -> Vec<u8> {
        let mut out = Vec::new();
        push_u64(&mut out, OP_RX_QUEUE);
        push_u64(&mut out, queue);
        push_u64(&mut out, limit);
        if let Some(wait) = wait_ms {
            push_u64(&mut out, wait);
        }
        out
    }

    fn stats_queue_request(queue: u64) -> Vec<u8> {
        let mut out = Vec::new();
        push_u64(&mut out, OP_STATS_QUEUE);
        push_u64(&mut out, queue);
        out
    }

    #[test]
    fn queued_tx_rx_keep_flow_order_mixed_sizes_and_per_queue_stats() {
        let switch = Arc::new(Mutex::new(VirtualSwitch::new()));
        let (a, b) = {
            let mut guard = switch.lock().unwrap();
            (guard.register(), guard.register())
        };
        let cfg = config();
        let mut ca = Counters::default();
        let mut cb = Counters::default();

        /* Enable explicit RX steering before any frame arrives. */
        let enabled = process(&rx_queue_request(1, 65536, None), &cfg, b, &switch, &mut cb);
        assert_eq!(read_u64(&enabled, 0), Some(STATUS_AGAIN));

        let frames = vec![
            flow_frame(1, 54, 7000),
            flow_frame(2, 1500, 7000),
            flow_frame(3, 4096, 7000),
            flow_frame(4, 257, 7000),
        ];
        let tx = tx_queue_request(5, &frames);
        let sent = process(&tx, &cfg, a, &switch, &mut ca);
        assert_eq!(read_u64(&sent, 0), Some(STATUS_OK));
        assert_eq!(read_u64(&sent, 8), Some(4));
        assert_eq!(ca.tx_frames, 4);
        assert_eq!(ca.tx_by_queue.get(&5), Some(&4));

        let mut active_queue = 0u64;
        for queue in 1..=8u64 {
            let reply = process(&stats_queue_request(queue), &cfg, b, &switch, &mut cb);
            assert_eq!(read_u64(&reply, 0), Some(STATUS_OK));
            let backlog = read_u64(&reply, 32).unwrap();
            if backlog > 0 {
                assert_eq!(active_queue, 0, "same flow must stay on one RX queue");
                active_queue = queue;
                assert_eq!(backlog, 4);
            }
        }
        assert!(active_queue > 0);

        let rx = process(&rx_queue_request(active_queue, 65536, None), &cfg, b, &switch, &mut cb);
        assert_eq!(read_u64(&rx, 0), Some(STATUS_OK));
        let batch_len = read_u64(&rx, 8).unwrap() as usize;
        assert_eq!(batch_len, rx.len() - 16);
        let taken = parse_batch(&rx[16..], &cfg, ETH_HEADER).unwrap();
        assert_eq!(taken.len(), 4);
        for (index, frame_bytes) in taken.iter().enumerate() {
            assert_eq!(frame_bytes.len(), frames[index].len());
            assert_eq!(*frame_bytes, frames[index].as_slice());
        }

        let stats = process(&stats_queue_request(active_queue), &cfg, b, &switch, &mut cb);
        assert_eq!(read_u64(&stats, 8), Some(0));
        assert_eq!(read_u64(&stats, 16), Some(4));
        assert_eq!(read_u64(&stats, 32), Some(0));

        /* Different flows can occupy different RX queues and preserve order. */
        let mut used = std::collections::BTreeSet::new();
        for port in 8000..8032u32 {
            let one = flow_frame(port, 80, port as u16);
            let reply = process(&tx_queue_request(2, &[one]), &cfg, a, &switch, &mut ca);
            assert_eq!(read_u64(&reply, 0), Some(STATUS_OK));
        }
        for queue in 1..=8u64 {
            let reply = process(&stats_queue_request(queue), &cfg, b, &switch, &mut cb);
            let backlog = read_u64(&reply, 32).unwrap();
            if backlog > 0 {
                used.insert(queue);
                let drain = process(&rx_queue_request(queue, 65536, None), &cfg, b, &switch, &mut cb);
                assert_eq!(read_u64(&drain, 0), Some(STATUS_OK));
                let taken = parse_batch(&drain[16..], &cfg, ETH_HEADER).unwrap();
                assert_eq!(taken.len() as u64, backlog);
            }
        }
        assert!(used.len() >= 2, "32 flows should spread over at least two RX queues");
    }

    #[test]
    fn queued_ops_reject_bad_queue_keep_one_mebibyte_frame_and_report_lost() {
        let switch = Arc::new(Mutex::new(VirtualSwitch::new()));
        let (a, b) = {
            let mut guard = switch.lock().unwrap();
            (guard.register(), guard.register())
        };
        let mut cfg = config();
        cfg.frame_bytes = 1024 * 1024;
        cfg.batch_bytes = 4 * 1024 * 1024;
        cfg.packets = 16;
        let mut ca = Counters::default();
        let mut cb = Counters::default();
        let _ = process(&rx_queue_request(1, 65536, None), &cfg, b, &switch, &mut cb);

        let bad_tx_queue = process(&tx_queue_request(0, &[flow_frame(1, 64, 7000)]), &cfg, a, &switch, &mut ca);
        assert_eq!(read_u64(&bad_tx_queue, 0), Some(STATUS_INVALID));
        let bad_tx_queue_hi = process(&tx_queue_request(9, &[flow_frame(1, 64, 7000)]), &cfg, a, &switch, &mut ca);
        assert_eq!(read_u64(&bad_tx_queue_hi, 0), Some(STATUS_INVALID));
        assert_eq!(read_u64(&process(&rx_queue_request(0, 64, None), &cfg, b, &switch, &mut cb), 0), Some(STATUS_INVALID));
        assert_eq!(read_u64(&process(&rx_queue_request(9, 64, None), &cfg, b, &switch, &mut cb), 0), Some(STATUS_INVALID));
        assert_eq!(read_u64(&process(&stats_queue_request(9), &cfg, b, &switch, &mut cb), 0), Some(STATUS_INVALID));

        let big = flow_frame(9, 1024 * 1024, 7000);
        let sent = process(&tx_queue_request(3, &[big.clone()]), &cfg, a, &switch, &mut ca);
        assert_eq!(read_u64(&sent, 0), Some(STATUS_OK));
        let mut queue = 0u64;
        for candidate in 1..=8u64 {
            let stats = process(&stats_queue_request(candidate), &cfg, b, &switch, &mut cb);
            if read_u64(&stats, 32) == Some(1) {
                queue = candidate;
                break;
            }
        }
        assert!(queue > 0);
        let rx = process(&rx_queue_request(queue, 1024 * 1024 + 8, None), &cfg, b, &switch, &mut cb);
        assert_eq!(read_u64(&rx, 0), Some(STATUS_OK));
        assert_eq!(rx.len(), 16 + 8 + big.len());
        assert_eq!(&rx[24..], big.as_slice());

        assert_eq!(read_u64(&process(&tx_queue_request(1, &[flow_frame(1, 64, 1)]), &cfg, 999, &switch, &mut ca), 0), Some(STATUS_LOST));
        assert_eq!(read_u64(&process(&rx_queue_request(1, 64, None), &cfg, 999, &switch, &mut cb), 0), Some(STATUS_LOST));
        assert_eq!(read_u64(&process(&stats_queue_request(1), &cfg, 999, &switch, &mut cb), 0), Some(STATUS_LOST));
    }

    #[test]
    fn loopback_queue_overflow_drops_oldest_and_counts_per_queue() {
        let switch = Arc::new(Mutex::new(VirtualSwitch::new()));
        let port = {
            let mut guard = switch.lock().unwrap();
            let port = guard.register();
            guard.set_rx_queues(port, 1);
            guard.set_loopback(port, true);
            port
        };
        let mut cfg = config();
        cfg.rx_queues = 1;
        cfg.tx_queues = 1;
        let mut counters = Counters::default();
        for batch_index in 0..5u32 {
            let frames: Vec<Vec<u8>> = (0..60u32)
                .map(|index| frame((batch_index * 60 + index) as u8, 32))
                .collect();
            let reply = process(&tx_queue_request(1, &frames), &cfg, port, &switch, &mut counters);
            assert_eq!(read_u64(&reply, 0), Some(STATUS_OK));
        }
        assert_eq!(counters.tx_frames, 300);
        let stats = process(&stats_queue_request(1), &cfg, port, &switch, &mut counters);
        assert_eq!(read_u64(&stats, 0), Some(STATUS_OK));
        assert_eq!(read_u64(&stats, 8), Some(300));
        assert_eq!(read_u64(&stats, 16), Some(0));
        assert_eq!(read_u64(&stats, 24), Some(44));
        assert_eq!(read_u64(&stats, 32), Some(256));
        let mut drained = Vec::new();
        for _ in 0..4 {
            let rx = process(&rx_queue_request(1, 8192, None), &cfg, port, &switch, &mut counters);
            assert_eq!(read_u64(&rx, 0), Some(STATUS_OK));
            drained.extend(parse_batch(&rx[16..], &cfg, ETH_HEADER).unwrap().into_iter().map(|bytes| bytes.to_vec()));
        }
        assert_eq!(drained.len(), 256);
        assert_eq!(drained[0], frame(44, 32));
        assert_eq!(drained[255], frame(43, 32));
    }

    #[test]
    fn rx_wait_returns_queued_frame_immediately_and_rejects_tail() {
        let switch = Arc::new(Mutex::new(VirtualSwitch::new()));
        let (a, b) = {
            let mut guard = switch.lock().unwrap();
            (guard.register(), guard.register())
        };
        let cfg = config();
        let ca = Counters::default();
        let mut cb = Counters::default();
        let frame = frame(4, 24);
        {
            let mut guard = switch.lock().unwrap();
            guard.offer(a, &frame);
        }
        let started = Instant::now();
        let reply = process(&rx_request(4096, Some(1000)), &cfg, b, &switch, &mut cb);
        let elapsed = started.elapsed();
        assert_eq!(read_u64(&reply, 0), Some(STATUS_OK));
        assert_eq!(read_u64(&reply, 8), Some(32));
        assert_eq!(&reply[24..], &frame[..]);
        assert!(elapsed < Duration::from_millis(300), "queued rx waited: {:?}", elapsed);
        assert_eq!(cb.rx_frames, 1);

        let bad_len = {
            let mut out = rx_request(4096, Some(0));
            out.push(1);
            out
        };
        let rejected = process(&bad_len, &cfg, b, &switch, &mut cb);
        assert_eq!(read_u64(&rejected, 0), Some(STATUS_INVALID));
        assert_eq!(ca.tx_frames, 0);
    }

    fn radio_wire(text: &str) -> crate::wire::Wire {
        let mut wire = crate::wire::Wire::loopback();
        wire.configure(text).unwrap();
        wire
    }

    fn rx_frames(reply: &[u8], cfg: &Config) -> Vec<Vec<u8>> {
        assert_eq!(read_u64(reply, 0), Some(STATUS_OK));
        let batch = &reply[16..];
        assert_eq!(read_u64(reply, 8), Some(batch.len() as u64));
        parse_batch(batch, cfg, 1)
            .unwrap()
            .into_iter()
            .map(|frame| frame.to_vec())
            .collect()
    }

    #[test]
    fn radio_data_session_link_reports_station_and_hides_control_frames() {
        use crate::port::{RadioGate, SessionPort};
        use crate::radio::{override_host, Script};

        let script = Script::new();
        *script.current_bssid.lock().unwrap() = Ok([0x10, 0x20, 0x30, 0x40, 0x50, 0x60]);
        let _guard = override_host(Arc::clone(&script));
        let cfg = config();
        let switch = Arc::new(Mutex::new(VirtualSwitch::new()));
        let gate = Arc::new(RadioGate::new());
        let mut session = SessionPort::open(&switch, &gate, "radio:data", cfg.endpoint, Duration::ZERO).unwrap();
        let backend = session.backend_mut();
        let mut counters = Counters::default();
        let link = process_request(&OP_LINK.to_le_bytes(), None, &cfg, backend, &mut counters);
        assert_eq!(read_u64(&link, 8), Some(1));
        assert_eq!(read_u64(&link, 24), Some(0x0200_5a52_4157));
        assert_eq!(read_u64(&link, 32), Some(0));
        let rx = process_request(&rx_request(4096, None), None, &cfg, backend, &mut counters);
        assert_eq!(read_u64(&rx, 0), Some(STATUS_AGAIN));
        assert!(script.connect_ssid.lock().unwrap().is_empty());
    }

    #[test]
    fn radio_scan_link_station_data_and_rx_wait_through_znc2() {
        use crate::port::StandalonePort;
        use crate::radio::{override_host, Bss, Script};

        let script = Script::new();
        let bssid = [0x10, 0x20, 0x30, 0x40, 0x50, 0x60];
        *script.scan_result.lock().unwrap() = Ok(vec![Bss {
            bssid,
            channel: 6,
            rssi_dbm: -40,
            ssid: b"lab".to_vec(),
        }]);
        *script.current_bssid.lock().unwrap() = Ok(bssid);
        let _guard = override_host(Arc::clone(&script));
        let cfg = Config { rx_queues: 1, ..config() };

        let mut backend = StandalonePort::new(radio_wire("radio:scan"), cfg.endpoint);
        let mut counters = Counters::default();
        let link = process_request(&[1, 0, 0, 0, 0, 0, 0, 0], None, &cfg, &mut backend, &mut counters);
        assert_eq!(read_u64(&link, 0), Some(STATUS_OK));
        assert_eq!(read_u64(&link, 8), Some(0), "unlinked radio reports link down");
        let scan = process_request(&rx_request(4096, None), None, &cfg, &mut backend, &mut counters);
        assert_eq!(
            rx_frames(&scan, &cfg),
            vec![vec![1, 0, 0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 6, 0xd8, 3, b'l', b'a', b'b']]
        );
        assert_eq!(counters.rx_frames, 1);

        let mut backend = StandalonePort::new(radio_wire("radio:link"), cfg.endpoint);
        let mut counters = Counters::default();
        let link = process_request(&[1, 0, 0, 0, 0, 0, 0, 0], None, &cfg, &mut backend, &mut counters);
        assert_eq!(read_u64(&link, 8), Some(1), "linked radio reports link up");
        let indications = process_request(&rx_request(4096, None), None, &cfg, &mut backend, &mut counters);
        assert_eq!(
            rx_frames(&indications, &cfg),
            vec![
                vec![3, 0, 0x10, 0x20, 0x30, 0x40, 0x50, 0x60],
                vec![4, 0, 0x02, 0x00, 0x5a, 0x52, 0x41, 0x57],
            ]
        );
        assert!(script.connect_ssid.lock().unwrap().is_empty(), "radio:link must not connect");

        let ethernet = frame(1, 60);
        let sent = process_request(
            &tx_queue_request(1, &[ethernet.clone()]),
            None,
            &cfg,
            &mut backend,
            &mut counters,
        );
        assert_eq!(read_u64(&sent, 0), Some(STATUS_OK));
        assert_eq!(script.ethernet_tx.lock().unwrap().as_slice(), &[ethernet]);
        assert_eq!(counters.tx_frames, 1);

        let wake = frame(9, 64);
        let wake_script = Arc::clone(&script);
        let wake_frame = wake.clone();
        let sender = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(25));
            wake_script.push_ethernet(wake_frame);
        });
        let started = Instant::now();
        let woke = process_request(
            &rx_request(4096, Some(1000)),
            None,
            &cfg,
            &mut backend,
            &mut counters,
        );
        let elapsed = started.elapsed();
        sender.join().unwrap();
        assert_eq!(rx_frames(&woke, &cfg), vec![wake]);
        assert!(elapsed >= Duration::from_millis(10), "radio rx woke too early: {elapsed:?}");
        assert!(elapsed < Duration::from_millis(800), "radio rx woke too late: {elapsed:?}");
        assert_eq!(counters.rx_frames, 3);

        let stats_request = [4, 0, 0, 0, 0, 0, 0, 0];
        let stats = process_request(&stats_request, None, &cfg, &mut backend, &mut counters);
        assert_eq!(read_u64(&stats, 0), Some(STATUS_OK));
        assert_eq!(read_u64(&stats, 8), Some(1));
        assert_eq!(read_u64(&stats, 16), Some(3));
        assert_eq!(read_u64(&stats, 32), Some(0));
        let queue_stats = process_request(&stats_queue_request(1), None, &cfg, &mut backend, &mut counters);
        assert_eq!(read_u64(&queue_stats, 8), Some(1));
        assert_eq!(read_u64(&queue_stats, 16), Some(3));
    }

    #[test]
    fn radio_join_control_frame_stays_local_before_link() {
        use crate::port::StandalonePort;
        use crate::radio::{override_host, Script};

        let script = Script::new();
        let _guard = override_host(Arc::clone(&script));
        let cfg = Config { rx_queues: 1, ..config() };
        let mut backend = StandalonePort::new(radio_wire("radio"), cfg.endpoint);
        let mut counters = Counters::default();
        let join = vec![2, 0, 3, b'l', b'a', b'b'];
        let sent = process_request(
            &tx_queue_request(1, &[join.clone()]),
            None,
            &cfg,
            &mut backend,
            &mut counters,
        );
        assert_eq!(read_u64(&sent, 0), Some(STATUS_OK), "short join control frame is accepted on radio");
        assert_eq!(script.connect_ssid.lock().unwrap().as_slice(), &[b"lab".to_vec()]);
        assert!(script.ethernet_tx.lock().unwrap().is_empty(), "join control frame must not go to ethernet");
        let link = process_request(&rx_request(4096, Some(100)), None, &cfg, &mut backend, &mut counters);
        assert_eq!(
            rx_frames(&link, &cfg),
            vec![
                vec![3, 0, 0x02, 0x00, 0x00, 0x00, 0x00, 0x21],
                vec![4, 0, 0x02, 0x00, 0x5a, 0x52, 0x41, 0x57],
            ]
        );
        assert_eq!(counters.tx_frames, 1);

        let ethernet = frame(2, 60);
        assert_eq!(
            read_u64(
                &process_request(
                    &tx_queue_request(1, &[ethernet]),
                    None,
                    &cfg,
                    &mut backend,
                    &mut counters,
                ),
                0
            ),
            Some(STATUS_OK)
        );
        assert_eq!(script.ethernet_tx.lock().unwrap().len(), 1);
        assert_eq!(script.connect_ssid.lock().unwrap().len(), 1);
    }

    #[test]
    fn udp_wire_round_trip_and_rx_wait_through_znc2() {
        use crate::port::StandalonePort;
        use crate::wire::Wire;
        use std::net::UdpSocket;

        let peer = UdpSocket::bind("127.0.0.1:0").unwrap();
        let address = peer.local_addr().unwrap();
        let mut wire = Wire::loopback();
        wire.configure(&format!("udp:{address}")).unwrap();
        let cfg = Config { rx_queues: 1, ..config() };
        let mut backend = StandalonePort::new(wire, cfg.endpoint);
        let mut counters = Counters::default();

        let outbound = frame(5, 60);
        let sent = process_request(
            &tx_queue_request(1, &[outbound.clone()]),
            None,
            &cfg,
            &mut backend,
            &mut counters,
        );
        assert_eq!(read_u64(&sent, 0), Some(STATUS_OK));
        peer.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
        let mut buffer = [0u8; 2048];
        let (size, source) = peer.recv_from(&mut buffer).unwrap();
        assert_eq!(&buffer[..size], outbound.as_slice());

        let inbound = frame(6, 64);
        peer.send_to(&inbound, source).unwrap();
        let started = Instant::now();
        let reply = process_request(
            &rx_request(4096, Some(500)),
            None,
            &cfg,
            &mut backend,
            &mut counters,
        );
        let elapsed = started.elapsed();
        assert_eq!(rx_frames(&reply, &cfg), vec![inbound]);
        assert!(elapsed < Duration::from_millis(400), "udp rx wait was too slow: {elapsed:?}");
        assert_eq!(counters.tx_frames, 1);
        assert_eq!(counters.rx_frames, 1);
    }

    #[test]
    fn radio_errors_are_explicit_and_do_not_fall_back() {
        use crate::port::StandalonePort;
        use crate::radio::{data_plane_error, override_host, Script};

        let script = Script::new();
        let _guard = override_host(Arc::clone(&script));
        let cfg = Config { rx_queues: 1, ..config() };

        let mut backend = StandalonePort::new(radio_wire("radio"), cfg.endpoint);
        let mut counters = Counters::default();
        let invalid_raw = frame(3, 32);
        assert_eq!(
            read_u64(
                &process_request(
                    &tx_queue_request(1, &[invalid_raw]),
                    None,
                    &cfg,
                    &mut backend,
                    &mut counters,
                ),
                0
            ),
            Some(STATUS_INVALID)
        );
        for bad in [
            vec![2, 0, 0],
            vec![2, 0, 3, b'l', b'a', b'b', 0],
            vec![2, 0, 33],
        ] {
            assert_eq!(
                read_u64(
                    &process_request(
                        &tx_queue_request(1, &[bad]),
                        None,
                        &cfg,
                        &mut backend,
                        &mut counters,
                    ),
                    0
                ),
                Some(STATUS_INVALID)
            );
        }
        assert!(script.connect_ssid.lock().unwrap().is_empty());
        assert!(script.ethernet_tx.lock().unwrap().is_empty());

        *script.data_result.lock().unwrap() = Err(data_plane_error("Npcap is not installed"));
        let mut backend = StandalonePort::new(radio_wire("radio:link"), cfg.endpoint);
        let mut counters = Counters::default();
        let link = process_request(&[1, 0, 0, 0, 0, 0, 0, 0], None, &cfg, &mut backend, &mut counters);
        assert_eq!(read_u64(&link, 8), Some(0), "data plane failure keeps link down");
        let indication = process_request(&rx_request(4096, None), None, &cfg, &mut backend, &mut counters);
        assert_eq!(rx_frames(&indication, &cfg).len(), 1, "link indication precedes data error");
        assert_eq!(
            read_u64(&process_request(&rx_request(4096, None), None, &cfg, &mut backend, &mut counters), 0),
            Some(STATUS_IO)
        );
        let ethernet = frame(4, 60);
        assert_eq!(
            read_u64(
                &process_request(
                    &tx_queue_request(1, &[ethernet]),
                    None,
                    &cfg,
                    &mut backend,
                    &mut counters,
                ),
                0
            ),
            Some(STATUS_IO)
        );
        assert!(script.ethernet_tx.lock().unwrap().is_empty());
    }
}
