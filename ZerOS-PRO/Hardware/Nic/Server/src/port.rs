/* 每个会话的网卡端口。
   虚拟线挂到共享 VirtualSwitch 的端口上；回环、UDP 和 radio 用会话自己的
   QueueSet 和 Wire。两种后端对 ZNC2 暴露同一组能力：队列、批帧、等待、
   统计与发送。配置失败原样返回，不回退到别的线。 */

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use crate::radio;
use crate::switch::{self, FrameStorage, VirtualSwitch, QUEUE_DEPTH};
use crate::wire::{ConfigureError, Wire};

pub const KIND_VIRTUAL: u8 = 2;
const WIRE_MAX_FRAMES_PER_DRAIN: usize = 256;

#[derive(Debug)]
pub enum OpenError {
    BadArg(String),
    Failed(String),
}

impl std::fmt::Display for OpenError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::BadArg(text) | Self::Failed(text) => formatter.write_str(text),
        }
    }
}

#[derive(Debug)]
pub enum PortError {
    BadArg(String),
    Io(String),
    Lost,
}

pub enum PortRx {
    Frames(Vec<FrameStorage>),
    Again,
    Small(u64),
    Invalid,
    Lost,
    Io(String),
}

pub struct TxFrame<'a> {
    pub bytes: &'a [u8],
    pub offset: usize,
}

pub trait PortBackend: Send {
    fn kind(&self) -> u8;
    fn link_mac(&self, endpoint: u64) -> u64;
    fn link_up(&self) -> bool;
    fn min_tx_frame_bytes(&self) -> u64;
    fn set_rx_queues(&mut self, count: u64);
    fn enable_rx_hash(&mut self);
    fn tx(
        &mut self,
        queue: u64,
        frames: &[TxFrame<'_>],
        shared: Option<&Arc<Vec<u8>>>,
    ) -> Result<u64, PortError>;
    fn rx(
        &mut self,
        queue: u64,
        limit: u64,
        wait_ms: u64,
        max_frames: u64,
        frame_bytes: u64,
    ) -> PortRx;
    fn stats(&mut self) -> Result<(u64, u64), PortError>;
    fn queue_stats(&mut self, queue: u64) -> Result<(u64, u64), PortError>;
}

pub struct VirtualEndpoint {
    switch: Arc<Mutex<VirtualSwitch>>,
    port: usize,
}

impl VirtualEndpoint {
    pub fn new(switch: Arc<Mutex<VirtualSwitch>>, port: usize) -> Self {
        Self { switch, port }
    }
}

impl PortBackend for VirtualEndpoint {
    fn kind(&self) -> u8 {
        KIND_VIRTUAL
    }

    fn link_mac(&self, _endpoint: u64) -> u64 {
        0x0200_0000_0000u64 | (self.port as u64 & 0xffff_ffff)
    }

    fn link_up(&self) -> bool {
        true
    }

    fn min_tx_frame_bytes(&self) -> u64 {
        14
    }

    fn set_rx_queues(&mut self, count: u64) {
        if let Ok(mut guard) = self.switch.lock() {
            guard.set_rx_queues(self.port, count);
        }
    }

    fn enable_rx_hash(&mut self) {
        if let Ok(mut guard) = self.switch.lock() {
            guard.enable_rx_hash(self.port);
        }
    }

