use std::net::IpAddr;
use std::path::Path;
use std::sync::Arc;

use ring::rand::SystemRandom;
use ring::signature::{
    EcdsaKeyPair, KeyPair, UnparsedPublicKey, ECDSA_P256_SHA256_ASN1,
    ECDSA_P256_SHA256_ASN1_SIGNING,
};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{verify_tls12_signature, verify_tls13_signature, CryptoProvider};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, Error as TlsError, ServerConfig, SignatureScheme};

use crate::crypto::{constant_time_hex_eq, is_valid_sha256_hex, random_bytes, sha256_bytes};
use crate::server::CredentialVault;

const CERT_VALIDITY_SECS: i64 = 10 * 365 * 86_400;
const CERT_BACKDATE_SECS: i64 = 86_400;
const CERT_RENEW_MARGIN_SECS: i64 = 30 * 86_400;

const OID_CN: &[u8] = &[0x55, 0x04, 0x03];
const OID_EC_PUBLIC_KEY: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01];
const OID_PRIME256V1: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07];
const OID_ECDSA_SHA256: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02];
const OID_BASIC_CONSTRAINTS: &[u8] = &[0x55, 0x1d, 0x13];
const OID_KEY_USAGE: &[u8] = &[0x55, 0x1d, 0x0f];
const OID_EXT_KEY_USAGE: &[u8] = &[0x55, 0x1d, 0x25];
const OID_SERVER_AUTH: &[u8] = &[0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01];
const OID_SUBJECT_ALT_NAME: &[u8] = &[0x55, 0x1d, 0x11];

#[derive(Clone)]
pub struct TlsIdentity {
    pub pkcs8_der: Vec<u8>,
    pub cert_der: Vec<u8>,
    pub cert_sha256: String,
    pub not_after_unix: i64,
}

fn der_len(len: usize) -> Vec<u8> {
    if len < 128 {
        return vec![len as u8];
    }
    let mut tmp = [0u8; std::mem::size_of::<usize>()];
    let mut n = len;
    let mut i = tmp.len();
    while n > 0 {
        i -= 1;
        tmp[i] = (n & 0xff) as u8;
        n >>= 8;
    }
    let count = tmp.len() - i;
    let mut out = Vec::with_capacity(1 + count);
    out.push(0x80 | count as u8);
    out.extend_from_slice(&tmp[i..]);
    out
}

fn der_tlv(tag: u8, body: &[u8]) -> Vec<u8> {
    let len_bytes = der_len(body.len());
    let mut out = Vec::with_capacity(1 + len_bytes.len() + body.len());
    out.push(tag);
    out.extend_from_slice(&len_bytes);
    out.extend_from_slice(body);
    out
}

fn der_concat(parts: &[Vec<u8>]) -> Vec<u8> {
    let total: usize = parts.iter().map(Vec::len).sum();
    let mut out = Vec::with_capacity(total);
    for p in parts {
        out.extend_from_slice(p);
    }
    out
}

fn der_seq(parts: &[Vec<u8>]) -> Vec<u8> {
    der_tlv(0x30, &der_concat(parts))
}

fn der_set(parts: &[Vec<u8>]) -> Vec<u8> {
    der_tlv(0x31, &der_concat(parts))
}

fn der_oid(oid: &[u8]) -> Vec<u8> {
    der_tlv(0x06, oid)
}

fn der_octet_string(data: &[u8]) -> Vec<u8> {
    der_tlv(0x04, data)
}

fn der_bit_string(data: &[u8], unused_bits: u8) -> Vec<u8> {
    let mut body = Vec::with_capacity(1 + data.len());
    body.push(unused_bits);
    body.extend_from_slice(data);
    der_tlv(0x03, &body)
}

fn der_utf8_string(value: &str) -> Vec<u8> {
    der_tlv(0x0c, value.as_bytes())
}

fn der_boolean(value: bool) -> Vec<u8> {
    der_tlv(0x01, &[if value { 0xff } else { 0x00 }])
}

fn der_int_unsigned(bytes: &[u8]) -> Vec<u8> {
    let mut start = 0;
    while start + 1 < bytes.len() && bytes[start] == 0 {
        start += 1;
    }
    let slice = &bytes[start..];
    if slice.is_empty() {
        return der_tlv(0x02, &[0]);
    }
    if (slice[0] & 0x80) != 0 {
        let mut padded = Vec::with_capacity(slice.len() + 1);
        padded.push(0);
        padded.extend_from_slice(slice);
        der_tlv(0x02, &padded)
    } else {
        der_tlv(0x02, slice)
    }
}

