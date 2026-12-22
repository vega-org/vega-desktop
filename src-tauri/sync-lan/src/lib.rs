pub mod crypto;
pub mod discovery;
pub mod pairing;
pub mod protocol;
pub mod server;
pub mod tls;
pub mod transfer;

pub use crypto::{
    build_pairing_uri, build_pairing_uri_with_tls, compute_confirmation_code, compute_pair_proof,
    constant_time_hex_eq, derive_hello_key, derive_pair_key, derive_room_id, derive_session_key,
    derive_signal_key, derive_signal_token, desktop_fingerprint, file_c2s_aad, file_s2c_aad,
    hello_c2s_aad, hello_s2c_aad, is_valid_sha256_hex, key_fingerprint, open_binary_frame,
    open_json, parse_pairing_uri, random_hex, random_invite_secret, rpc_c2s_aad, rpc_s2c_aad,
    seal_binary_frame, seal_binary_frame_with_iv, seal_json, sha256_bytes, verify_pair_proof,
    ParsedPairingUri,
};
pub use discovery::{is_private_lan_ip, DISCOVERY_DEFAULT_PORT, DISCOVERY_PROBE_MAGIC};
pub use pairing::{ApprovedPairing, PairingError, PairingManager};
pub use protocol::*;
pub use server::{
    detect_lan_addresses, detect_lan_ipv4_addresses, start_lan_sync_server, CredentialVault,
    LanSyncServerConfig, MemoryCredentialVault, RunningLanSyncServer,
};
pub use tls::{
    build_pinned_rustls_client_config, build_rustls_server_config, load_or_create_tls_identity,
    TlsIdentity,
};
