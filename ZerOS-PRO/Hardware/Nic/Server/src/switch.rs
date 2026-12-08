/* ZNC1 的独立虚拟交换机。
   每个连接是一个虚拟端口；只按以太网地址交换原始帧，不解释 ARP/IP/TCP。
   这里不打开任何宿主 socket；WebSocket/pipe 只是本地承载。
   每个端口有一个段名。转发只发生在同一段里。裸配置 `virtual` 留在进程启动段，
   不把端口悄悄挪到另一段，也不回退到 loopback 或 UDP。 */

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::time::{Duration, Instant};

pub const QUEUE_DEPTH: usize = 256;
pub const MAC_TTL: Duration = Duration::from_secs(60);
pub const DEFAULT_SEGMENT: &str = "default";

#[derive(Clone, Debug)]
struct PortState {
  queue: VecDeque<Vec<u8>>,
  loopback: bool,
  segment: String,
  dropped: u64,
}

pub struct VirtualSwitch {
  ports: BTreeMap<usize, PortState>,
  /* 段名 -> (MAC -> (端口, 最近看到的时刻))。不同段的同一 MAC 互不覆盖。 */
  macs: HashMap<String, HashMap<[u8; 6], (usize, Instant)>>,
  next_id: usize,
  dropped: u64,
  startup_segment: String,
}

/* 段名是交换机的配置名，不是协议字段。只接受短 ASCII，拒绝空名和路径字符。 */
pub fn valid_segment(name: &str) -> bool {
  let bytes = name.as_bytes();
  if bytes.is_empty() || bytes.len() > 32 {
    return false;
  }
  bytes.iter().all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-' || *byte == b'_')
}

/* `virtual` 与 `virtual:default` 都是启动段 default。
   其它 `virtual:NAME` 用这个名字。不是虚拟线时返回 Ok(None)，调用方走 loopback/UDP。
   前缀是虚拟线但名字不合法时返回 Err，不得改挂到 default。 */
pub fn parse_startup_segment(wire: &str) -> Result<Option<String>, ()> {
  if wire == "virtual" {
    return Ok(Some(DEFAULT_SEGMENT.to_string()));
  }
  if let Some(name) = wire.strip_prefix("virtual:") {
    let name = name.trim().to_ascii_lowercase();
    if valid_segment(&name) {
      return Ok(Some(name));
    }
    return Err(());
  }
  Ok(None)
}

impl VirtualSwitch {
  pub fn new() -> Self {
    Self::with_segment(DEFAULT_SEGMENT)
  }

  pub fn with_segment(startup: impl Into<String>) -> Self {
    Self {
      ports: BTreeMap::new(),
      macs: HashMap::new(),
      next_id: 1,
      dropped: 0,
      startup_segment: startup.into(),
    }
  }

  pub fn startup_segment(&self) -> &str {
    &self.startup_segment
  }

  pub fn register(&mut self) -> usize {
    let id = self.next_id;
    self.next_id += 1;
    let segment = self.startup_segment.clone();
    self.ports.insert(
      id,
      PortState {
        queue: VecDeque::new(),
        loopback: false,
        segment,
        dropped: 0,
      },
    );
    id
  }

  pub fn unregister(&mut self, id: usize) {
    self.ports.remove(&id);
    self.forget_port(id);
  }

  pub fn set_loopback(&mut self, id: usize, enabled: bool) {
    if let Some(port) = self.ports.get_mut(&id) {
      port.loopback = enabled;
    }
  }

  pub fn loopback(&self, id: usize) -> bool {
    self.ports.get(&id).map_or(false, |port| port.loopback)
  }

  pub fn segment(&self, id: usize) -> Option<&str> {
    self.ports.get(&id).map(|port| port.segment.as_str())
  }

  /* 配置这一端口的线。`virtual` 回到启动段；`virtual:NAME` 进入 NAME。
     名字不合法或不是这两种虚拟线时，端口、段和学习表都保持原样。 */
  pub fn configure_port(&mut self, id: usize, text: &str) -> Result<(), ()> {
    if !self.ports.contains_key(&id) {
      return Err(());
    }
    let text = text.trim().to_ascii_lowercase();
    if text == "loopback" || text == "lo" {
      self.set_loopback(id, true);
      return Ok(());
    }
    if text == "virtual" {
      let segment = self.startup_segment.clone();
      self.assign_segment(id, &segment);
      self.set_loopback(id, false);
      return Ok(());
    }
    if let Some(name) = text.strip_prefix("virtual:") {
      let name = name.trim();
      if !valid_segment(name) {
        return Err(());
      }
      self.assign_segment(id, name);
      self.set_loopback(id, false);
      return Ok(());
    }
    Err(())
  }