fn der_context_explicit(tag_num: u8, inner: &[u8]) -> Vec<u8> {
    der_tlv(0xa0 | tag_num, inner)
}

fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = if m <= 2 { y + 1 } else { y };
    (year, m, d)
}

fn der_x509_time(unix_secs: i64) -> Vec<u8> {
    let clamped = unix_secs.max(0);
    let days = clamped.div_euclid(86_400);
    let sod = clamped.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = sod / 3600;
    let minute = (sod % 3600) / 60;
    let second = sod % 60;
    if (1950..=2049).contains(&year) {
        let s = format!("{:02}{month:02}{day:02}{hour:02}{minute:02}{second:02}Z", year % 100);
        der_tlv(0x17, s.as_bytes())
    } else {
        let s = format!("{year:04}{month:02}{day:02}{hour:02}{minute:02}{second:02}Z");
        der_tlv(0x18, s.as_bytes())
    }
}

fn der_extension(oid: &[u8], critical: bool, value_der: &[u8]) -> Vec<u8> {
    if critical {
        der_seq(&[der_oid(oid), der_boolean(true), der_octet_string(value_der)])
    } else {
        der_seq(&[der_oid(oid), der_octet_string(value_der)])
    }
}

fn build_san_extension(san_ips: &[IpAddr]) -> Vec<u8> {
    let mut names = vec![
        der_tlv(0x82, b"vega-sync.local"),
        der_tlv(0x82, b"localhost"),
    ];
    let mut seen: Vec<IpAddr> = Vec::new();
    for ip in [
        IpAddr::from([127, 0, 0, 1]),
        IpAddr::from([0, 0, 0, 0, 0, 0, 0, 1]),
    ]
    .into_iter()
    .chain(san_ips.iter().copied())
    {
        if seen.contains(&ip) {
            continue;
        }
        seen.push(ip);
        match ip {
            IpAddr::V4(v4) => names.push(der_tlv(0x87, &v4.octets())),
            IpAddr::V6(v6) => names.push(der_tlv(0x87, &v6.octets())),
        }
    }
    let general_names = der_seq(&names);
    der_extension(OID_SUBJECT_ALT_NAME, false, &general_names)
}

fn encode_self_signed_p256_cert(
    pkcs8_der: &[u8],
    san_ips: &[IpAddr],
    now_ms: i64,
) -> Result<(Vec<u8>, i64), String> {
    let rng = SystemRandom::new();
    let key_pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, pkcs8_der, &rng)
        .map_err(|_| "Invalid P-256 TLS private key".to_string())?;
    let pub_bytes = key_pair.public_key().as_ref();
    if pub_bytes.len() != 65 || pub_bytes[0] != 0x04 {
        return Err("Unexpected P-256 public key encoding".to_string());
    }

    let now_secs = (now_ms.max(0)) / 1000;
    let not_before = now_secs.saturating_sub(CERT_BACKDATE_SECS);
    let not_after = now_secs.saturating_add(CERT_VALIDITY_SECS);

    let mut serial = random_bytes(16)?;
    serial[0] &= 0x7f;
    if serial.iter().all(|&b| b == 0) {
        serial[15] = 1;
    }

    let sig_alg = der_seq(&[der_oid(OID_ECDSA_SHA256)]);
    let cn_attr = der_seq(&[der_oid(OID_CN), der_utf8_string("Vega Sync V2")]);
    let name = der_seq(&[der_set(&[cn_attr])]);
    let validity = der_seq(&[der_x509_time(not_before), der_x509_time(not_after)]);
    let spki_alg = der_seq(&[der_oid(OID_EC_PUBLIC_KEY), der_oid(OID_PRIME256V1)]);
    let spki = der_seq(&[spki_alg, der_bit_string(pub_bytes, 0)]);

    let basic_constraints = der_extension(OID_BASIC_CONSTRAINTS, true, &der_seq(&[]));
    let key_usage = der_extension(OID_KEY_USAGE, true, &der_bit_string(&[0x80], 7));
    let ext_key_usage = der_extension(OID_EXT_KEY_USAGE, false, &der_seq(&[der_oid(OID_SERVER_AUTH)]));
    let san = build_san_extension(san_ips);
    let extensions = der_context_explicit(
        3,
        &der_seq(&[basic_constraints, key_usage, ext_key_usage, san]),
    );

    let tbs = der_seq(&[
        der_context_explicit(0, &der_int_unsigned(&[2])),
        der_int_unsigned(&serial),
        sig_alg.clone(),
        name.clone(),
        validity,
        name,
        spki,
        extensions,
    ]);

    let signature = key_pair
        .sign(&rng, &tbs)
        .map_err(|_| "Failed to sign TLS certificate".to_string())?;
    let cert_der = der_seq(&[tbs, sig_alg, der_bit_string(signature.as_ref(), 0)]);
    Ok((cert_der, not_after))
}

