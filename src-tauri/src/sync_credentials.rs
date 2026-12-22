use vega_sync_lan::CredentialVault;

const SERVICE_NAME: &str = "com.vega.desktop.sync";
const TLS_KEY_ACCOUNT: &str = "tls:server-p256-pkcs8";
const UNAVAILABLE: &str = "Unable to access the system credential store.";

fn account_name(device_id: &str) -> String {
    format!("pair:{device_id}")
}

#[derive(Default)]
pub struct OsKeyringCredentialVault;

impl OsKeyringCredentialVault {
    pub fn new() -> Self {
        Self
    }

    #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
    fn entry(device_id: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(SERVICE_NAME, &account_name(device_id))
            .map_err(|_| UNAVAILABLE.to_string())
    }
}

impl CredentialVault for OsKeyringCredentialVault {
    fn get_pair_key(&self, device_id: &str) -> Result<Option<[u8; 32]>, String> {
        #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
        {
            let value = match Self::entry(device_id)?.get_password() {
                Ok(v) => v,
                Err(keyring::Error::NoEntry) => return Ok(None),
                Err(_) => return Err(UNAVAILABLE.to_string()),
            };
            let decoded = hex::decode(value.trim())
                .map_err(|_| "Corrupted sync credential encoding".to_string())?;
            if decoded.len() != 32 {
                return Err("Corrupted sync credential length".to_string());
            }
            let mut key = [0u8; 32];
            key.copy_from_slice(&decoded);
            return Ok(Some(key));
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
        {
            let _ = device_id;
            Err(UNAVAILABLE.to_string())
        }
    }

    fn set_pair_key(&self, device_id: &str, key: &[u8; 32]) -> Result<(), String> {
        #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
        {
            let encoded = hex::encode(key);
            return Self::entry(device_id)?
                .set_password(&encoded)
                .map_err(|_| "Unable to save sync credential in the system credential store.".to_string());
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
        {
            let _ = (device_id, key);
            Err(UNAVAILABLE.to_string())
        }
    }

    fn delete_pair_key(&self, device_id: &str) -> Result<(), String> {
        #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
        {
            return match Self::entry(device_id)?.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(_) => Err(UNAVAILABLE.to_string()),
            };
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
        {
            let _ = device_id;
            Ok(())
        }
    }

    fn get_tls_key(&self) -> Result<Option<Vec<u8>>, String> {
        #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
        {
            let entry = keyring::Entry::new(SERVICE_NAME, TLS_KEY_ACCOUNT)
                .map_err(|_| UNAVAILABLE.to_string())?;
            let value = match entry.get_password() {
                Ok(v) => v,
                Err(keyring::Error::NoEntry) => return Ok(None),
                Err(_) => return Err(UNAVAILABLE.to_string()),
            };
            let decoded = hex::decode(value.trim())
                .map_err(|_| "Corrupted sync TLS key encoding".to_string())?;
            return Ok(Some(decoded));
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
        {
            Err(UNAVAILABLE.to_string())
        }
    }

    fn set_tls_key(&self, pkcs8_der: &[u8]) -> Result<(), String> {
        #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
        {
            let entry = keyring::Entry::new(SERVICE_NAME, TLS_KEY_ACCOUNT)
                .map_err(|_| UNAVAILABLE.to_string())?;
            let encoded = hex::encode(pkcs8_der);
            return entry
                .set_password(&encoded)
                .map_err(|_| "Unable to save sync TLS key in the system credential store.".to_string());
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
        {
            let _ = pkcs8_der;
            Err(UNAVAILABLE.to_string())
        }
    }

    fn delete_tls_key(&self) -> Result<(), String> {
        #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
        {
            let entry = keyring::Entry::new(SERVICE_NAME, TLS_KEY_ACCOUNT)
                .map_err(|_| UNAVAILABLE.to_string())?;
            return match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(_) => Err(UNAVAILABLE.to_string()),
            };
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
        {
            Ok(())
        }
    }
}
