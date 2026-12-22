use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use ring::digest::{digest, SHA256};
use ring::hkdf::{KeyType, Salt, HKDF_SHA256};
use ring::hmac;
use ring::rand::{SecureRandom, SystemRandom};
use serde::de::DeserializeOwned;
use serde::Serialize;

use crate::protocol::{EncryptedEnvelope, PROTOCOL_VERSION};

struct KeyLen32;

impl KeyType for KeyLen32 {
    fn len(&self) -> usize {
        32
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedPairingUri {
    pub version: u32,
    pub invite_id: String,
    pub invite_secret: String,
    pub desktop_device_id: String,
    pub desktop_fingerprint: String,
    pub desktop_name: String,
    pub endpoints: Vec<String>,
    pub expires_at_ms: i64,
    pub tls_fingerprint: Option<String>,
}

pub fn random_bytes(len: usize) -> Result<Vec<u8>, String> {
    let rng = SystemRandom::new();
    let mut out = vec![0u8; len];
    rng.fill(&mut out)
        .map_err(|_| "System RNG failure".to_string())?;
    Ok(out)
}

pub fn random_hex(num_bytes: usize) -> Result<String, String> {
    Ok(hex::encode(random_bytes(num_bytes)?))
}

pub fn random_invite_secret() -> Result<String, String> {
    Ok(URL_SAFE_NO_PAD.encode(random_bytes(32)?))
}

pub fn decode_invite_secret(invite_secret: &str) -> Result<Vec<u8>, String> {
    let bytes = URL_SAFE_NO_PAD
        .decode(invite_secret)
        .map_err(|_| "Invalid invite secret encoding".to_string())?;
    if bytes.len() != 32 {
        return Err("Invite secret must decode to 32 bytes".to_string());
    }
    Ok(bytes)
}

pub fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    let d = digest(&SHA256, data);
    let mut out = [0u8; 32];
    out.copy_from_slice(d.as_ref());
    out
}

pub fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let signing_key = hmac::Key::new(hmac::HMAC_SHA256, key);
    let tag = hmac::sign(&signing_key, data);
    let mut out = [0u8; 32];
    out.copy_from_slice(tag.as_ref());
    out
}

pub fn hkdf_sha256_32(salt: &[u8], ikm: &[u8], info: &[u8]) -> Result<[u8; 32], String> {
    let prk = Salt::new(HKDF_SHA256, salt).extract(ikm);
    let info_slices = [info];
    let okm = prk
        .expand(&info_slices, KeyLen32)
        .map_err(|_| "HKDF expand failed".to_string())?;
    let mut out = [0u8; 32];
    okm.fill(&mut out)
        .map_err(|_| "HKDF fill failed".to_string())?;
    Ok(out)
}

pub fn desktop_fingerprint(desktop_device_id: &str, invite_secret: &str) -> String {
    let input = format!("vega-sync-v2-fp:{desktop_device_id}:{invite_secret}");
    let full = sha256_bytes(input.as_bytes());
    hex::encode(&full[..16])
}

