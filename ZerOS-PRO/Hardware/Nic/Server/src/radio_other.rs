/* 不是 Windows、Linux、macOS 时的射频后端。
   能编译，三件事都返回同一句失败，不编 BSS，也不改帧布局。 */

use crate::radio::{Backend, Bss};

pub struct OtherRadio;

fn unsupported() -> String {
    "radio backend is not implemented for this operating system".to_string()
}

impl Backend for OtherRadio {
    fn select(&mut self) -> Result<(), String> {
        Err(unsupported())
    }

    fn scan(&mut self) -> Result<Vec<Bss>, String> {
        Err(unsupported())
    }

    fn connect(&mut self, _ssid: &[u8]) -> Result<[u8; 6], String> {
        Err(unsupported())
    }

    fn open_data(&mut self) -> Result<(), String> {
        Err(unsupported())
    }

    fn send_ethernet(&mut self, _frame: &[u8]) -> Result<(), String> {
        Err(unsupported())
    }

    fn recv_ethernet(&mut self) -> Result<Option<Vec<u8>>, String> {
        Err(unsupported())
    }

    fn current_bssid(&mut self) -> Result<[u8; 6], String> {
        Err("interface is not associated".to_string())
    }

    fn station_address(&mut self) -> Result<[u8; 6], String> {
        Err("station address is unavailable".to_string())
    }
}