  pub fn offer(&mut self, from: usize, frame: &[u8]) {
    self.age();
    let Some(source_port) = self.ports.get(&from).map(|_| from) else {
      return;
    };
    if frame.is_empty() {
      return;
    }
    let loopback = self.ports.get(&source_port).map_or(false, |port| port.loopback);
    if loopback {
      self.push(source_port, frame.to_vec());
      return;
    }
    let Some(segment) = self.ports.get(&source_port).map(|port| port.segment.clone()) else {
      return;
    };
    let destination = mac_at(frame, 0);
    let source = mac_at(frame, 6);
    if let Some(source_mac) = source {
      self.macs
        .entry(segment.clone())
        .or_default()
        .insert(source_mac, (source_port, Instant::now()));
    }
    match destination {
      Some(mac) if !is_group(mac) => {
        let target = self
          .macs
          .get(&segment)
          .and_then(|table| table.get(&mac))
          .copied();
        if let Some((target, _)) = target {
          if target != source_port && self.same_segment(target, &segment) {
            self.push(target, frame.to_vec());
            return;
          }
          if target == source_port {
            return;
          }
        }
        self.flood(source_port, &segment, frame);
      }
      _ => self.flood(source_port, &segment, frame),
    }
  }

  pub fn carry(&mut self, id: usize) -> Option<Vec<u8>> {
    self.ports.get_mut(&id).and_then(|port| port.queue.pop_front())
  }

  pub fn queue_len(&self, id: usize) -> usize {
    self.ports.get(&id).map_or(0, |port| port.queue.len())
  }

  pub fn port_count(&self) -> usize {
    self.ports.len()
  }

  pub fn dropped(&self) -> u64 {
    self.dropped
  }

  fn push(&mut self, id: usize, frame: Vec<u8>) {
    let Some(port) = self.ports.get_mut(&id) else {
      return;
    };
    if port.queue.len() >= QUEUE_DEPTH {
      port.queue.pop_front();
      port.dropped += 1;
      self.dropped += 1;
    }
    port.queue.push_back(frame);
  }

  fn flood(&mut self, from: usize, segment: &str, frame: &[u8]) {
    let targets: Vec<usize> = self
      .ports
      .iter()
      .filter_map(|(&id, port)| {
        if id != from && port.segment == segment {
          Some(id)
        } else {
          None
        }
      })
      .collect();
    for target in targets {
      self.push(target, frame.to_vec());
    }
  }

  fn same_segment(&self, id: usize, segment: &str) -> bool {
    self.ports.get(&id).map_or(false, |port| port.segment == segment)
  }

  fn assign_segment(&mut self, id: usize, segment: &str) {
    let Some(port) = self.ports.get_mut(&id) else {
      return;
    };
    if port.segment == segment {
      return;
    }
    port.segment = segment.to_string();
    self.forget_port(id);
  }

  fn forget_port(&mut self, id: usize) {
    self.macs.retain(|_, table| {
      table.retain(|_, (port, _)| *port != id);
      !table.is_empty()
    });
  }

  fn age(&mut self) {
    self.expire(MAC_TTL);
  }

  fn expire(&mut self, ttl: Duration) {
    let now = Instant::now();
    self.macs.retain(|_, table| {
      table.retain(|_, (_, seen)| now.duration_since(*seen) < ttl);
      !table.is_empty()
    });
  }
}

fn mac_at(frame: &[u8], at: usize) -> Option<[u8; 6]> {
  if at + 6 > frame.len() {
    return None;
  }
  Some([
    frame[at],
    frame[at + 1],
    frame[at + 2],
    frame[at + 3],
    frame[at + 4],
    frame[at + 5],
  ])
}

fn is_group(mac: [u8; 6]) -> bool {
  mac[0] & 1 != 0
}

#[cfg(test)]
mod tests {
  use super::*;

