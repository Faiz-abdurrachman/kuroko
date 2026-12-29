use std::{
    collections::HashSet,
    fs::OpenOptions,
    io::Write,
    os::fd::AsFd,
    os::unix::{fs::OpenOptionsExt, net::UnixStream},
    path::PathBuf,
    sync::mpsc::{self, Receiver, SyncSender, TrySendError},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use tracing::{info, warn};
use wayland_client::{
    Connection, Dispatch, QueueHandle,
    globals::{GlobalListContents, registry_queue_init},
    protocol::{
        wl_keyboard::KeymapFormat,
        wl_pointer::{Axis, AxisSource, ButtonState},
        wl_registry::WlRegistry,
        wl_seat::WlSeat,
    },
};
use wayland_protocols_misc::zwp_virtual_keyboard_v1::client::{
    zwp_virtual_keyboard_manager_v1::ZwpVirtualKeyboardManagerV1,
    zwp_virtual_keyboard_v1::ZwpVirtualKeyboardV1,
};
use wayland_protocols_wlr::virtual_pointer::v1::client::{
    zwlr_virtual_pointer_manager_v1::ZwlrVirtualPointerManagerV1,
    zwlr_virtual_pointer_v1::ZwlrVirtualPointerV1,
};

use crate::env_detect::detect_wayland_env;

// Linux evdev button & key constants
pub const BTN_LEFT: u32 = 0x110;
pub const BTN_RIGHT: u32 = 0x111;
pub const BTN_MIDDLE: u32 = 0x112;

pub const KEY_LEFTCTRL: u32 = 29;
pub const KEY_LEFTSHIFT: u32 = 42;
pub const KEY_LEFTALT: u32 = 56;
pub const KEY_CAPSLOCK: u32 = 58;
pub const KEY_LEFTMETA: u32 = 125;

// XKB modifier mask bits matching US_QWERTY_KEYMAP below
const XKB_MOD_SHIFT: u32 = 1 << 0;
const XKB_MOD_LOCK: u32 = 1 << 1;
const XKB_MOD_CTRL: u32 = 1 << 2;
const XKB_MOD_ALT: u32 = 1 << 3;
const XKB_MOD_SUPER: u32 = 1 << 6;

// Client wire modifier bitmask (compact 1-byte mask sent from frontend)
pub const WIRE_MOD_SHIFT: u8 = 1 << 0;
pub const WIRE_MOD_CTRL: u8 = 1 << 1;
pub const WIRE_MOD_ALT: u8 = 1 << 2;
pub const WIRE_MOD_SUPER: u8 = 1 << 3;
pub const WIRE_MOD_CAPS: u8 = 1 << 4;

/// Compact, self-contained US QWERTY XKB keymap covering standard ANSI keys, F1-F12,
/// navigation keys, arrows, and modifiers (XKB keycode = Linux evdev + 8).
pub const US_QWERTY_KEYMAP: &str = r#"xkb_keymap {
xkb_keycodes "evdev_minimal" {
    minimum = 8;
    maximum = 255;
    <ESC>  = 9;
    <AE01> = 10; <AE02> = 11; <AE03> = 12; <AE04> = 13; <AE05> = 14;
    <AE06> = 15; <AE07> = 16; <AE08> = 17; <AE09> = 18; <AE10> = 19;
    <AE11> = 20; <AE12> = 21; <BKSP> = 22;
    <TAB>  = 23;
    <AD01> = 24; <AD02> = 25; <AD03> = 26; <AD04> = 27; <AD05> = 28;
    <AD06> = 29; <AD07> = 30; <AD08> = 31; <AD09> = 32; <AD10> = 33;
    <AD11> = 34; <AD12> = 35; <RTRN> = 36;
    <LCTL> = 37;
    <AC01> = 38; <AC02> = 39; <AC03> = 40; <AC04> = 41; <AC05> = 42;
    <AC06> = 43; <AC07> = 44; <AC08> = 45; <AC09> = 46; <AC10> = 47;
    <AC11> = 48; <TLDE> = 49;
    <LFSH> = 50; <BKSL> = 51;
    <AB01> = 52; <AB02> = 53; <AB03> = 54; <AB04> = 55; <AB05> = 56;
    <AB06> = 57; <AB07> = 58; <AB08> = 59; <AB09> = 60; <AB10> = 61;
    <RTSH> = 62;
    <LALT> = 64; <SPCE> = 65; <CAPS> = 66;
    <FK01> = 67; <FK02> = 68; <FK03> = 69; <FK04> = 70; <FK05> = 71;
    <FK06> = 72; <FK07> = 73; <FK08> = 74; <FK09> = 75; <FK10> = 76;
    <FK11> = 95; <FK12> = 96;
    <RCTL> = 105; <PRSC> = 107; <RALT> = 108;
    <HOME> = 110; <UP>   = 111; <PGUP> = 112;
    <LEFT> = 113; <RGHT> = 114;
    <END>  = 115; <DOWN> = 116; <PGDN> = 117;
    <INS>  = 118; <DELE> = 119;
    <LWIN> = 133; <RWIN> = 134;
};

xkb_types "minimal" {
    virtual_modifiers Alt, Super;
    type "ONE_LEVEL" {
        modifiers = none;
        level_name[Level1] = "Any";
    };
    type "TWO_LEVEL" {
        modifiers = Shift;
        map[Shift] = Level2;
        level_name[Level1] = "Base";
        level_name[Level2] = "Shift";
    };
    type "ALPHABETIC" {
        modifiers = Shift+Lock;
        map[Shift] = Level2;
        map[Lock] = Level2;
        level_name[Level1] = "Base";
        level_name[Level2] = "Caps";
    };
};

xkb_compatibility "minimal" {
    virtual_modifiers Alt, Super;
    interpret Shift_L+AnyOf(all)   { action= SetMods(modifiers=Shift); };
    interpret Shift_R+AnyOf(all)   { action= SetMods(modifiers=Shift); };
    interpret Control_L+AnyOf(all) { action= SetMods(modifiers=Control); };
    interpret Control_R+AnyOf(all) { action= SetMods(modifiers=Control); };
    interpret Alt_L+AnyOf(all)     { action= SetMods(modifiers=Mod1); };
    interpret Alt_R+AnyOf(all)     { action= SetMods(modifiers=Mod1); };
    interpret Super_L+AnyOf(all)   { action= SetMods(modifiers=Mod4); };
    interpret Super_R+AnyOf(all)   { action= SetMods(modifiers=Mod4); };
    interpret Caps_Lock+AnyOf(all) { action= LockMods(modifiers=Lock); };
    interpret Any+AnyOf(all)       { action= SetMods(modifiers=modMapMods,clearLocks); };
};

xkb_symbols "us_minimal" {
    name[group1] = "English (US)";
    key <ESC>  { [ Escape ] };
    key <TLDE> { [ grave, asciitilde ] };
    key <AE01> { [ 1, exclam ] };
    key <AE02> { [ 2, at ] };
    key <AE03> { [ 3, numbersign ] };
    key <AE04> { [ 4, dollar ] };
    key <AE05> { [ 5, percent ] };
    key <AE06> { [ 6, asciicircum ] };
    key <AE07> { [ 7, ampersand ] };
    key <AE08> { [ 8, asterisk ] };
    key <AE09> { [ 9, parenleft ] };
    key <AE10> { [ 0, parenright ] };
    key <AE11> { [ minus, underscore ] };
    key <AE12> { [ equal, plus ] };
    key <BKSP> { [ BackSpace ] };
    key <TAB>  { [ Tab, ISO_Left_Tab ] };
    key <AD01> { [ q, Q ] };
    key <AD02> { [ w, W ] };
    key <AD03> { [ e, E ] };
    key <AD04> { [ r, R ] };
    key <AD05> { [ t, T ] };
    key <AD06> { [ y, Y ] };
    key <AD07> { [ u, U ] };
    key <AD08> { [ i, I ] };
    key <AD09> { [ o, O ] };
    key <AD10> { [ p, P ] };
    key <AD11> { [ bracketleft, braceleft ] };
    key <AD12> { [ bracketright, braceright ] };
    key <BKSL> { [ backslash, bar ] };
    key <RTRN> { [ Return ] };
    key <CAPS> { [ Caps_Lock ] };
    key <AC01> { [ a, A ] };
    key <AC02> { [ s, S ] };
    key <AC03> { [ d, D ] };
    key <AC04> { [ f, F ] };
    key <AC05> { [ g, G ] };
    key <AC06> { [ h, H ] };
    key <AC07> { [ j, J ] };
    key <AC08> { [ k, K ] };
    key <AC09> { [ l, L ] };
    key <AC10> { [ semicolon, colon ] };
    key <AC11> { [ apostrophe, quotedbl ] };
    key <AB01> { [ z, Z ] };
    key <AB02> { [ x, X ] };
    key <AB03> { [ c, C ] };
    key <AB04> { [ v, V ] };
    key <AB05> { [ b, B ] };
    key <AB06> { [ n, N ] };
    key <AB07> { [ m, M ] };
    key <AB08> { [ comma, less ] };
    key <AB09> { [ period, greater ] };
    key <AB10> { [ slash, question ] };
    key <SPCE> { [ space ] };

    key <FK01> { [ F1 ] };  key <FK02> { [ F2 ] };  key <FK03> { [ F3 ] };
    key <FK04> { [ F4 ] };  key <FK05> { [ F5 ] };  key <FK06> { [ F6 ] };
    key <FK07> { [ F7 ] };  key <FK08> { [ F8 ] };  key <FK09> { [ F9 ] };
    key <FK10> { [ F10 ] }; key <FK11> { [ F11 ] }; key <FK12> { [ F12 ] };

    key <PRSC> { [ Print ] };
    key <HOME> { [ Home ] };  key <END>  { [ End ] };
    key <PGUP> { [ Prior ] }; key <PGDN> { [ Next ] };
    key <INS>  { [ Insert ] }; key <DELE> { [ Delete ] };
    key <UP>   { [ Up ] };    key <DOWN> { [ Down ] };
    key <LEFT> { [ Left ] };  key <RGHT> { [ Right ] };

    key <LFSH> { [ Shift_L ] };   key <RTSH> { [ Shift_R ] };
    key <LCTL> { [ Control_L ] }; key <RCTL> { [ Control_R ] };
    key <LALT> { [ Alt_L ] };     key <RALT> { [ Alt_R ] };
    key <LWIN> { [ Super_L ] };   key <RWIN> { [ Super_R ] };

    modifier_map Shift   { <LFSH>, <RTSH> };
    modifier_map Lock    { <CAPS> };
    modifier_map Control { <LCTL>, <RCTL> };
    modifier_map Mod1    { <LALT>, <RALT> };
    modifier_map Mod4    { <LWIN>, <RWIN> };
};
};
"#;