pub fn compute_pair_proof(
    invite_secret: &str,
    invite_id: &str,
    phone_device_id: &str,
    phone_nonce: &str,
) -> Result<String, String> {
    let secret = decode_invite_secret(invite_secret)?;
    let msg = format!("vega-sync-v2-pair-req:{invite_id}:{phone_device_id}:{phone_nonce}");
    Ok(hex::encode(hmac_sha256(&secret, msg.as_bytes())))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn verify_pair_proof(
    invite_secret: &str,
    invite_id: &str,
    phone_device_id: &str,
    phone_nonce: &str,
    proof_hex: &str,
) -> bool {
    let Ok(secret) = decode_invite_secret(invite_secret) else {
        return false;
    };
    let Ok(provided_bytes) = hex::decode(proof_hex.trim()) else {
        return false;
    };
    let key = hmac::Key::new(hmac::HMAC_SHA256, &secret);
    let msg = format!("vega-sync-v2-pair-req:{invite_id}:{phone_device_id}:{phone_nonce}");
    hmac::verify(&key, msg.as_bytes(), &provided_bytes).is_ok()
}

pub fn derive_pair_key(
    invite_secret: &str,
    desktop_device_id: &str,
    phone_device_id: &str,
    invite_id: &str,
    phone_nonce: &str,
) -> Result<[u8; 32], String> {
    let secret = decode_invite_secret(invite_secret)?;
    let salt = format!("{desktop_device_id}|{phone_device_id}");
    let info = format!("vega-sync-v2-pair-key:{invite_id}:{phone_nonce}");
    hkdf_sha256_32(salt.as_bytes(), &secret, info.as_bytes())
}

pub fn compute_confirmation_code(
    pair_key: &[u8; 32],
    desktop_device_id: &str,
    phone_device_id: &str,
    invite_id: &str,
) -> String {
    let msg = format!("vega-sync-v2-sas:{desktop_device_id}:{phone_device_id}:{invite_id}");
    let mac = hmac_sha256(pair_key, msg.as_bytes());
    let num = u32::from_be_bytes([mac[0], mac[1], mac[2], mac[3]]) % 1_000_000;
    format!("{num:06}")
}

pub fn key_fingerprint(pair_key: &[u8; 32]) -> String {
    let prefix = b"vega-sync-v2-key-fp:";
    let mut data = Vec::with_capacity(prefix.len() + pair_key.len());
    data.extend_from_slice(prefix);
    data.extend_from_slice(pair_key);
    hex::encode(sha256_bytes(&data))
}

pub fn derive_hello_key(
    pair_key: &[u8; 32],
    peer_device_id: &str,
    desktop_device_id: &str,
    client_nonce: &str,
) -> Result<[u8; 32], String> {
    let info = format!("vega-sync-v2-hello:{peer_device_id}:{desktop_device_id}");
    hkdf_sha256_32(client_nonce.as_bytes(), pair_key, info.as_bytes())
}

pub fn derive_session_key(
    pair_key: &[u8; 32],
    session_id: &str,
    peer_device_id: &str,
    desktop_device_id: &str,
    client_nonce: &str,
    server_nonce: &str,
) -> Result<[u8; 32], String> {
    let salt = format!("{client_nonce}|{server_nonce}");
    let info = format!("vega-sync-v2-session:{session_id}:{peer_device_id}:{desktop_device_id}");
    hkdf_sha256_32(salt.as_bytes(), pair_key, info.as_bytes())
}

pub fn derive_signal_key(
    pair_key: &[u8; 32],
    device_id_a: &str,
    device_id_b: &str,
) -> Result<[u8; 32], String> {
    let mut ordered = [device_id_a.trim(), device_id_b.trim()];
    ordered.sort();
    let info = format!("room:{}|{}", ordered[0], ordered[1]);
    hkdf_sha256_32(b"vega-sync-v2-signal", pair_key, info.as_bytes())
}

pub fn derive_room_id(signal_key: &[u8; 32]) -> String {
    let msg = format!("vega-sync-v2-room:{}", hex::encode(signal_key));
    hex::encode(sha256_bytes(msg.as_bytes()))
}

pub fn derive_signal_token(signal_key: &[u8; 32]) -> String {
    let msg = format!("vega-sync-v2-join:{}", hex::encode(signal_key));
    hex::encode(sha256_bytes(msg.as_bytes()))
}

pub fn hello_c2s_aad(peer_device_id: &str, client_nonce: &str) -> Vec<u8> {
    format!("hello:c2s:{peer_device_id}:{client_nonce}").into_bytes()
}

pub fn hello_s2c_aad(peer_device_id: &str, client_nonce: &str, server_nonce: &str) -> Vec<u8> {
    format!("hello:s2c:{peer_device_id}:{client_nonce}:{server_nonce}").into_bytes()
}

pub fn rpc_c2s_aad(session_id: &str, seq: u64) -> Vec<u8> {
    format!("rpc:c2s:{session_id}:{seq}").into_bytes()
}

pub fn rpc_s2c_aad(session_id: &str, seq: u64) -> Vec<u8> {
    format!("rpc:s2c:{session_id}:{seq}").into_bytes()
}

pub fn file_c2s_aad(
    session_id: &str,
    seq: u64,
    transfer_id: &str,
    offset: u64,
    len: usize,
    chunk_sha256: &str,
) -> Vec<u8> {
    format!("file:c2s:{session_id}:{seq}:{transfer_id}:{offset}:{len}:{chunk_sha256}").into_bytes()
}

pub fn file_s2c_aad(
    session_id: &str,
    seq: u64,
    media_key: &str,
    offset: u64,
    len: usize,
    chunk_sha256: &str,
) -> Vec<u8> {
    format!("file:s2c:{session_id}:{seq}:{media_key}:{offset}:{len}:{chunk_sha256}").into_bytes()
}

pub fn is_valid_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn constant_time_hex_eq(a: &str, b: &str) -> bool {
    let a_lower = a.trim().to_ascii_lowercase();
    let b_lower = b.trim().to_ascii_lowercase();
    constant_time_eq(a_lower.as_bytes(), b_lower.as_bytes())
}

pub fn seal_binary_frame_with_iv(
    key_bytes: &[u8; 32],
    iv: &[u8; NONCE_LEN],
    aad: &[u8],
    plaintext: &[u8],
) -> Result<Vec<u8>, String> {
    let mut frame = Vec::with_capacity(NONCE_LEN + plaintext.len() + AES_256_GCM.tag_len());
    frame.extend_from_slice(iv);
    frame.extend_from_slice(plaintext);
    let unbound = UnboundKey::new(&AES_256_GCM, key_bytes)
        .map_err(|_| "Invalid AES-256-GCM key".to_string())?;
    let key = LessSafeKey::new(unbound);
    let mut payload = frame.split_off(NONCE_LEN);
    key.seal_in_place_append_tag(
        Nonce::assume_unique_for_key(*iv),
        Aad::from(aad),
        &mut payload,
    )
    .map_err(|_| "Binary encryption failed".to_string())?;
    frame.extend_from_slice(&payload);
    Ok(frame)
}

pub fn seal_binary_frame(
    key_bytes: &[u8; 32],
    aad: &[u8],
    plaintext: &[u8],
) -> Result<Vec<u8>, String> {
    let iv_vec = random_bytes(NONCE_LEN)?;
    let mut iv = [0u8; NONCE_LEN];
    iv.copy_from_slice(&iv_vec);
    seal_binary_frame_with_iv(key_bytes, &iv, aad, plaintext)
}

pub fn open_binary_frame(
    key_bytes: &[u8; 32],
    aad: &[u8],
    frame: &[u8],
) -> Result<Vec<u8>, String> {
    if frame.len() < NONCE_LEN + AES_256_GCM.tag_len() {
        return Err("Binary frame too short".to_string());
    }
    let mut iv = [0u8; NONCE_LEN];
    iv.copy_from_slice(&frame[..NONCE_LEN]);
    let mut buf = frame[NONCE_LEN..].to_vec();
    let unbound = UnboundKey::new(&AES_256_GCM, key_bytes)
        .map_err(|_| "Invalid AES-256-GCM key".to_string())?;
    let key = LessSafeKey::new(unbound);
    let plaintext = key
        .open_in_place(Nonce::assume_unique_for_key(iv), Aad::from(aad), &mut buf)
        .map_err(|_| "Binary frame authentication failed".to_string())?;
    Ok(plaintext.to_vec())
}

pub fn seal_json_with_iv<T: Serialize>(
    key_bytes: &[u8; 32],
    iv: &[u8; NONCE_LEN],
    aad: &[u8],
    value: &T,
) -> Result<EncryptedEnvelope, String> {
    let mut in_out = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    let unbound = UnboundKey::new(&AES_256_GCM, key_bytes)
        .map_err(|_| "Invalid AES-256-GCM key".to_string())?;
    let key = LessSafeKey::new(unbound);
    key.seal_in_place_append_tag(
        Nonce::assume_unique_for_key(*iv),
        Aad::from(aad),
        &mut in_out,
    )
    .map_err(|_| "Encryption failed".to_string())?;
    Ok(EncryptedEnvelope {
        iv: STANDARD.encode(iv),
        ciphertext: STANDARD.encode(in_out),
    })
}

pub fn seal_json<T: Serialize>(
    key_bytes: &[u8; 32],
    aad: &[u8],
    value: &T,
) -> Result<EncryptedEnvelope, String> {
    let iv_vec = random_bytes(NONCE_LEN)?;
    let mut iv = [0u8; NONCE_LEN];
    iv.copy_from_slice(&iv_vec);
    seal_json_with_iv(key_bytes, &iv, aad, value)
}

pub fn open_json<T: DeserializeOwned>(
    key_bytes: &[u8; 32],
    aad: &[u8],
    envelope: &EncryptedEnvelope,
) -> Result<T, String> {
    let iv_vec = STANDARD
        .decode(envelope.iv.trim())
        .map_err(|_| "Invalid envelope IV encoding".to_string())?;
    if iv_vec.len() != NONCE_LEN {
        return Err("Envelope IV must be 12 bytes".to_string());
    }
    let mut iv = [0u8; NONCE_LEN];
    iv.copy_from_slice(&iv_vec);
    let mut buf = STANDARD
        .decode(envelope.ciphertext.trim())
        .map_err(|_| "Invalid envelope ciphertext encoding".to_string())?;
    if buf.len() < AES_256_GCM.tag_len() {
        return Err("Envelope ciphertext too short".to_string());
    }
    let unbound = UnboundKey::new(&AES_256_GCM, key_bytes)
        .map_err(|_| "Invalid AES-256-GCM key".to_string())?;
    let key = LessSafeKey::new(unbound);
    let plaintext = key
        .open_in_place(Nonce::assume_unique_for_key(iv), Aad::from(aad), &mut buf)
        .map_err(|_| "Authentication failed".to_string())?;
    serde_json::from_slice(plaintext).map_err(|e| format!("Invalid decrypted payload: {e}"))
}

pub fn encode_uri_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        let is_unreserved = byte.is_ascii_alphanumeric()
            || matches!(byte, b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')');
        if is_unreserved {
            out.push(byte as char);
        } else {
            out.push('%');
            out.push_str(&format!("{byte:02X}"));
        }
    }
    out
}