  fn frame(destination: [u8; 6], source: [u8; 6], payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(14 + payload.len());
    out.extend_from_slice(&destination);
    out.extend_from_slice(&source);
    out.extend_from_slice(&0x0800u16.to_be_bytes());
    out.extend_from_slice(payload);
    out
  }

  #[test]
  fn broadcast_reaches_other_ports_only() {
    let mut switch = VirtualSwitch::new();
    let a = switch.register();
    let b = switch.register();
    switch.offer(a, &frame([0xff; 6], [0x10; 6], b"hello"));
    assert!(switch.carry(a).is_none());
    assert_eq!(switch.carry(b).unwrap(), frame([0xff; 6], [0x10; 6], b"hello"));
  }

  #[test]
  fn unicast_learns_and_filters() {
    let mut switch = VirtualSwitch::new();
    let a = switch.register();
    let b = switch.register();
    let c = switch.register();
    switch.offer(a, &frame([0x20; 6], [0x10; 6], b"learn-b"));
    // 未知单播先泛洪，B、C 各收到一份；清掉 C 的泛洪副本后再测学习。
    assert_eq!(switch.carry(b).unwrap().len(), 21);
    assert_eq!(switch.carry(c).unwrap().len(), 21);
    switch.offer(b, &frame([0x10; 6], [0x20; 6], b"reply"));
    assert_eq!(switch.carry(a).unwrap().len(), 19);
    assert!(switch.carry(c).is_none());
  }

  #[test]
  fn unknown_unicast_floods() {
    let mut switch = VirtualSwitch::new();
    let a = switch.register();
    let b = switch.register();
    switch.offer(a, &frame([0x22; 6], [0x10; 6], b"unknown"));
    assert_eq!(switch.carry(b).unwrap().len(), 21);
  }

  #[test]
  fn loopback_port_only_echoes_itself() {
    let mut switch = VirtualSwitch::new();
    let a = switch.register();
    let b = switch.register();
    switch.set_loopback(a, true);
    switch.offer(a, &frame([0x20; 6], [0x10; 6], b"loop"));
    assert_eq!(switch.carry(a).unwrap().len(), 18);
    assert!(switch.carry(b).is_none());
  }

  #[test]
  fn queue_drops_oldest() {
    let mut switch = VirtualSwitch::new();
    let a = switch.register();
    let b = switch.register();
    for index in 0..(QUEUE_DEPTH + 2) {
      let mut bytes = frame([0xff; 6], [0x10; 6], b"");
      bytes.extend_from_slice(&(index as u32).to_be_bytes());
      switch.offer(a, &bytes);
    }
    assert_eq!(switch.queue_len(b), QUEUE_DEPTH);
    let first = switch.carry(b).unwrap();
    assert_eq!(&first[14..18], &2u32.to_be_bytes());
  }

  #[test]
  fn aging_forgets_learned_mac_and_floods_again() {
    let mut switch = VirtualSwitch::new();
    let a = switch.register();
    let b = switch.register();
    let c = switch.register();
    switch.offer(a, &frame([0x20; 6], [0x10; 6], b"learn"));
    assert!(switch.carry(b).is_some());
    assert!(switch.carry(c).is_some());
    switch.expire(Duration::ZERO);
    switch.offer(b, &frame([0x10; 6], [0x20; 6], b"after-age"));
    assert!(switch.carry(a).is_some());
    assert!(switch.carry(c).is_some());
  }

  #[test]
  fn unregister_removes_port_and_mac() {
    let mut switch = VirtualSwitch::new();
    let a = switch.register();
    let b = switch.register();
    switch.offer(a, &frame([0x20; 6], [0x10; 6], b"x"));
    switch.unregister(b);
    switch.offer(a, &frame([0x20; 6], [0x10; 6], b"y"));
    assert_eq!(switch.port_count(), 1);
    assert!(switch.carry(b).is_none());
  }