#[derive(Debug, Clone, PartialEq)]
pub enum RemoteEvent {
    Move { dx: f64, dy: f64 },
    Button { button: u32, down: bool },
    Scroll { dx: f64, dy: f64, stop: bool },
    PinchZoom { delta: f64 },
    Key { evdev_code: u32, down: bool, wire_mods: u8 },
    WindowDrag { phase: u8, dx: f64, dy: f64 },
    ReleaseAll,
    Shutdown,
}

/// Parse compact binary frame from `/ws/remote` WebSocket.
///
/// Packet formats (little-endian):
/// - `0x01` Move:       `[0x01, dx_i16_lo, dx_i16_hi, dy_i16_lo, dy_i16_hi]` (fixed-point 1/16 px)
/// - `0x02` Button:     `[0x02, btn_u8 (1=L,2=R,3=M), down_u8 (0|1)]`
/// - `0x03` Scroll:     `[0x03, dx_i16, dy_i16, phase_u8 (0=move,1=stop)]` (fixed-point 1/16 px)
/// - `0x04` PinchZoom:  `[0x04, delta_i16]` (fixed-point 1/16)
/// - `0x05` Key:        `[0x05, evdev_u16, down_u8, wire_mods_u8]`
/// - `0x06` WindowDrag: `[0x06, phase_u8 (0=start,1=move,2=end), dx_i16, dy_i16]` (fixed-point 1/16)
pub fn parse_binary_event(bytes: &[u8]) -> Option<RemoteEvent> {
    let op = *bytes.first()?;
    match op {
        0x01 if bytes.len() >= 5 => {
            let dx = i16::from_le_bytes([bytes[1], bytes[2]]) as f64 / 16.0;
            let dy = i16::from_le_bytes([bytes[3], bytes[4]]) as f64 / 16.0;
            Some(RemoteEvent::Move { dx, dy })
        }
        0x02 if bytes.len() >= 3 => {
            let button = match bytes[1] {
                1 => BTN_LEFT,
                2 => BTN_RIGHT,
                3 => BTN_MIDDLE,
                _ => return None,
            };
            Some(RemoteEvent::Button {
                button,
                down: bytes[2] != 0,
            })
        }
        0x03 if bytes.len() >= 6 => {
            let dx = i16::from_le_bytes([bytes[1], bytes[2]]) as f64 / 16.0;
            let dy = i16::from_le_bytes([bytes[3], bytes[4]]) as f64 / 16.0;
            Some(RemoteEvent::Scroll {
                dx,
                dy,
                stop: bytes[5] != 0,
            })
        }
        0x04 if bytes.len() >= 3 => {
            let delta = i16::from_le_bytes([bytes[1], bytes[2]]) as f64 / 16.0;
            Some(RemoteEvent::PinchZoom { delta })
        }
        0x05 if bytes.len() >= 5 => {
            let evdev_code = u16::from_le_bytes([bytes[1], bytes[2]]) as u32;
            if evdev_code > 247 {
                return None;
            }
            let down = bytes[3] != 0;
            let wire_mods = bytes[4];
            Some(RemoteEvent::Key {
                evdev_code,
                down,
                wire_mods,
            })
        }
        0x06 if bytes.len() >= 6 => {
            let phase = bytes[1];
            if phase > 2 {
                return None;
            }
            let dx = i16::from_le_bytes([bytes[2], bytes[3]]) as f64 / 16.0;
            let dy = i16::from_le_bytes([bytes[4], bytes[5]]) as f64 / 16.0;
            Some(RemoteEvent::WindowDrag { phase, dx, dy })
        }
        _ => None,
    }
}

