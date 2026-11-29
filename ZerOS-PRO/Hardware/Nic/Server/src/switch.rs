/* ZNC1 的独立虚拟交换机。
   每个连接是一个虚拟端口；只按以太网地址交换原始帧，不解释 ARP/IP/TCP。
   这里不打开任何宿主 socket；WebSocket/pipe 只是本地承载。 */

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::time::{Duration, Instant};

pub const QUEUE_DEPTH: usize = 256;
pub const MAC_TTL: Duration = Duration::from_secs(60);

#[derive(Clone, Debug)]
struct PortState {
  queue: VecDeque<Vec<u8>>,
  loopback: bool,
  dropped: u64,
}

pub struct VirtualSwitch {
  ports: BTreeMap<usize, PortState>,
  macs: HashMap<[u8; 6], (usize, Instant)>,
  next_id: usize,
  dropped: u64,
}

impl VirtualSwitch {
  pub fn new() -> Self {
    Self {
      ports: BTreeMap::new(),
      macs: HashMap::new(),
      next_id: 1,
      dropped: 0,
    }
  }

  pub fn register(&mut self) -> usize {
    let id = self.next_id;
    self.next_id += 1;
    self.ports.insert(
      id,
      PortState {
        queue: VecDeque::new(),
        loopback: false,
        dropped: 0,
      },
    );
    id
  }

  pub fn unregister(&mut self, id: usize) {
    self.ports.remove(&id);
    self.macs.retain(|_, (port, _)| *port != id);
  }

  pub fn set_loopback(&mut self, id: usize, enabled: bool) {
    if let Some(port) = self.ports.get_mut(&id) {
      port.loopback = enabled;
    }
  }

  pub fn loopback(&self, id: usize) -> bool {
    self.ports.get(&id).map_or(false, |port| port.loopback)
  }

  pub fn offer(&mut self, from: usize, frame: &[u8]) {
    self.age();
    let Some(source_port) = self.ports.get(&from).map(|_| from) else {
      return;
    };
    if frame.is_empty() {
      return;
    }
    if self.ports.get(&source_port).map_or(false, |port| port.loopback) {
      self.push(source_port, frame.to_vec());
      return;
    }
    let destination = mac_at(frame, 0);
    let source = mac_at(frame, 6);
    if let Some(source_mac) = source {
      self.macs.insert(source_mac, (source_port, Instant::now()));
    }
    match destination {
      Some(mac) if !is_group(mac) => {
        if let Some((target, _)) = self.macs.get(&mac).copied() {
          if target != source_port {
            self.push(target, frame.to_vec());
          }
        } else {
          self.flood(source_port, frame);
        }
      }
      _ => self.flood(source_port, frame),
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

  fn flood(&mut self, from: usize, frame: &[u8]) {
    let targets: Vec<usize> = self.ports.keys().copied().filter(|id| *id != from).collect();
    for target in targets {
      self.push(target, frame.to_vec());
    }
  }

  fn age(&mut self) {
    self.expire(MAC_TTL);
  }

  fn expire(&mut self, ttl: Duration) {
    let now = Instant::now();
    self.macs.retain(|_, (_, seen)| now.duration_since(*seen) < ttl);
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
}