  #[test]
  fn bare_virtual_stays_on_the_startup_segment() {
    let mut switch = VirtualSwitch::new();
    assert_eq!(switch.startup_segment(), "default");
    let a = switch.register();
    let b = switch.register();
    assert!(switch.configure_port(b, "virtual:default").is_ok());
    assert_eq!(switch.segment(a), Some("default"));
    assert_eq!(switch.segment(b), Some("default"));
    switch.offer(a, &frame([0xff; 6], [0x11; 6], b"hi"));
    assert_eq!(switch.carry(b).unwrap(), frame([0xff; 6], [0x11; 6], b"hi"));
    assert!(switch.carry(a).is_none());

    let c = switch.register();
    switch.offer(b, &frame([0xff; 6], [0x22; 6], b"learn"));
    assert!(switch.carry(a).is_some());
    assert!(switch.carry(c).is_some());
    assert!(switch.configure_port(b, "virtual").is_ok());
    switch.offer(a, &frame([0x22; 6], [0x11; 6], b"still"));
    assert!(switch.carry(b).is_some(), "reconfiguring the same segment must keep the learned MAC");
    assert!(switch.carry(c).is_none(), "a repeat virtual config must not turn unicast back into a flood");

    let mut named = VirtualSwitch::with_segment("lab");
    let left = named.register();
    let right = named.register();
    assert!(named.configure_port(right, "virtual").is_ok());
    assert_eq!(named.segment(right), Some("lab"));
    named.offer(left, &frame([0xff; 6], [0x12; 6], b"stay"));
    assert!(named.carry(right).is_some());
  }

  #[test]
  fn segments_do_not_exchange_frames() {
    let mut switch = VirtualSwitch::new();
    let a = switch.register();
    let b = switch.register();
    let c = switch.register();
    assert!(switch.configure_port(c, "virtual:lab").is_ok());
    assert_eq!(switch.segment(c), Some("lab"));

    switch.offer(a, &frame([0xff; 6], [0x10; 6], b"all"));
    assert!(switch.carry(b).is_some());
    assert!(switch.carry(c).is_none(), "broadcast must not cross into lab");

    switch.offer(c, &frame([0x01, 0, 0, 0, 0, 1], [0x30; 6], b"mcast"));
    assert!(switch.carry(a).is_none(), "multicast must not cross into default");
    assert!(switch.carry(b).is_none(), "multicast must not cross into default");

    assert!(switch.configure_port(b, "virtual:").is_err());
    assert!(switch.configure_port(b, "virtual:bad name").is_err());
    assert!(switch.configure_port(b, "udp:127.0.0.1:9").is_err());
    assert!(switch.configure_port(b, "loopback").is_ok());
    assert_eq!(switch.segment(b), Some("default"));
    assert!(switch.loopback(b));
    assert!(switch.configure_port(b, "virtual").is_ok());
    assert!(!switch.loopback(b));
    assert_eq!(switch.segment(b), Some("default"));

    switch.offer(a, &frame([0x20; 6], [0x10; 6], b"learn-a"));
    assert!(switch.carry(b).is_some());
    assert!(switch.carry(c).is_none());
    switch.offer(b, &frame([0x10; 6], [0x20; 6], b"reply"));
    assert!(switch.carry(a).is_some());
    assert!(switch.carry(c).is_none(), "learned unicast must stay in the segment");

    assert!(switch.configure_port(b, "Virtual:Lab").is_ok());
    assert_eq!(switch.segment(b), Some("lab"));
    let d = switch.register();
    assert_eq!(switch.segment(d), Some("default"));
    switch.offer(a, &frame([0x20; 6], [0x10; 6], b"after-move"));
    assert!(switch.carry(b).is_none(), "moving a port must drop its learned MAC");
    assert!(switch.carry(c).is_none(), "unknown unicast must not flood into another segment");
    assert!(switch.carry(d).is_some(), "unknown unicast still floods inside the old segment");
    switch.offer(c, &frame([0x20; 6], [0x30; 6], b"in-lab"));
    assert!(switch.carry(b).is_some());
    assert!(switch.carry(a).is_none());
    assert!(switch.carry(d).is_none());
  }

  #[test]
  fn startup_segment_parser_rejects_a_bad_suffix() {
    assert_eq!(parse_startup_segment("virtual").unwrap().as_deref(), Some("default"));
    assert_eq!(parse_startup_segment("virtual:default").unwrap().as_deref(), Some("default"));
    assert_eq!(parse_startup_segment("virtual:Lab").unwrap().as_deref(), Some("lab"));
    assert_eq!(parse_startup_segment("loopback").unwrap(), None);
    assert_eq!(parse_startup_segment("udp:127.0.0.1:9").unwrap(), None);
    assert!(parse_startup_segment("virtual:").is_err());
    assert!(parse_startup_segment("virtual:bad name").is_err());
    assert!(parse_startup_segment("virtual:../x").is_err());
  }
}