pub fn wire_mods_to_xkb(wire: u8) -> (u32, u32) {
    let mut depressed = 0u32;
    if wire & WIRE_MOD_SHIFT != 0 {
        depressed |= XKB_MOD_SHIFT;
    }
    if wire & WIRE_MOD_CTRL != 0 {
        depressed |= XKB_MOD_CTRL;
    }
    if wire & WIRE_MOD_ALT != 0 {
        depressed |= XKB_MOD_ALT;
    }
    if wire & WIRE_MOD_SUPER != 0 {
        depressed |= XKB_MOD_SUPER;
    }
    let locked = if wire & WIRE_MOD_CAPS != 0 {
        XKB_MOD_LOCK
    } else {
        0
    };
    (depressed, locked)
}

pub fn pinch_zoom_step(delta: f64) -> (f64, i32) {
    let step: i32 = if delta < 0.0 { -1 } else { 1 };
    let val = if delta.abs() >= 10.0 {
        delta
    } else {
        (step as f64) * 15.0
    };
    (val, step)
}

fn modifier_bit_for_key(evdev_code: u32) -> Option<u32> {
    match evdev_code {
        KEY_LEFTSHIFT | 54 => Some(XKB_MOD_SHIFT),
        KEY_LEFTCTRL | 97 => Some(XKB_MOD_CTRL),
        KEY_LEFTALT | 100 => Some(XKB_MOD_ALT),
        KEY_LEFTMETA | 126 => Some(XKB_MOD_SUPER),
        _ => None,
    }
}