pub fn decode_uri_component(input: &str) -> Result<String, String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err("Truncated percent escape".to_string());
            }
            let hex_pair = std::str::from_utf8(&bytes[i + 1..i + 3])
                .map_err(|_| "Invalid percent escape".to_string())?;
            let decoded = u8::from_str_radix(hex_pair, 16)
                .map_err(|_| "Invalid hex digit in percent escape".to_string())?;
            out.push(decoded);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "Invalid UTF-8 in URI component".to_string())
}

pub fn build_pairing_uri(
    invite_id: &str,
    invite_secret: &str,
    desktop_device_id: &str,
    desktop_fingerprint: &str,
    desktop_name: &str,
    endpoints: &[String],
    expires_at_ms: i64,
) -> String {
    build_pairing_uri_with_tls(
        invite_id,
        invite_secret,
        desktop_device_id,
        desktop_fingerprint,
        desktop_name,
        endpoints,
        expires_at_ms,
        None,
    )
}

pub fn build_pairing_uri_with_tls(
    invite_id: &str,
    invite_secret: &str,
    desktop_device_id: &str,
    desktop_fingerprint: &str,
    desktop_name: &str,
    endpoints: &[String],
    expires_at_ms: i64,
    tls_fingerprint: Option<&str>,
) -> String {
    let mut uri = format!(
        "vega-sync://pair?v={PROTOCOL_VERSION}&id={}&s={}&d={}&fp={}&n={}&e={}&exp={expires_at_ms}",
        encode_uri_component(invite_id),
        encode_uri_component(invite_secret),
        encode_uri_component(desktop_device_id),
        encode_uri_component(desktop_fingerprint),
        encode_uri_component(desktop_name),
        encode_uri_component(&endpoints.join(",")),
    );
    if let Some(pin) = tls_fingerprint.map(str::trim).filter(|s| !s.is_empty()) {
        uri.push_str("&tls=");
        uri.push_str(&encode_uri_component(&pin.to_ascii_lowercase()));
    }
    uri
}

