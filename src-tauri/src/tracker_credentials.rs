use serde::Deserialize;
use tauri::WebviewWindow;

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Tracker {
    Trakt,
    AniList,
    MyAnimeList,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Slot {
    Client,
    Session,
}

const UNAVAILABLE: &str = "Unable to access the system credential store. Unlock it and try again.";
const MAX_BYTES: usize = 16_384;
const SAVE_FAILED: &str = "Unable to save the tracker account in the system credential store.";

#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
fn credential_name(tracker: Tracker, slot: Slot) -> String {
    let tracker = match tracker {
        Tracker::Trakt => "trakt",
        Tracker::AniList => "anilist",
        Tracker::MyAnimeList => "myanimelist",
    };
    let slot = match slot {
        Slot::Client => "client",
        Slot::Session => "session",
    };
    format!("{tracker}:{slot}")
}

#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
fn credential(name: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new("com.vega.desktop.tracking", name).map_err(|_| UNAVAILABLE.to_owned())
}

#[cfg(any(windows, test))]
mod windows_chunks {
    use super::{MAX_BYTES, UNAVAILABLE};

    const BLOB_BYTES: usize = 2_560;
    const MAX_CHUNKS: usize = MAX_BYTES.div_ceil(BLOB_BYTES);
    // Legacy set_password blobs are always even-length UTF-16LE. An odd-length
    // header (magic, bank, little-endian byte length) cannot collide with them.
    const MAGIC: &[u8; 8] = b"Vega:v1:";

    pub(super) trait Store {
        fn get(&self, name: &str) -> Result<Option<Vec<u8>>, String>;
        fn set(&mut self, name: &str, data: &[u8]) -> Result<(), String>;
        fn remove(&mut self, name: &str) -> Result<(), String>;
    }

    #[cfg(windows)]
    pub(super) struct Keyring;

    #[cfg(windows)]
    impl Store for Keyring {
        fn get(&self, name: &str) -> Result<Option<Vec<u8>>, String> {
            match super::credential(name)?.get_secret() {
                Ok(data) => Ok(Some(data)),
                Err(keyring::Error::NoEntry) => Ok(None),
                Err(_) => Err(UNAVAILABLE.into()),
            }
        }

        fn set(&mut self, name: &str, data: &[u8]) -> Result<(), String> {
            super::credential(name)?
                .set_secret(data)
                .map_err(|_| super::SAVE_FAILED.into())
        }

        fn remove(&mut self, name: &str) -> Result<(), String> {
            match super::credential(name)?.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(_) => Err(UNAVAILABLE.into()),
            }
        }
    }

    // Keep each multi-entry operation together across Tauri blocking workers.
    #[cfg(windows)]
    pub(super) fn with_keyring<T>(
        operation: impl FnOnce(&mut Keyring) -> Result<T, String>,
    ) -> Result<T, String> {
        static STORE: std::sync::Mutex<Keyring> = std::sync::Mutex::new(Keyring);
        let mut store = STORE.lock().map_err(|_| UNAVAILABLE.to_owned())?;
        operation(&mut store)
    }

    fn header(root: &[u8]) -> Result<Option<(u8, usize)>, String> {
        if root.len() % 2 == 0 {
            return Ok(None);
        }
        if let Some(&[bank @ 0..=1, lo, hi]) = root.strip_prefix(MAGIC) {
            let len = u16::from_le_bytes([lo, hi]) as usize;
            if (1..=MAX_BYTES).contains(&len) {
                return Ok(Some((bank, len)));
            }
        }
        Err(UNAVAILABLE.into())
    }

    fn part(name: &str, bank: u8, index: usize) -> String {
        format!("{name}:v1:{bank}:{index}")
    }

    pub(super) fn read(store: &impl Store, name: &str) -> Result<Option<String>, String> {
        let Some(root) = store.get(name)? else {
            return Ok(None);
        };
        let Some((bank, len)) = header(&root)? else {
            let units = root
                .chunks_exact(2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]));
            return char::decode_utf16(units)
                .collect::<Result<String, _>>()
                .map(Some)
                .map_err(|_| UNAVAILABLE.into());
        };
        let mut data = Vec::with_capacity(len);
        for index in 0..len.div_ceil(BLOB_BYTES) {
            let chunk = store.get(&part(name, bank, index))?.ok_or(UNAVAILABLE)?;
            if chunk.len() != BLOB_BYTES.min(len - data.len()) {
                return Err(UNAVAILABLE.into());
            }
            data.extend_from_slice(&chunk);
        }
        String::from_utf8(data)
            .map(Some)
            .map_err(|_| UNAVAILABLE.into())
    }

    fn clear_bank(store: &mut impl Store, name: &str, bank: u8) -> Result<(), String> {
        let mut result = Ok(());
        for index in 0..MAX_CHUNKS {
            result = result.and(store.remove(&part(name, bank, index)));
        }
        result
    }

    pub(super) fn write(store: &mut impl Store, name: &str, value: &str) -> Result<(), String> {
        let root = store.get(name)?.unwrap_or_default();
        let previous = header(&root)?;
        if value.encode_utf16().count() * 2 <= BLOB_BYTES {
            let password: Vec<_> = value.encode_utf16().flat_map(u16::to_le_bytes).collect();
            store.set(name, &password)?;
        } else {
            // Stage UTF-8 bytes in the inactive bank. Publishing the root is the
            // only commit point, so even a failed root write leaves the old value usable.
            let bank = previous.map_or(0, |(active, _)| 1 - active);
            let mut marker = MAGIC.to_vec();
            marker.push(bank);
            marker.extend_from_slice(&(value.len() as u16).to_le_bytes());
            let staged = value
                .as_bytes()
                .chunks(BLOB_BYTES)
                .enumerate()
                .try_for_each(|(index, chunk)| store.set(&part(name, bank, index), chunk))
                .and_then(|_| store.set(name, &marker));
            if let Err(error) = staged {
                let _ = clear_bank(store, name, bank);
                return Err(error);
            }
        }
        // A cleanup failure cannot roll back a committed replacement. Delete
        // always sweeps both banks, including remnants of interrupted writes.
        if let Some((bank, _)) = previous {
            let _ = clear_bank(store, name, bank);
        }
        Ok(())
    }

    pub(super) fn delete(store: &mut impl Store, name: &str) -> Result<(), String> {
        store.remove(name)?;
        clear_bank(store, name, 0).and(clear_bank(store, name, 1))
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::collections::HashMap;

        const NAME: &str = "trakt:session";

        #[derive(Default)]
        struct Mock {
            entries: HashMap<String, Vec<u8>>,
            fail_set: Option<String>,
            fail_remove: Option<String>,
        }

        impl Store for Mock {
            fn get(&self, name: &str) -> Result<Option<Vec<u8>>, String> {
                Ok(self.entries.get(name).cloned())
            }

            fn set(&mut self, name: &str, data: &[u8]) -> Result<(), String> {
                assert!(data.len() <= BLOB_BYTES);
                if self.fail_set.as_deref() == Some(name) {
                    return Err("mock write failure".into());
                }
                self.entries.insert(name.into(), data.to_vec());
                Ok(())
            }

            fn remove(&mut self, name: &str) -> Result<(), String> {
                if self.fail_remove.as_deref() == Some(name) {
                    return Err("mock deletion failure".into());
                }
                self.entries.remove(name);
                Ok(())
            }
        }

        #[test]
        fn legacy_password_and_exact_utf16_limit() {
            let mut store = Mock::default();
            store.set(NAME, &[b'a', 0, 0x3d, 0xd8, 0x00, 0xde]).unwrap();
            assert_eq!(read(&store, NAME).unwrap().as_deref(), Some("a😀"));
            let exact = "😀".repeat(BLOB_BYTES / 4);
            write(&mut store, NAME, &exact).unwrap();
            assert_eq!(
                store.entries[NAME],
                [0x3d, 0xd8, 0x00, 0xde].repeat(BLOB_BYTES / 4)
            );
            let longer = exact + "x";
            write(&mut store, NAME, &longer).unwrap();
            assert_eq!(read(&store, NAME).unwrap(), Some(longer));
        }

        #[test]
        fn max_session_round_trips_across_a_split_utf8_character() {
            let mut store = Mock::default();
            let mut value = r#"{"token":""#.to_owned();
            value.push_str(&"a".repeat(BLOB_BYTES - value.len() - 1));
            value.push('😀');
            value.push_str(&"b".repeat(MAX_BYTES - value.len() - 2));
            value.push_str(r#""}"#);
            assert_eq!(value.len(), MAX_BYTES);
            write(&mut store, NAME, &value).unwrap();
            assert_eq!(read(&store, NAME).unwrap(), Some(value));
            assert_eq!(store.entries.len(), 1 + MAX_CHUNKS);
            store.entries.remove(&part(NAME, 0, 1));
            assert!(read(&store, NAME).is_err());
        }

        #[test]
        fn failed_chunk_or_root_write_preserves_previous_value() {
            let mut store = Mock::default();
            let old = "a".repeat(MAX_BYTES);
            let new = "b".repeat(BLOB_BYTES + 1);
            write(&mut store, NAME, &old).unwrap();
            let saved = store.entries.clone();
            for key in [part(NAME, 1, 1), NAME.into()] {
                store.fail_set = Some(key);
                assert!(write(&mut store, NAME, &new).is_err());
                assert_eq!(store.entries, saved);
                assert_eq!(read(&store, NAME).unwrap().as_ref(), Some(&old));
            }
            store.fail_set = None;
            write(&mut store, NAME, &new).unwrap();
            assert_eq!(read(&store, NAME).unwrap(), Some(new));
            assert_eq!(store.entries.len(), 3);
            write(&mut store, NAME, "short").unwrap();
            assert_eq!(store.entries.len(), 1);
            assert_eq!(read(&store, NAME).unwrap().as_deref(), Some("short"));
        }

        #[test]
        fn delete_retries_orphans_and_leaves_other_slots_alone() {
            let mut store = Mock::default();
            let value = "x".repeat(MAX_BYTES);
            write(&mut store, NAME, &value).unwrap();
            write(&mut store, "trakt:client", "other").unwrap();
            store.set(&part(NAME, 1, 0), b"interrupted").unwrap();
            store.fail_remove = Some(NAME.into());
            assert!(delete(&mut store, NAME).is_err());
            assert_eq!(read(&store, NAME).unwrap(), Some(value));
            store.fail_remove = Some(part(NAME, 0, 1));
            assert!(delete(&mut store, NAME).is_err());
            assert_eq!(read(&store, NAME).unwrap(), None);
            assert_eq!(store.entries.len(), 2);
            store.fail_remove = None;
            delete(&mut store, NAME).unwrap();
            delete(&mut store, NAME).unwrap();
            assert_eq!(store.entries.len(), 1);
            assert_eq!(
                read(&store, "trakt:client").unwrap().as_deref(),
                Some("other")
            );
        }
    }
}