fn read_der_tlv(data: &[u8], offset: usize) -> Option<(u8, &[u8], usize)> {
    let tag = *data.get(offset)?;
    let first_len = *data.get(offset + 1)?;
    let (len, hdr_end) = if (first_len & 0x80) == 0 {
        (first_len as usize, offset + 2)
    } else {
        let count = (first_len & 0x7f) as usize;
        if count == 0 || count > std::mem::size_of::<usize>() {
            return None;
        }
        let mut len = 0usize;
        for i in 0..count {
            len = (len << 8) | (*data.get(offset + 2 + i)? as usize);
        }
        (len, offset + 2 + count)
    };
    let end = hdr_end.checked_add(len)?;
    let body = data.get(hdr_end..end)?;
    Some((tag, body, end))
}

fn parse_days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = month;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn parse_x509_time_unix(tag: u8, bytes: &[u8]) -> Option<i64> {
    let s = std::str::from_utf8(bytes).ok()?;
    let (year, rest) = if tag == 0x17 && s.len() == 13 && s.ends_with('Z') {
        let yy: i64 = s[0..2].parse().ok()?;
        let y = if yy >= 50 { 1900 + yy } else { 2000 + yy };
        (y, &s[2..12])
    } else if tag == 0x18 && s.len() == 15 && s.ends_with('Z') {
        let y: i64 = s[0..4].parse().ok()?;
        (y, &s[4..14])
    } else {
        return None;
    };
    let month: i64 = rest[0..2].parse().ok()?;
    let day: i64 = rest[2..4].parse().ok()?;
    let hour: i64 = rest[4..6].parse().ok()?;
    let minute: i64 = rest[6..8].parse().ok()?;
    let second: i64 = rest[8..10].parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    Some(parse_days_from_civil(year, month, day) * 86_400 + hour * 3600 + minute * 60 + second)
}

fn cert_matches_key_and_valid(cert_der: &[u8], pkcs8_der: &[u8], now_secs: i64) -> Option<i64> {
    let rng = SystemRandom::new();
    let key_pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, pkcs8_der, &rng).ok()?;
    let expected_pub = key_pair.public_key().as_ref();

    let (top_tag, cert_body, top_end) = read_der_tlv(cert_der, 0)?;
    if top_tag != 0x30 || top_end != cert_der.len() {
        return None;
    }
    let (tbs_tag, tbs_body, pos) = read_der_tlv(cert_body, 0)?;
    if tbs_tag != 0x30 {
        return None;
    }
    let tbs_full = &cert_body[..pos];
    let (_, _, pos) = read_der_tlv(cert_body, pos)?;
    let (sig_tag, sig_bits, end) = read_der_tlv(cert_body, pos)?;
    if sig_tag != 0x03 || end != cert_body.len() || sig_bits.len() < 2 || sig_bits[0] != 0 {
        return None;
    }
    UnparsedPublicKey::new(&ECDSA_P256_SHA256_ASN1, expected_pub)
        .verify(tbs_full, &sig_bits[1..])
        .ok()?;

    let mut cur = 0;
    let (first_tag, _, next) = read_der_tlv(tbs_body, cur)?;
    if first_tag == 0xa0 {
        cur = next;
    }
    // serial, signatureAlg, issuer, validity, subject, spki
    let (_, _, next) = read_der_tlv(tbs_body, cur)?;
    cur = next;
    let (_, _, next) = read_der_tlv(tbs_body, cur)?;
    cur = next;
    let (_, _, next) = read_der_tlv(tbs_body, cur)?;
    cur = next;
    let (val_tag, val_body, next) = read_der_tlv(tbs_body, cur)?;
    if val_tag != 0x30 {
        return None;
    }
    let (nb_tag, nb_bytes, vp) = read_der_tlv(val_body, 0)?;
    let (na_tag, na_bytes, _) = read_der_tlv(val_body, vp)?;
    let not_before = parse_x509_time_unix(nb_tag, nb_bytes)?;
    let not_after = parse_x509_time_unix(na_tag, na_bytes)?;
    if now_secs < not_before || now_secs.saturating_add(CERT_RENEW_MARGIN_SECS) >= not_after {
        return None;
    }
    cur = next;
    let (_, _, next) = read_der_tlv(tbs_body, cur)?;
    cur = next;
    let (spki_tag, spki_body, _) = read_der_tlv(tbs_body, cur)?;
    if spki_tag != 0x30 {
        return None;
    }
    let (_, _, sp) = read_der_tlv(spki_body, 0)?;
    let (pk_tag, pk_bits, _) = read_der_tlv(spki_body, sp)?;
    if pk_tag != 0x03 || pk_bits.len() != 66 || pk_bits[0] != 0 || &pk_bits[1..] != expected_pub {
        return None;
    }
    Some(not_after)
}