struct DummyState;

impl Dispatch<WlRegistry, GlobalListContents> for DummyState {
    fn event(
        _: &mut Self,
        _: &WlRegistry,
        _: <WlRegistry as wayland_client::Proxy>::Event,
        _: &GlobalListContents,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

impl Dispatch<WlSeat, ()> for DummyState {
    fn event(
        _: &mut Self,
        _: &WlSeat,
        _: <WlSeat as wayland_client::Proxy>::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

impl Dispatch<ZwlrVirtualPointerManagerV1, ()> for DummyState {
    fn event(
        _: &mut Self,
        _: &ZwlrVirtualPointerManagerV1,
        _: <ZwlrVirtualPointerManagerV1 as wayland_client::Proxy>::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

impl Dispatch<ZwlrVirtualPointerV1, ()> for DummyState {
    fn event(
        _: &mut Self,
        _: &ZwlrVirtualPointerV1,
        _: <ZwlrVirtualPointerV1 as wayland_client::Proxy>::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

impl Dispatch<ZwpVirtualKeyboardManagerV1, ()> for DummyState {
    fn event(
        _: &mut Self,
        _: &ZwpVirtualKeyboardManagerV1,
        _: <ZwpVirtualKeyboardManagerV1 as wayland_client::Proxy>::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

impl Dispatch<ZwpVirtualKeyboardV1, ()> for DummyState {
    fn event(
        _: &mut Self,
        _: &ZwpVirtualKeyboardV1,
        _: <ZwpVirtualKeyboardV1 as wayland_client::Proxy>::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

struct WaylandDevices {
    conn: Connection,
    pointer: ZwlrVirtualPointerV1,
    keyboard: ZwpVirtualKeyboardV1,
    start: Instant,
    held_buttons: HashSet<u32>,
    held_keys: HashSet<u32>,
    wire_depressed: u32,
    depressed_mods: u32,
    locked_mods: u32,
    window_dragging: bool,
    released: bool,
}

impl WaylandDevices {
    fn connect() -> Result<Self, String> {
        let wenv = detect_wayland_env();
        let wl_display = wenv
            .wayland_display
            .ok_or_else(|| "WAYLAND_DISPLAY tidak terdeteksi".to_owned())?;
        let sock_path: PathBuf = wenv.xdg_runtime_dir.join(&wl_display);
        let stream = UnixStream::connect(&sock_path)
            .map_err(|e| format!("gagal konek Wayland socket {}: {e}", sock_path.display()))?;
        let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
        let conn = Connection::from_socket(stream)
            .map_err(|e| format!("Wayland handshake gagal: {e}"))?;

        let (globals, mut queue) = registry_queue_init::<DummyState>(&conn)
            .map_err(|e| format!("registry_queue_init gagal: {e}"))?;
        let qh = queue.handle();

        let seat: WlSeat = globals
            .bind(&qh, 1..=9, ())
            .map_err(|e| format!("wl_seat tidak tersedia: {e}"))?;
        let ptr_mgr: ZwlrVirtualPointerManagerV1 = globals
            .bind(&qh, 1..=2, ())
            .map_err(|e| format!("zwlr_virtual_pointer_manager_v1 tidak tersedia: {e}"))?;
        let kbd_mgr: ZwpVirtualKeyboardManagerV1 = globals
            .bind(&qh, 1..=1, ())
            .map_err(|e| format!("zwp_virtual_keyboard_manager_v1 tidak tersedia: {e}"))?;

        let pointer = ptr_mgr.create_virtual_pointer(Some(&seat), &qh, ());
        let keyboard = kbd_mgr.create_virtual_keyboard(&seat, &qh, ());

        let keymap_bytes = US_QWERTY_KEYMAP.as_bytes();
        let tmp_name = format!(
            "kuroko-keymap-{}-{}.xkb",
            std::process::id(),
            rand::random::<u32>()
        );
        let tmp_path = wenv.xdg_runtime_dir.join(tmp_name);
        let mut file = OpenOptions::new()
            .create_new(true)
            .read(true)
            .write(true)
            .mode(0o600)
            .open(&tmp_path)
            .map_err(|e| format!("gagal buat temp keymap: {e}"))?;
        let _ = std::fs::remove_file(&tmp_path);
        file.write_all(keymap_bytes)
            .and_then(|_| file.write_all(&[0u8]))
            .map_err(|e| format!("gagal tulis XKB keymap: {e}"))?;

        let size_with_nul = (keymap_bytes.len() + 1) as u32;
        keyboard.keymap(KeymapFormat::XkbV1.into(), file.as_fd(), size_with_nul);

        queue
            .roundtrip(&mut DummyState)
            .map_err(|e| format!("Wayland roundtrip gagal: {e}"))?;

        info!("virtual Wayland touchpad + keyboard attached to {wl_display}");

        Ok(Self {
            conn,
            pointer,
            keyboard,
            start: Instant::now(),
            held_buttons: HashSet::new(),
            held_keys: HashSet::new(),
            wire_depressed: 0,
            depressed_mods: 0,
            locked_mods: 0,
            window_dragging: false,
            released: false,
        })
    }

    fn ts(&self) -> u32 {
        self.start.elapsed().as_millis() as u32
    }

    fn flush(&self) -> Result<(), String> {
        self.conn
            .flush()
            .map_err(|e| format!("Wayland flush gagal: {e}"))
    }

    fn held_key_mods(&self) -> u32 {
        let mut mask = 0u32;
        for &code in &self.held_keys {
            if let Some(bit) = modifier_bit_for_key(code) {
                mask |= bit;
            }
        }
        if self.window_dragging {
            mask |= XKB_MOD_SUPER;
        }
        mask
    }

    fn set_modifiers(&mut self, depressed: u32, locked: u32) {
        if self.depressed_mods != depressed || self.locked_mods != locked {
            self.depressed_mods = depressed;
            self.locked_mods = locked;
            self.keyboard.modifiers(depressed, 0, locked, 0);
        }
    }

    fn sync_effective_modifiers(&mut self, locked: u32) {
        let effective = self.wire_depressed | self.held_key_mods();
        self.set_modifiers(effective, locked);
    }

    fn handle_event(&mut self, ev: RemoteEvent) -> Result<(), String> {
        let t = self.ts();
        match ev {
            RemoteEvent::Move { dx, dy } => {
                if dx != 0.0 || dy != 0.0 {
                    self.pointer.motion(t, dx, dy);
                    self.pointer.frame();
                }
            }
            RemoteEvent::Button { button, down } => {
                if down {
                    self.held_buttons.insert(button);
                    self.pointer.button(t, button, ButtonState::Pressed);
                } else {
                    self.held_buttons.remove(&button);
                    self.pointer.button(t, button, ButtonState::Released);
                }
                self.pointer.frame();
            }
            RemoteEvent::Scroll { dx, dy, stop } => {
                self.pointer.axis_source(AxisSource::Finger);
                if dy != 0.0 {
                    self.pointer.axis(t, Axis::VerticalScroll, dy);
                }
                if dx != 0.0 {
                    self.pointer.axis(t, Axis::HorizontalScroll, dx);
                }
                if stop {
                    self.pointer.axis_stop(t, Axis::VerticalScroll);
                    self.pointer.axis_stop(t, Axis::HorizontalScroll);
                }
                self.pointer.frame();
            }
            RemoteEvent::PinchZoom { delta } => {
                if delta != 0.0 {
                    let (val, step) = pinch_zoom_step(delta);
                    let prev_depressed = self.depressed_mods;
                    let prev_locked = self.locked_mods;
                    let ctrl_held = (prev_depressed & XKB_MOD_CTRL) != 0;
                    if !ctrl_held {
                        self.keyboard.key(t, KEY_LEFTCTRL, 1);
                        self.set_modifiers(prev_depressed | XKB_MOD_CTRL, prev_locked);
                        let _ = self.flush();
                    }
                    let t_wheel = t.wrapping_add(1);
                    self.pointer.axis_source(AxisSource::Wheel);
                    self.pointer
                        .axis_discrete(t_wheel, Axis::VerticalScroll, val, step);
                    self.pointer.frame();
                    let _ = self.flush();
                    if !ctrl_held {
                        thread::sleep(Duration::from_millis(6));
                        self.keyboard.key(t_wheel.wrapping_add(6), KEY_LEFTCTRL, 0);
                        self.set_modifiers(prev_depressed, prev_locked);
                    }
                }
            }
            RemoteEvent::Key {
                evdev_code,
                down,
                wire_mods,
            } => {
                let (wire_dep, wire_loc) = wire_mods_to_xkb(wire_mods);
                self.wire_depressed = wire_dep;
                if evdev_code == 0 {
                    self.sync_effective_modifiers(wire_loc);
                } else {
                    if down {
                        self.held_keys.insert(evdev_code);
                    } else {
                        self.held_keys.remove(&evdev_code);
                    }
                    self.keyboard.key(t, evdev_code, u32::from(down));
                    let next_locked = if evdev_code == KEY_CAPSLOCK {
                        wire_loc
                    } else {
                        self.locked_mods | wire_loc
                    };
                    self.sync_effective_modifiers(next_locked);
                }
            }
            RemoteEvent::WindowDrag { phase, dx, dy } => match phase {
                0 => {
                    if !self.window_dragging {
                        self.window_dragging = true;
                        self.held_keys.insert(KEY_LEFTMETA);
                        self.keyboard.key(t, KEY_LEFTMETA, 1);
                        self.sync_effective_modifiers(self.locked_mods);
                        self.held_buttons.insert(BTN_LEFT);
                        self.pointer.button(t, BTN_LEFT, ButtonState::Pressed);
                        self.pointer.frame();
                    }
                }
                1 => {
                    if self.window_dragging && (dx != 0.0 || dy != 0.0) {
                        self.pointer.motion(t, dx, dy);
                        self.pointer.frame();
                    }
                }
                _ => {
                    if self.window_dragging {
                        self.window_dragging = false;
                        if self.held_buttons.remove(&BTN_LEFT) {
                            self.pointer.button(t, BTN_LEFT, ButtonState::Released);
                            self.pointer.frame();
                        }
                        if self.held_keys.remove(&KEY_LEFTMETA) {
                            self.keyboard.key(t, KEY_LEFTMETA, 0);
                        }
                        self.sync_effective_modifiers(self.locked_mods);
                    }
                }
            },
            RemoteEvent::ReleaseAll => {
                self.release_all();
                self.released = false;
            }
            RemoteEvent::Shutdown => {
                self.release_all();
            }
        }
        self.flush()
    }

    fn release_all(&mut self) {
        if self.released {
            return;
        }
        let t = self.ts();
        let btns: Vec<u32> = self.held_buttons.drain().collect();
        let had_btn = !btns.is_empty() || self.window_dragging;
        for b in &btns {
            self.pointer.button(t, *b, ButtonState::Released);
        }
        if self.window_dragging {
            self.window_dragging = false;
            if !btns.contains(&BTN_LEFT) {
                self.pointer.button(t, BTN_LEFT, ButtonState::Released);
            }
        }
        if had_btn {
            self.pointer.frame();
        }

        let keys: Vec<u32> = self.held_keys.drain().collect();
        for k in keys {
            self.keyboard.key(t, k, 0);
        }
        self.wire_depressed = 0;
        self.set_modifiers(0, 0);
        let _ = self.flush();
        self.released = true;
    }
}

impl Drop for WaylandDevices {
    fn drop(&mut self) {
        self.release_all();
        self.pointer.destroy();
        self.keyboard.destroy();
        let _ = self.flush();
    }
}

/// Handle to a dedicated OS thread driving a virtual Wayland touchpad + keyboard for a remote session.
pub struct RemoteSession {
    tx: SyncSender<RemoteEvent>,
    join: Option<JoinHandle<()>>,
}

impl RemoteSession {
    pub fn spawn() -> Result<Self, String> {
        let (tx, rx): (SyncSender<RemoteEvent>, Receiver<RemoteEvent>) = mpsc::sync_channel(1024);
        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<(), String>>(1);

        let join = thread::Builder::new()
            .name("kuroko-wl-input".to_owned())
            .spawn(move || {
                let mut dev = match WaylandDevices::connect() {
                    Ok(d) => {
                        let _ = ready_tx.send(Ok(()));
                        d
                    }
                    Err(e) => {
                        let _ = ready_tx.send(Err(e));
                        return;
                    }
                };

                while let Ok(ev) = rx.recv() {
                    let is_shutdown = matches!(ev, RemoteEvent::Shutdown);
                    if let Err(err) = dev.handle_event(ev) {
                        warn!("Wayland virtual input error: {err}");
                        break;
                    }
                    if is_shutdown {
                        break;
                    }
                }
            })
            .map_err(|e| format!("gagal spawn thread Wayland input: {e}"))?;

        match ready_rx.recv_timeout(Duration::from_secs(5)) {
            Ok(Ok(())) => Ok(Self {
                tx,
                join: Some(join),
            }),
            Ok(Err(e)) => {
                let _ = join.join();
                Err(e)
            }
            Err(_) => Err("Wayland input timeout saat inisialisasi".to_owned()),
        }
    }

    pub fn send(&self, ev: RemoteEvent) -> bool {
        let droppable = matches!(ev, RemoteEvent::Move { .. } | RemoteEvent::Scroll { .. });
        match self.tx.try_send(ev) {
            Ok(()) => true,
            Err(TrySendError::Full(_)) if droppable => true,
            Err(TrySendError::Full(_)) => false,
            Err(TrySendError::Disconnected(_)) => false,
        }
    }
}

impl Drop for RemoteSession {
    fn drop(&mut self) {
        if self.tx.try_send(RemoteEvent::Shutdown).is_ok()
            && let Some(join) = self.join.take()
        {
            let _ = join.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_move_and_button_and_scroll_packets() {
        let mut mv = [0u8; 5];
        mv[0] = 0x01;
        mv[1..3].copy_from_slice(&(40i16).to_le_bytes()); // 2.5 px
        mv[3..5].copy_from_slice(&(-24i16).to_le_bytes()); // -1.5 px
        assert_eq!(
            parse_binary_event(&mv),
            Some(RemoteEvent::Move { dx: 2.5, dy: -1.5 })
        );

        assert_eq!(
            parse_binary_event(&[0x02, 2, 1]),
            Some(RemoteEvent::Button {
                button: BTN_RIGHT,
                down: true
            })
        );

        let mut sc = [0u8; 6];
        sc[0] = 0x03;
        sc[1..3].copy_from_slice(&(0i16).to_le_bytes());
        sc[3..5].copy_from_slice(&(160i16).to_le_bytes()); // 10.0 px
        sc[5] = 0;
        assert_eq!(
            parse_binary_event(&sc),
            Some(RemoteEvent::Scroll {
                dx: 0.0,
                dy: 10.0,
                stop: false
            })
        );
    }

    #[test]
    fn parse_key_and_window_drag_packets() {
        let mut k = [0u8; 5];
        k[0] = 0x05;
        k[1..3].copy_from_slice(&(30u16).to_le_bytes()); // KEY_A
        k[3] = 1;
        k[4] = WIRE_MOD_CTRL | WIRE_MOD_SHIFT;
        assert_eq!(
            parse_binary_event(&k),
            Some(RemoteEvent::Key {
                evdev_code: 30,
                down: true,
                wire_mods: WIRE_MOD_CTRL | WIRE_MOD_SHIFT
            })
        );

        let (dep, loc) = wire_mods_to_xkb(WIRE_MOD_CTRL | WIRE_MOD_SUPER | WIRE_MOD_CAPS);
        assert_eq!(dep, XKB_MOD_CTRL | XKB_MOD_SUPER);
        assert_eq!(loc, XKB_MOD_LOCK);

        let mut wd = [0u8; 6];
        wd[0] = 0x06;
        wd[1] = 1;
        wd[2..4].copy_from_slice(&(80i16).to_le_bytes());
        wd[4..6].copy_from_slice(&(-32i16).to_le_bytes());
        assert_eq!(
            parse_binary_event(&wd),
            Some(RemoteEvent::WindowDrag {
                phase: 1,
                dx: 5.0,
                dy: -2.0
            })
        );
    }

    #[test]
    fn rejects_short_or_unknown_packets() {
        assert_eq!(parse_binary_event(&[]), None);
        assert_eq!(parse_binary_event(&[0x01, 0, 0]), None);
        assert_eq!(parse_binary_event(&[0x02, 9, 1]), None);
        assert_eq!(parse_binary_event(&[0x99, 1, 2, 3, 4, 5]), None);
    }

    #[test]
    fn pinch_zoom_step_converts_subnotch_and_discrete_deltas() {
        assert_eq!(pinch_zoom_step(-0.8), (-15.0, -1));
        assert_eq!(pinch_zoom_step(1.2), (15.0, 1));
        assert_eq!(pinch_zoom_step(-15.0), (-15.0, -1));
        assert_eq!(pinch_zoom_step(20.0), (20.0, 1));
    }
}