fn require_main_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Tracker credentials are available in the main window only.".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn read_tracker_credential(
    window: WebviewWindow,
    tracker: Tracker,
    slot: Slot,
) -> Result<Option<String>, String> {
    require_main_window(&window)?;
    #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
    return tauri::async_runtime::spawn_blocking(move || {
        let name = credential_name(tracker, slot);
        #[cfg(windows)]
        return windows_chunks::with_keyring(|store| windows_chunks::read(store, &name));
        #[cfg(not(windows))]
        match credential(&name)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(UNAVAILABLE.to_owned()),
        }
    })
    .await
    .map_err(|_| UNAVAILABLE.to_owned())?;
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        let _ = (tracker, slot);
        Err(UNAVAILABLE.into())
    }
}

#[tauri::command]
pub async fn write_tracker_credential(
    window: WebviewWindow,
    tracker: Tracker,
    slot: Slot,
    value: String,
) -> Result<(), String> {
    require_main_window(&window)?;
    if value.is_empty() || value.len() > MAX_BYTES {
        return Err("Invalid tracker credential size.".into());
    }
    #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
    return tauri::async_runtime::spawn_blocking(move || {
        let name = credential_name(tracker, slot);
        #[cfg(windows)]
        return windows_chunks::with_keyring(|store| windows_chunks::write(store, &name, &value));
        #[cfg(not(windows))]
        credential(&name)?
            .set_password(&value)
            .map_err(|_| SAVE_FAILED.to_owned())
    })
    .await
    .map_err(|_| UNAVAILABLE.to_owned())?;
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        let _ = (tracker, slot);
        Err(UNAVAILABLE.into())
    }
}

#[tauri::command]
pub async fn delete_tracker_credential(
    window: WebviewWindow,
    tracker: Tracker,
    slot: Slot,
) -> Result<(), String> {
    require_main_window(&window)?;
    #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
    return tauri::async_runtime::spawn_blocking(move || {
        let name = credential_name(tracker, slot);
        #[cfg(windows)]
        return windows_chunks::with_keyring(|store| windows_chunks::delete(store, &name));
        #[cfg(not(windows))]
        match credential(&name)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(UNAVAILABLE.to_owned()),
        }
    })
    .await
    .map_err(|_| UNAVAILABLE.to_owned())?;
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        let _ = (tracker, slot);
        Err(UNAVAILABLE.into())
    }
}