pub fn load_or_create_tls_identity(
    vault: &dyn CredentialVault,
    cert_path: Option<&Path>,
    san_ips: &[IpAddr],
    now_ms: i64,
) -> Result<TlsIdentity, String> {
    let now_secs = (now_ms.max(0)) / 1000;
    let existing_key = vault.get_tls_key()?;
    let existing_cert = cert_path.and_then(|p| std::fs::read(p).ok());

    if let (Some(pkcs8_der), Some(cert_der)) = (existing_key.as_ref(), existing_cert.as_ref()) {
        if let Some(not_after_unix) = cert_matches_key_and_valid(cert_der, pkcs8_der, now_secs) {
            return Ok(TlsIdentity {
                pkcs8_der: pkcs8_der.clone(),
                cert_der: cert_der.clone(),
                cert_sha256: hex::encode(sha256_bytes(cert_der)),
                not_after_unix,
            });
        }
    }

    let pkcs8_der = match existing_key {
        Some(k) => {
            let rng = SystemRandom::new();
            if EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &k, &rng).is_ok() {
                k
            } else {
                let fresh = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng)
                    .map_err(|_| "Failed generating TLS keypair".to_string())?;
                let bytes = fresh.as_ref().to_vec();
                vault.set_tls_key(&bytes)?;
                bytes
            }
        }
        None => {
            let rng = SystemRandom::new();
            let fresh = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng)
                .map_err(|_| "Failed generating TLS keypair".to_string())?;
            let bytes = fresh.as_ref().to_vec();
            vault.set_tls_key(&bytes)?;
            bytes
        }
    };

    let (cert_der, not_after_unix) = encode_self_signed_p256_cert(&pkcs8_der, san_ips, now_ms)?;
    if let Some(path) = cert_path {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let tmp = path.with_extension("der.tmp");
        if std::fs::write(&tmp, &cert_der).is_ok() {
            let _ = std::fs::rename(&tmp, path);
        }
    }
    let cert_sha256 = hex::encode(sha256_bytes(&cert_der));
    Ok(TlsIdentity {
        pkcs8_der,
        cert_der,
        cert_sha256,
        not_after_unix,
    })
}

pub fn build_rustls_server_config(identity: &TlsIdentity) -> Result<Arc<ServerConfig>, String> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let certs = vec![CertificateDer::from(identity.cert_der.clone())];
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(identity.pkcs8_der.clone()));
    let mut cfg = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("Invalid TLS protocol configuration: {e}"))?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .map_err(|e| format!("Invalid TLS certificate/key: {e}"))?;
    cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(cfg))
}

#[derive(Debug)]
struct PinnedCertVerifier {
    expected_cert_sha256: String,
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for PinnedCertVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, TlsError> {
        let actual = hex::encode(sha256_bytes(end_entity.as_ref()));
        if !constant_time_hex_eq(&actual, &self.expected_cert_sha256) {
            return Err(TlsError::General("TLS certificate pin mismatch".to_string()));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        verify_tls12_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        verify_tls13_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

pub fn build_pinned_rustls_client_config(expected_cert_sha256: &str) -> Result<ClientConfig, String> {
    let normalized = expected_cert_sha256.trim().to_ascii_lowercase();
    if !is_valid_sha256_hex(&normalized) {
        return Err("Expected TLS certificate SHA-256 must be 64 hex characters".to_string());
    }
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let verifier = Arc::new(PinnedCertVerifier {
        expected_cert_sha256: normalized,
        provider: provider.clone(),
    });
    let mut cfg = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("Invalid TLS client configuration: {e}"))?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(cfg)
}