pub fn parse_pairing_uri(uri: &str) -> Result<ParsedPairingUri, String> {
    let query = uri
        .trim()
        .strip_prefix("vega-sync://pair?")
        .ok_or_else(|| "Unsupported pairing URI scheme".to_string())?;

    let mut version = None;
    let mut invite_id = None;
    let mut invite_secret = None;
    let mut desktop_device_id = None;
    let mut desktop_fp = None;
    let mut desktop_name = None;
    let mut endpoints_raw = None;
    let mut expires_at_ms = None;
    let mut tls_fingerprint = None;

    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair
            .split_once('=')
            .ok_or_else(|| "Malformed pairing URI parameter".to_string())?;
        let decoded = decode_uri_component(v)?;
        match k {
            "v" => version = Some(decoded.parse::<u32>().map_err(|_| "Invalid version".to_string())?),
            "id" => invite_id = Some(decoded),
            "s" => invite_secret = Some(decoded),
            "d" => desktop_device_id = Some(decoded),
            "fp" => desktop_fp = Some(decoded),
            "n" => desktop_name = Some(decoded),
            "e" => endpoints_raw = Some(decoded),
            "tls" => tls_fingerprint = Some(decoded),
            "exp" => {
                expires_at_ms = Some(decoded.parse::<i64>().map_err(|_| "Invalid expiry".to_string())?)
            }
            _ => {}
        }
    }

    let version = version.ok_or_else(|| "Missing protocol version".to_string())?;
    if version != PROTOCOL_VERSION {
        return Err(format!("Unsupported pairing protocol version: {version}"));
    }
    let invite_id = invite_id.filter(|s| !s.is_empty()).ok_or("Missing invite id")?;
    let invite_secret = invite_secret.ok_or("Missing invite secret")?;
    decode_invite_secret(&invite_secret)?;
    let desktop_device_id = desktop_device_id
        .filter(|s| !s.is_empty())
        .ok_or("Missing desktop device id")?;
    let desktop_fp = desktop_fp
        .filter(|s| s.len() == 32)
        .ok_or("Missing or invalid desktop fingerprint")?;
    let expected_fp = desktop_fingerprint(&desktop_device_id, &invite_secret);
    if !constant_time_eq(expected_fp.as_bytes(), desktop_fp.to_ascii_lowercase().as_bytes()) {
        return Err("Desktop fingerprint mismatch".to_string());
    }
    let desktop_name = desktop_name.unwrap_or_else(|| "Vega Desktop".to_string());
    let endpoints: Vec<String> = endpoints_raw
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    if endpoints.is_empty() {
        return Err("Pairing URI contains no endpoints".to_string());
    }
    let expires_at_ms = expires_at_ms.ok_or("Missing pairing expiry")?;
    let tls_fingerprint = match tls_fingerprint {
        Some(raw) => {
            let normalized = raw.trim().to_ascii_lowercase();
            if !is_valid_sha256_hex(&normalized) {
                return Err("Invalid TLS certificate fingerprint".to_string());
            }
            Some(normalized)
        }
        None => None,
    };

    Ok(ParsedPairingUri {
        version,
        invite_id,
        invite_secret,
        desktop_device_id,
        desktop_fingerprint: expected_fp,
        desktop_name,
        endpoints,
        expires_at_ms,
        tls_fingerprint,
    })
}
