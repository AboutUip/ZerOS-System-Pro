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
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::switch::VirtualSwitch;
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
        if size < ETH_HEADER || size > config.frame_bytes {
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

fn link_reply(config: &Config, port: usize) -> Vec<u8> {
    let mtu = config.frame_bytes.saturating_sub(ETH_HEADER);
    let mac = 0x0200_0000_0000u64 | (port as u64 & 0xffff_ffff);
    let mut out = Vec::with_capacity(40);
    push_u64(&mut out, STATUS_OK);
    push_u64(&mut out, 1); // up
    push_u64(&mut out, mtu);
    push_u64(&mut out, mac);
    push_u64(&mut out, 0); // internal=false (Ethernet link)
    out
}

#[derive(Default)]
struct Counters {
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

fn process(
    message: &[u8],
    config: &Config,
    port: usize,
    switch: &Arc<Mutex<VirtualSwitch>>,
    counters: &mut Counters,
) -> Vec<u8> {
    process_with_shared(message, None, config, port, switch, counters)
}

fn process_with_shared(
    message: &[u8],
    shared_batch: Option<&Arc<Vec<u8>>>,
    config: &Config,
    port: usize,
    switch: &Arc<Mutex<VirtualSwitch>>,
    counters: &mut Counters,
) -> Vec<u8> {
    let Some(op) = read_u64(message, 0) else {
        return error_reply(STATUS_INVALID);
    };
    if let Ok(mut guard) = switch.lock() {
        guard.set_rx_queues(port, config.rx_queues);
        if op == OP_RX_QUEUE {
            guard.enable_rx_hash(port);
        }
    }
    match op {
        OP_LINK => {
            if message.len() != 8 {
                return error_reply(STATUS_INVALID);
            }
            link_reply(config, port)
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
            let Ok(frames) = parse_batch(batch_bytes, config) else {
                return error_reply(STATUS_INVALID);
            };
            let Ok(mut guard) = switch.lock() else {
                return error_reply(STATUS_INVALID);
            };
            if !guard.has_port(port) {
                return error_reply(STATUS_LOST);
            }
            for frame in &frames {
                if let Some(batch) = shared_batch {
                    let offset = frame.as_ptr() as usize - message.as_ptr() as usize;
                    guard.offer_shared(port, Arc::clone(batch), offset, frame.len());
                } else {
                    guard.offer(port, frame);
                }
            }
            drop(guard);
            let accepted = frames.len() as u64;
            counters.tx_frames = counters.tx_frames.saturating_add(accepted);
            let entry = counters.tx_by_queue.entry(queue).or_insert(0);
            *entry = entry.saturating_add(accepted);
            tx_reply(true, frames.len())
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
            let deadline = Instant::now() + Duration::from_millis(wait_ms);
            loop {
                let wake = {
                    let Ok(mut guard) = switch.lock() else {
                        return error_reply(STATUS_INVALID);
                    };
                    if !guard.has_port(port) {
                        return error_reply(STATUS_LOST);
                    }
                    match guard.take_queue_batch_storage(port, queue, limit, config.packets, config.frame_bytes) {
                        Ok(frames) if frames.is_empty() => {
                            if wait_ms == 0 {
                                return error_reply(STATUS_AGAIN);
                            }
                            let now = Instant::now();
                            if now >= deadline {
                                return error_reply(STATUS_AGAIN);
                            }
                            let mut remaining = deadline.saturating_duration_since(now);
                            if let Some(due) = guard.next_delivery(port, queue) {
                                if due > now {
                                    let until_due = due.saturating_duration_since(now);
                                    if until_due < remaining {
                                        remaining = until_due;
                                    }
                                }
                            }
                            match guard.wait_token(port) {
                                Some((version, signal)) => Some((version, signal, remaining)),
                                None => return error_reply(STATUS_LOST),
                            }
                        }
                        Ok(frames) => {
                            let total: u64 = frames
                                .iter()
                                .map(|frame| 8u64.saturating_add(frame.len() as u64))
                                .sum();
                            drop(guard);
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
                            return out;
                        }
                        Err(needed) => {
                            /* Detail is not part of the 8-byte error reply. */
                            if needed == 0 {
                                return error_reply(STATUS_INVALID);
                            }
                            return error_reply(STATUS_SMALL);
                        }
                    }
                };
                if let Some((version, signal, remaining)) = wake {
                    let (lock, condition) = &*signal;
                    let guard = lock
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if *guard == version && !remaining.is_zero() {
                        let _ = condition.wait_timeout_while(guard, remaining, |seen| {
                            *seen == version
                        });
                    }
                }
            }
        }
        OP_STATS => {
            if message.len() != 8 {
                return error_reply(STATUS_INVALID);
            }
            let Ok(guard) = switch.lock() else {
                return error_reply(STATUS_INVALID);
            };
            if !guard.has_port(port) {
                return error_reply(STATUS_LOST);
            }
            let backlog = guard.queue_len(port) as u64;
            let dropped = guard.dropped();
            drop(guard);
            stats_reply(
                STATUS_OK,
                counters.tx_frames,
                counters.rx_frames,
                dropped,
                backlog,
            )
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
            let Ok(guard) = switch.lock() else {
                return error_reply(STATUS_INVALID);
            };
            if !guard.has_port(port) {
                return error_reply(STATUS_LOST);
            }
            let dropped = guard.dropped_for_queue(port, queue);
            let backlog = guard.queue_len_for(port, queue) as u64;
            drop(guard);
            let tx = counters.tx_by_queue.get(&queue).copied().unwrap_or(0);
            let rx = counters.rx_by_queue.get(&queue).copied().unwrap_or(0);
            stats_reply(STATUS_OK, tx, rx, dropped, backlog)
        }
        _ => error_reply(STATUS_INVALID),
    }
}

pub fn handle_session(
    stream: &mut TcpStream,
    switch: &Arc<Mutex<VirtualSwitch>>,
    port: usize,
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
    if let Ok(mut guard) = switch.lock() {
        guard.set_rx_queues(port, config.rx_queues);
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
                let reply = process_with_shared(
                    &shared[..length],
                    Some(&shared),
                    &config,
                    port,
                    switch,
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
    use crate::switch::VirtualSwitch;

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
        let cfg = config();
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
        let cfg = config();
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
        let taken = parse_batch(&rx[16..], &cfg).unwrap();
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
                let taken = parse_batch(&drain[16..], &cfg).unwrap();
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
            drained.extend(parse_batch(&rx[16..], &cfg).unwrap().into_iter().map(|bytes| bytes.to_vec()));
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
}