    fn tx(
        &mut self,
        _queue: u64,
        frames: &[TxFrame<'_>],
        shared: Option<&Arc<Vec<u8>>>,
    ) -> Result<u64, PortError> {
        let Ok(mut guard) = self.switch.lock() else {
            return Err(PortError::Io("switch lock poisoned".to_string()));
        };
        if !guard.has_port(self.port) {
            return Err(PortError::Lost);
        }
        for frame in frames {
            if let Some(batch) = shared {
                guard.offer_shared(self.port, Arc::clone(batch), frame.offset, frame.bytes.len());
            } else {
                guard.offer(self.port, frame.bytes);
            }
        }
        Ok(frames.len() as u64)
    }

    fn rx(
        &mut self,
        queue: u64,
        limit: u64,
        wait_ms: u64,
        max_frames: u64,
        frame_bytes: u64,
    ) -> PortRx {
        let deadline = Instant::now() + Duration::from_millis(wait_ms);
        loop {
            let wake = {
                let Ok(mut guard) = self.switch.lock() else {
                    return PortRx::Invalid;
                };
                if !guard.has_port(self.port) {
                    return PortRx::Lost;
                }
                match guard.take_queue_batch_storage(
                    self.port,
                    queue,
                    limit,
                    max_frames,
                    frame_bytes,
                ) {
                    Ok(frames) if frames.is_empty() => {
                        if wait_ms == 0 {
                            return PortRx::Again;
                        }
                        let now = Instant::now();
                        if now >= deadline {
                            return PortRx::Again;
                        }
                        let mut remaining = deadline.saturating_duration_since(now);
                        if let Some(due) = guard.next_delivery(self.port, queue) {
                            if due > now {
                                let until_due = due.saturating_duration_since(now);
                                if until_due < remaining {
                                    remaining = until_due;
                                }
                            }
                        }
                        match guard.wait_token(self.port) {
                            Some((version, signal)) => Some((version, signal, remaining)),
                            None => return PortRx::Lost,
                        }
                    }
                    Ok(frames) => return PortRx::Frames(frames),
                    Err(needed) => {
                        if needed == 0 {
                            return PortRx::Invalid;
                        }
                        return PortRx::Small(needed);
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

    fn stats(&mut self) -> Result<(u64, u64), PortError> {
        let Ok(guard) = self.switch.lock() else {
            return Err(PortError::Io("switch lock poisoned".to_string()));
        };
        if !guard.has_port(self.port) {
            return Err(PortError::Lost);
        }
        Ok((guard.dropped(), guard.queue_len(self.port) as u64))
    }

    fn queue_stats(&mut self, queue: u64) -> Result<(u64, u64), PortError> {
        let Ok(guard) = self.switch.lock() else {
            return Err(PortError::Io("switch lock poisoned".to_string()));
        };
        if !guard.has_port(self.port) {
            return Err(PortError::Lost);
        }
        Ok((
            guard.dropped_for_queue(self.port, queue),
            guard.queue_len_for(self.port, queue) as u64,
        ))
    }
}

pub struct StandalonePort {
    wire: Wire,
    endpoint: u64,
    rx_queues: u64,
    hash_rx: bool,
    queues: HashMap<u64, VecDeque<Vec<u8>>>,
    dropped: u64,
    dropped_by_queue: HashMap<u64, u64>,
}

impl StandalonePort {
    pub fn new(wire: Wire, endpoint: u64) -> Self {
        Self {
            wire,
            endpoint,
            rx_queues: 1,
            hash_rx: false,
            queues: HashMap::new(),
            dropped: 0,
            dropped_by_queue: HashMap::new(),
        }
    }

    fn enqueue(&mut self, frame: Vec<u8>) {
        let queue = if self.hash_rx {
            switch::steer_queue(&frame, self.rx_queues)
        } else {
            1
        };
        let queued = self.queues.entry(queue).or_default();
        if queued.len() >= QUEUE_DEPTH {
            queued.pop_front();
            self.dropped = self.dropped.saturating_add(1);
            let entry = self.dropped_by_queue.entry(queue).or_insert(0);
            *entry = entry.saturating_add(1);
        }
        queued.push_back(frame);
    }

    fn drain_wire(&mut self) -> Result<(), PortError> {
        if self.wire.kind() == 0 {
            return Ok(());
        }
        let mut progressed = false;
        for _ in 0..WIRE_MAX_FRAMES_PER_DRAIN {
            match self.wire.recv() {
                Ok(Some(frame)) => {
                    self.enqueue(frame);
                    progressed = true;
                }
                Ok(None) => break,
                Err(error) => {
                    if progressed {
                        /* 先把同一次读取里已经拿到的控制/数据帧交出去，下一次再报这条错误。 */
                        break;
                    }
                    let text = error.to_string();
                    if error.kind() == std::io::ErrorKind::InvalidInput {
                        return Err(PortError::BadArg(text));
                    }
                    radio::log_failure(&text);
                    return Err(PortError::Io(text));
                }
            }
        }
        Ok(())
    }

    fn take_batch(
        &mut self,
        queue: u64,
        max_bytes: u64,
        max_frames: u64,
        frame_bytes: u64,
    ) -> Result<Vec<FrameStorage>, u64> {
        let Some(queued) = self.queues.get_mut(&queue) else {
            return Ok(Vec::new());
        };
        let Some(head) = queued.front() else {
            return Ok(Vec::new());
        };
        if head.len() as u64 > frame_bytes {
            return Err(0);
        }
        let head_need = 8u64.saturating_add(head.len() as u64);
        if head_need > max_bytes {
            return Err(head_need);
        }
        let mut chosen = 0usize;
        let mut total = 0u64;
        for frame in queued.iter() {
            if chosen as u64 >= max_frames {
                break;
            }
            if frame.len() as u64 > frame_bytes {
                break;
            }
            let need = 8u64.saturating_add(frame.len() as u64);
            if total.saturating_add(need) > max_bytes {
                break;
            }
            total += need;
            chosen += 1;
        }
        if chosen == 0 {
            return Ok(Vec::new());
        }
        let frames = queued
            .drain(..chosen)
            .map(FrameStorage::owned)
            .collect();
        Ok(frames)
    }

    fn backlog(&self) -> u64 {
        self.queues.values().map(|queue| queue.len() as u64).sum()
    }
}

impl PortBackend for StandalonePort {
    fn kind(&self) -> u8 {
        self.wire.kind()
    }

    fn link_mac(&self, _endpoint: u64) -> u64 {
        if let Wire::Radio(radio) = &self.wire {
            return radio.station_mac().unwrap_or(0);
        }
        0x0200_0000_0000u64 | (self.endpoint & 0xffff_ffff)
    }

    fn link_up(&self) -> bool {
        self.wire.link_up()
    }

    fn min_tx_frame_bytes(&self) -> u64 {
        if self.wire.kind() == 0 || (self.wire.kind() == radio::KIND && !self.wire.radio_linked()) {
            1
        } else {
            14
        }
    }

    fn set_rx_queues(&mut self, count: u64) {
        if count == 0 {
            return;
        }
        if self.rx_queues != count {
            self.rx_queues = count;
            self.hash_rx = false;
        }
    }

    fn enable_rx_hash(&mut self) {
        self.hash_rx = true;
    }

    fn tx(
        &mut self,
        _queue: u64,
        frames: &[TxFrame<'_>],
        _shared: Option<&Arc<Vec<u8>>>,
    ) -> Result<u64, PortError> {
        if self.wire.kind() == 0 {
            for frame in frames {
                self.enqueue(frame.bytes.to_vec());
            }
            return Ok(frames.len() as u64);
        }
        for frame in frames {
            if let Err(error) = self.wire.send(frame.bytes) {
                let text = error.to_string();
                if error.kind() == std::io::ErrorKind::InvalidInput {
                    return Err(PortError::BadArg(text));
                }
                radio::log_failure(&text);
                return Err(PortError::Io(text));
            }
        }
        Ok(frames.len() as u64)
    }

    fn rx(
        &mut self,
        queue: u64,
        limit: u64,
        wait_ms: u64,
        max_frames: u64,
        frame_bytes: u64,
    ) -> PortRx {
        let deadline = Instant::now() + Duration::from_millis(wait_ms);
        loop {
            if let Err(error) = self.drain_wire() {
                return match error {
                    PortError::BadArg(text) | PortError::Io(text) => PortRx::Io(text),
                    PortError::Lost => PortRx::Lost,
                };
            }
            match self.take_batch(queue, limit, max_frames, frame_bytes) {
                Ok(frames) if !frames.is_empty() => return PortRx::Frames(frames),
                Ok(_) => {}
                Err(0) => return PortRx::Invalid,
                Err(needed) => return PortRx::Small(needed),
            }
            if wait_ms == 0 {
                return PortRx::Again;
            }
            let now = Instant::now();
            if now >= deadline {
                return PortRx::Again;
            }
            let remaining = deadline.saturating_duration_since(now);
            let kind = self.wire.kind();
            if kind == 0 || (kind == radio::KIND && !self.wire.radio_linked()) {
                std::thread::sleep(remaining);
                return PortRx::Again;
            }
            match self.wire.wait_readable(remaining) {
                Ok(true) => continue,
                Ok(false) => {
                    if Instant::now() >= deadline {
                        return PortRx::Again;
                    }
                    continue;
                }
                Err(error) => {
                    let text = error.to_string();
                    radio::log_failure(&text);
                    return PortRx::Io(text);
                }
            }
        }
    }

    fn stats(&mut self) -> Result<(u64, u64), PortError> {
        self.drain_wire()?;
        Ok((self.dropped, self.backlog()))
    }

    fn queue_stats(&mut self, queue: u64) -> Result<(u64, u64), PortError> {
        self.drain_wire()?;
        let dropped = self.dropped_by_queue.get(&queue).copied().unwrap_or(0);
        let backlog = self
            .queues
            .get(&queue)
            .map_or(0, |queued| queued.len() as u64);
        Ok((dropped, backlog))
    }
}

/* 实机无线同一时刻只给一个会话。旧会话关闭后新会话在短时间窗内等锁，
   真正的并发占用会得到明确失败，不静默回退到 virtual。 */
pub struct RadioGate {
    busy: Mutex<bool>,
    ready: Condvar,
}

pub struct RadioLease {
    gate: Arc<RadioGate>,
}

impl RadioGate {
    pub fn new() -> Self {
        Self {
            busy: Mutex::new(false),
            ready: Condvar::new(),
        }
    }

    pub fn acquire(self: &Arc<Self>, timeout: Duration) -> Result<RadioLease, String> {
        let deadline = Instant::now() + timeout;
        let mut busy = self
            .busy
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        loop {
            if !*busy {
                *busy = true;
                return Ok(RadioLease {
                    gate: Arc::clone(self),
                });
            }
            let now = Instant::now();
            if now >= deadline {
                return Err("radio is already in use by another session".to_string());
            }
            let (guard, _) = self
                .ready
                .wait_timeout(busy, deadline.saturating_duration_since(now))
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            busy = guard;
        }
    }
}

impl Drop for RadioLease {
    fn drop(&mut self) {
        let mut busy = self
            .gate
            .busy
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *busy = false;
        self.gate.ready.notify_all();
    }
}

enum Cleanup {
    None,
    Virtual {
        switch: Arc<Mutex<VirtualSwitch>>,
        port: usize,
    },
    Radio(#[allow(dead_code)] RadioLease),
}

pub struct SessionPort {
    backend: Box<dyn PortBackend>,
    cleanup: Cleanup,
}

impl SessionPort {
    pub fn open(
        switch: &Arc<Mutex<VirtualSwitch>>,
        radio_gate: &Arc<RadioGate>,
        text: &str,
        endpoint: u64,
        radio_wait: Duration,
    ) -> Result<Self, OpenError> {
        let normalized = text.trim().to_ascii_lowercase();
        if normalized == "virtual" {
            let port = switch
                .lock()
                .map_err(|_| OpenError::Failed("switch lock poisoned".to_string()))?
                .register();
            let backend = VirtualEndpoint::new(Arc::clone(switch), port);
            return Ok(Self {
                backend: Box::new(backend),
                cleanup: Cleanup::Virtual {
                    switch: Arc::clone(switch),
                    port,
                },
            });
        }
        if normalized.starts_with("virtual:") {
            switch::parse_startup_segment(&normalized)
                .map_err(|()| OpenError::BadArg(format!("invalid virtual segment: {normalized}")))?;
            let port = {
                let mut guard = switch
                    .lock()
                    .map_err(|_| OpenError::Failed("switch lock poisoned".to_string()))?;
                let port = guard.register();
                if guard.configure_port(port, &normalized).is_err() {
                    guard.unregister(port);
                    return Err(OpenError::BadArg(format!(
                        "invalid virtual segment: {normalized}"
                    )));
                }
                port
            };
            let backend = VirtualEndpoint::new(Arc::clone(switch), port);
            return Ok(Self {
                backend: Box::new(backend),
                cleanup: Cleanup::Virtual {
                    switch: Arc::clone(switch),
                    port,
                },
            });
        }
        let data_only = normalized == "radio:data";
        let is_radio = data_only || radio::command(&normalized).is_some();
        let lease = if is_radio {
            Some(
                radio_gate
                    .acquire(radio_wait)
                    .map_err(OpenError::Failed)?,
            )
        } else {
            None
        };
        let mut wire = Wire::loopback();
        let profile = if data_only { "radio:link" } else { &normalized };
        if let Err(error) = wire.configure(profile) {
            return Err(match error {
                ConfigureError::BadArg(text) => OpenError::BadArg(text),
                ConfigureError::Io(text) => OpenError::Failed(text),
            });
        }
        if data_only {
            if let Wire::Radio(radio) = &mut wire {
                radio.prepare_data_session().map_err(|error| OpenError::Failed(error.to_string()))?;
            }
        }
        let backend = StandalonePort::new(wire, endpoint);
        Ok(Self {
            backend: Box::new(backend),
            cleanup: lease.map_or(Cleanup::None, Cleanup::Radio),
        })
    }

    pub fn backend_mut(&mut self) -> &mut dyn PortBackend {
        self.backend.as_mut()
    }
}

impl Drop for SessionPort {
    fn drop(&mut self) {
        match &self.cleanup {
            Cleanup::None | Cleanup::Radio(_) => {}
            Cleanup::Virtual { switch, port } => {
                if let Ok(mut guard) = switch.lock() {
                    guard.unregister(*port);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::radio::{override_host, Bss, Script};
    use crate::switch::VirtualSwitch;
    use crate::wire::Wire;

    fn frame(tag: u8, length: usize) -> Vec<u8> {
        let mut out = vec![0u8; length.max(14)];
        out[..6].copy_from_slice(&[0xff; 6]);
        out[6..12].copy_from_slice(&[0x02, 0, 0, 0, 0, 1]);
        out[12] = 0x08;
        out[13] = 0x00;
        out[14] = tag;
        out
    }

    #[test]
    fn standalone_loopback_keeps_bounded_queue_and_drop_count() {
        let mut port = StandalonePort::new(Wire::loopback(), 1);
        port.set_rx_queues(1);
        for index in 0..300u32 {
            let bytes = frame((index & 0xff) as u8, 32);
            let tx = port
                .tx(
                    1,
                    &[TxFrame {
                        bytes: &bytes,
                        offset: 0,
                    }],
                    None,
                )
                .unwrap();
            assert_eq!(tx, 1);
        }
        assert_eq!(port.queue_stats(1).unwrap(), (44, 256));
        let frames = match port.rx(1, 65536, 0, 1024, 4096) {
            PortRx::Frames(frames) => frames,
            _ => panic!("loopback frames missing"),
        };
        assert_eq!(frames.len(), 256);
        assert_eq!(frames[0].as_slice()[14], 44);
        assert_eq!(frames[255].as_slice()[14], 43);
    }

    #[test]
    fn radio_gate_wait_and_explicit_failure() {
        let gate = Arc::new(RadioGate::new());
        let first = gate.acquire(Duration::from_millis(20)).unwrap();
        let started = Instant::now();
        let busy = gate.acquire(Duration::from_millis(30));
        assert!(busy.is_err());
        assert!(busy.err().unwrap().contains("radio is already in use"));
        assert!(started.elapsed() >= Duration::from_millis(20));
        drop(first);
        let second = gate.acquire(Duration::from_millis(20)).unwrap();
        drop(second);
    }

    #[test]
    fn session_port_opens_all_wires_and_never_falls_back() {
        let script = Script::new();
        *script.scan_result.lock().unwrap() = Ok(vec![Bss {
            bssid: [0x10, 0x20, 0x30, 0x40, 0x50, 0x60],
            channel: 6,
            rssi_dbm: -40,
            ssid: b"lab".to_vec(),
        }]);
        let _guard = override_host(Arc::clone(&script));
        let switch = Arc::new(Mutex::new(VirtualSwitch::new()));
        let gate = Arc::new(RadioGate::new());
        let wait = Duration::from_millis(50);

        let mut radio = SessionPort::open(&switch, &gate, "radio:scan", 1, wait).unwrap();
        assert_eq!(radio.backend_mut().kind(), radio::KIND);
        assert!(matches!(
            SessionPort::open(&switch, &gate, "radio:link", 2, wait),
            Err(OpenError::Failed(_))
        ));
        drop(radio);

        let mut radio = SessionPort::open(&switch, &gate, "radio:link", 3, wait).unwrap();
        assert_eq!(radio.backend_mut().kind(), radio::KIND);
        assert_eq!(script.selects.load(std::sync::atomic::Ordering::Relaxed), 2);
        drop(radio);
        assert_eq!(script.selects.load(std::sync::atomic::Ordering::Relaxed), 2);

        let mut loopback = SessionPort::open(&switch, &gate, "loopback", 4, wait).unwrap();
        assert_eq!(loopback.backend_mut().kind(), 0);
        drop(loopback);

        let mut udp = SessionPort::open(&switch, &gate, "udp:127.0.0.1:9", 5, wait).unwrap();
        assert_eq!(udp.backend_mut().kind(), 1);
        drop(udp);

        let mut virtual_port = SessionPort::open(&switch, &gate, "virtual:lab", 6, wait).unwrap();
        assert_eq!(virtual_port.backend_mut().kind(), KIND_VIRTUAL);
        drop(virtual_port);
        assert!(matches!(
            SessionPort::open(&switch, &gate, "virtual:bad name", 7, wait),
            Err(OpenError::BadArg(_))
        ));
        assert!(matches!(
            SessionPort::open(&switch, &gate, "radio:bad", 8, wait),
            Err(OpenError::BadArg(_))
        ));

        *script.current_bssid.lock().unwrap() = Err("interface is not associated".to_string());
        assert!(matches!(
            SessionPort::open(&switch, &gate, "radio:link", 9, wait),
            Err(OpenError::Failed(_))
        ));
    }

    #[test]
    fn virtual_segment_moves_only_that_port() {
        let switch = Arc::new(Mutex::new(VirtualSwitch::new()));
        let gate = Arc::new(RadioGate::new());
        let a = SessionPort::open(&switch, &gate, "virtual:lab", 1, Duration::ZERO).unwrap();
        let b = SessionPort::open(&switch, &gate, "virtual", 2, Duration::ZERO).unwrap();
        {
            let guard = switch.lock().unwrap();
            assert_eq!(guard.port_count(), 2);
            assert_eq!(guard.segment(1), Some("lab"));
            assert_eq!(guard.segment(2), Some("default"));
        }
        drop((a, b));
        assert_eq!(switch.lock().unwrap().port_count(), 0);
    }
}
