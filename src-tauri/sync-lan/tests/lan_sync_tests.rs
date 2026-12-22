use reqwest::Client;
use serde_json::Value;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use vega_sync_lan::crypto::{
    build_pairing_uri, compute_confirmation_code, compute_pair_proof, derive_hello_key,
    derive_pair_key, derive_session_key, desktop_fingerprint, file_c2s_aad, file_s2c_aad,
    hello_c2s_aad, hello_s2c_aad, key_fingerprint, open_binary_frame, open_json, parse_pairing_uri,
    rpc_c2s_aad, rpc_s2c_aad, seal_binary_frame, seal_binary_frame_with_iv, seal_json,
    seal_json_with_iv, sha256_bytes,
};
use vega_sync_lan::{
    build_pinned_rustls_client_config, start_lan_sync_server, ClientHelloPayload, CredentialVault,
    DownloadChunkRequest, EncryptedEnvelope, HealthResponse, LanSyncServerConfig,
    MemoryCredentialVault, PairRequestBody, PairRequestResponse, PairStatusRequest,
    PairStatusResponse, ReceivedFileEvent, RpcEnvelopeRequest, RpcEnvelopeResponse, RpcRequest,
    RpcResponse, ServerHelloPayload, SessionHelloRequest, SessionHelloResponse, PROTOCOL_VERSION,
};

fn pinned_client(cert_sha256: &str) -> Client {
    let tls_cfg = build_pinned_rustls_client_config(cert_sha256).unwrap();
    Client::builder()
        .use_preconfigured_tls(tls_cfg)
        .build()
        .unwrap()
}
use vega_sync_store::{
    AssetInput, FeedCatalogInput, HistoryInput, LocalFileInput, ProgressInput, ProviderSourceInput,
    ProviderStateInput, SyncStore, WatchlistInput, MAX_CLOCK_DRIFT_MS,
};

const LAN_FIXTURE_JSON: &str = include_str!("../../../tests/fixtures/sync-v2-lan-fixtures.json");

fn fixture() -> Value {
    serde_json::from_str(LAN_FIXTURE_JSON).expect("valid LAN fixture JSON")
}

fn hex12(s: &str) -> [u8; 12] {
    let bytes = hex::decode(s).unwrap();
    bytes.try_into().unwrap()
}

fn hex32(s: &str) -> [u8; 32] {
    let bytes = hex::decode(s).unwrap();
    bytes.try_into().unwrap()
}

#[test]
fn crypto_matches_shared_golden_vectors_byte_for_byte() {
    let fx = fixture();
    let inv = &fx["invite"];
    let pair = &fx["pairing"];
    let sess = &fx["session"];
    let envs = &fx["envelopes"];

    let invite_id = inv["inviteId"].as_str().unwrap();
    let invite_secret = inv["inviteSecret"].as_str().unwrap();
    let desktop_id = inv["desktopDeviceId"].as_str().unwrap();
    let desktop_name = inv["desktopName"].as_str().unwrap();
    let endpoints: Vec<String> = inv["endpoints"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().into())
        .collect();
    let expires_at_ms = inv["expiresAtMs"].as_i64().unwrap();

    let fp = desktop_fingerprint(desktop_id, invite_secret);
    assert_eq!(fp, inv["desktopFingerprint"].as_str().unwrap());

    let uri = build_pairing_uri(
        invite_id,
        invite_secret,
        desktop_id,
        &fp,
        desktop_name,
        &endpoints,
        expires_at_ms,
    );
    assert_eq!(uri, inv["qrUri"].as_str().unwrap());
    let parsed = parse_pairing_uri(&uri).unwrap();
    assert_eq!(parsed.invite_id, invite_id);
    assert_eq!(parsed.desktop_name, desktop_name);
    assert_eq!(parsed.endpoints, endpoints);

    let phone_id = pair["phoneDeviceId"].as_str().unwrap();
    let phone_nonce = pair["phoneNonce"].as_str().unwrap();
    let proof = compute_pair_proof(invite_secret, invite_id, phone_id, phone_nonce).unwrap();
    assert_eq!(proof, pair["pairProof"].as_str().unwrap());

    let pair_key = derive_pair_key(invite_secret, desktop_id, phone_id, invite_id, phone_nonce).unwrap();
    assert_eq!(hex::encode(pair_key), pair["pairKeyHex"].as_str().unwrap());

    let sas = compute_confirmation_code(&pair_key, desktop_id, phone_id, invite_id);
    assert_eq!(sas, pair["confirmationCode"].as_str().unwrap());

    let kfp = key_fingerprint(&pair_key);
    assert_eq!(kfp, pair["keyFingerprint"].as_str().unwrap());

    let client_nonce = sess["clientNonce"].as_str().unwrap();
    let server_nonce = sess["serverNonce"].as_str().unwrap();
    let session_id = sess["sessionId"].as_str().unwrap();
    let seq = sess["seq"].as_u64().unwrap();

    let hello_key = derive_hello_key(&pair_key, phone_id, desktop_id, client_nonce).unwrap();
    assert_eq!(hex::encode(hello_key), sess["helloKeyHex"].as_str().unwrap());

    let session_key = derive_session_key(&pair_key, session_id, phone_id, desktop_id, client_nonce, server_nonce).unwrap();
    assert_eq!(hex::encode(session_key), sess["sessionKeyHex"].as_str().unwrap());

    let check_env = |key: &[u8; 32], node: &Value, expected_aad: Vec<u8>, seal_value: &dyn Fn() -> EncryptedEnvelope| {
        assert_eq!(std::str::from_utf8(&expected_aad).unwrap(), node["aad"].as_str().unwrap());
        let expected_env = EncryptedEnvelope {
            iv: node["envelope"]["iv"].as_str().unwrap().into(),
            ciphertext: node["envelope"]["ciphertext"].as_str().unwrap().into(),
        };
        assert_eq!(seal_value(), expected_env);
        let opened: Value = open_json(key, &expected_aad, &expected_env).unwrap();
        assert_eq!(opened, node["payload"]);
    };

    check_env(&hello_key, &envs["clientHello"], hello_c2s_aad(phone_id, client_nonce), &|| {
        let typed: ClientHelloPayload = serde_json::from_value(envs["clientHello"]["payload"].clone()).unwrap();
        seal_json_with_iv(&hello_key, &hex12(envs["clientHello"]["ivHex"].as_str().unwrap()), &hello_c2s_aad(phone_id, client_nonce), &typed).unwrap()
    });
    check_env(&hello_key, &envs["serverHello"], hello_s2c_aad(phone_id, client_nonce, server_nonce), &|| {
        let typed: ServerHelloPayload = serde_json::from_value(envs["serverHello"]["payload"].clone()).unwrap();
        seal_json_with_iv(&hello_key, &hex12(envs["serverHello"]["ivHex"].as_str().unwrap()), &hello_s2c_aad(phone_id, client_nonce, server_nonce), &typed).unwrap()
    });
    check_env(&session_key, &envs["rpcRequest"], rpc_c2s_aad(session_id, seq), &|| {
        let typed: RpcRequest = serde_json::from_value(envs["rpcRequest"]["payload"].clone()).unwrap();
        seal_json_with_iv(&session_key, &hex12(envs["rpcRequest"]["ivHex"].as_str().unwrap()), &rpc_c2s_aad(session_id, seq), &typed).unwrap()
    });
    check_env(&session_key, &envs["rpcResponse"], rpc_s2c_aad(session_id, seq), &|| {
        let typed: RpcResponse = serde_json::from_value(envs["rpcResponse"]["payload"].clone()).unwrap();
        seal_json_with_iv(&session_key, &hex12(envs["rpcResponse"]["ivHex"].as_str().unwrap()), &rpc_s2c_aad(session_id, seq), &typed).unwrap()
    });

    // Tampered AAD must fail authentication.
    let bad_env = EncryptedEnvelope {
        iv: envs["rpcRequest"]["envelope"]["iv"].as_str().unwrap().into(),
        ciphertext: envs["rpcRequest"]["envelope"]["ciphertext"].as_str().unwrap().into(),
    };
    let wrong_key = hex32("ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff");
    assert!(open_json::<Value>(&hello_key, &rpc_c2s_aad(session_id, seq + 1), &bad_env).is_err());
    assert!(open_json::<Value>(&wrong_key, &rpc_c2s_aad(session_id, seq), &bad_env).is_err());
}

async fn establish_session(
    client: &Client,
    base_url: &str,
    phone_id: &str,
    desktop_id: &str,
    pair_key: &[u8; 32],
    categories: Vec<String>,
) -> (String, [u8; 32], ServerHelloPayload) {
    let client_nonce = "c-nonce-".to_string() + &vega_sync_lan::random_hex(8).unwrap();
    let hello_key = derive_hello_key(pair_key, phone_id, desktop_id, &client_nonce).unwrap();
    let hello_payload = ClientHelloPayload {
        protocol_version: PROTOCOL_VERSION,
        peer_device_id: phone_id.to_string(),
        categories,
    };
    let envelope = seal_json(&hello_key, &hello_c2s_aad(phone_id, &client_nonce), &hello_payload).unwrap();
    let res = client
        .post(format!("{base_url}/vega-sync/v2/session/hello"))
        .json(&SessionHelloRequest {
            protocol_version: PROTOCOL_VERSION,
            peer_device_id: phone_id.to_string(),
            client_nonce: client_nonce.clone(),
            envelope,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(res.status().as_u16(), 200);
    let body: SessionHelloResponse = res.json().await.unwrap();
    let server_payload: ServerHelloPayload = open_json(
        &hello_key,
        &hello_s2c_aad(phone_id, &client_nonce, &body.server_nonce),
        &body.envelope,
    )
    .unwrap();
    let session_key = derive_session_key(
        pair_key,
        &server_payload.session_id,
        phone_id,
        desktop_id,
        &client_nonce,
        &body.server_nonce,
    )
    .unwrap();
    (server_payload.session_id.clone(), session_key, server_payload)
}

async fn send_rpc(
    client: &Client,
    base_url: &str,
    session_id: &str,
    session_key: &[u8; 32],
    seq: u64,
    rpc: RpcRequest,
) -> reqwest::Response {
    let envelope = seal_json(session_key, &rpc_c2s_aad(session_id, seq), &rpc).unwrap();
    client
        .post(format!("{base_url}/vega-sync/v2/rpc"))
        .json(&RpcEnvelopeRequest {
            session_id: session_id.to_string(),
            seq,
            envelope,
        })
        .send()
        .await
        .unwrap()
}

#[tokio::test]
async fn pairing_security_controls_rate_limit_expiry_and_single_use() {
    let now = Arc::new(AtomicI64::new(1_700_000_000_000));
    let clock = now.clone();
    let store = Arc::new(Mutex::new(SyncStore::open_in_memory().unwrap()));
    let vault = Arc::new(MemoryCredentialVault::new());
    let server = start_lan_sync_server(
        store,
        vault,
        LanSyncServerConfig {
            bind_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
            desktop_device_id: "desk-1".into(),
            desktop_name: "Desk".into(),
            endpoints_override: None,
            enabled_categories: None,
            discovery_port: None,
            clock_ms: Some(Arc::new(move || clock.load(Ordering::SeqCst))),
            on_remote_push: None,
            download_root: None,
            min_free_space_bytes: 0,
            available_space_fn: None,
            on_file_received: None,
            tls_cert_path: None,
        },
    )
    .await
    .unwrap();
    let base = format!("https://{}", server.local_addr());
    let client = pinned_client(server.tls_fingerprint());

    let health: HealthResponse = client
        .get(format!("{base}/vega-sync/v2/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health.protocol_version, PROTOCOL_VERSION);

    let invite = server.create_pairing_invite(None).unwrap();
    let parsed = parse_pairing_uri(&invite.qr_uri).unwrap();
    assert_eq!(parsed.tls_fingerprint.as_deref(), Some(server.tls_fingerprint()));
    let proof = compute_pair_proof(&parsed.invite_secret, &parsed.invite_id, "phone-1", "n1").unwrap();

    // Wrong proof fails with 401.
    let bad = client
        .post(format!("{base}/vega-sync/v2/pair/request"))
        .json(&PairRequestBody {
            invite_id: parsed.invite_id.clone(),
            phone_device_id: "phone-1".into(),
            phone_name: "Pixel".into(),
            phone_nonce: "n1".into(),
            pair_proof: "00".repeat(32),
            requested_categories: vec!["history".into()],
        })
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status().as_u16(), 401);

    // Valid request consumes invite; second attempt returns 409.
    let ok = client
        .post(format!("{base}/vega-sync/v2/pair/request"))
        .json(&PairRequestBody {
            invite_id: parsed.invite_id.clone(),
            phone_device_id: "phone-1".into(),
            phone_name: "Pixel".into(),
            phone_nonce: "n1".into(),
            pair_proof: proof.clone(),
            requested_categories: vec!["history".into()],
        })
        .send()
        .await
        .unwrap();
    assert_eq!(ok.status().as_u16(), 200);
    let reuse = client
        .post(format!("{base}/vega-sync/v2/pair/request"))
        .json(&PairRequestBody {
            invite_id: parsed.invite_id.clone(),
            phone_device_id: "phone-2".into(),
            phone_name: "Other".into(),
            phone_nonce: "n2".into(),
            pair_proof: compute_pair_proof(&parsed.invite_secret, &parsed.invite_id, "phone-2", "n2").unwrap(),
            requested_categories: vec!["history".into()],
        })
        .send()
        .await
        .unwrap();
    assert_eq!(reuse.status().as_u16(), 409);

    // Rejecting clears pending key and reports rejected.
    let pair_resp: PairRequestResponse = ok.json().await.unwrap();
    server.reject_pairing(&pair_resp.request_id).unwrap();
    let status: PairStatusResponse = client
        .post(format!("{base}/vega-sync/v2/pair/status"))
        .json(&PairStatusRequest {
            invite_id: parsed.invite_id.clone(),
            request_id: pair_resp.request_id,
            phone_device_id: "phone-1".into(),
            phone_nonce: "n1".into(),
            pair_proof: proof,
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(status.status, "rejected");

    // Exhaust remaining failure budget (2 failures already recorded -> 3 more -> 429).
    for _ in 0..3 {
        let r = client
            .post(format!("{base}/vega-sync/v2/pair/request"))
            .json(&PairRequestBody {
                invite_id: "unknown".into(),
                phone_device_id: "p".into(),
                phone_name: "p".into(),
                phone_nonce: "n".into(),
                pair_proof: "aa".repeat(32),
                requested_categories: vec!["history".into()],
            })
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 401);
    }
    let throttled = client
        .post(format!("{base}/vega-sync/v2/pair/request"))
        .json(&PairRequestBody {
            invite_id: "unknown".into(),
            phone_device_id: "p".into(),
            phone_name: "p".into(),
            phone_nonce: "n".into(),
            pair_proof: "aa".repeat(32),
            requested_categories: vec!["history".into()],
        })
        .send()
        .await
        .unwrap();
    assert_eq!(throttled.status().as_u16(), 429);

    // Advance clock past 60s and invite TTL to verify expiry (410).
    now.fetch_add(61_000, Ordering::SeqCst);
    let exp_invite = server.create_pairing_invite(None).unwrap();
    let exp_parsed = parse_pairing_uri(&exp_invite.qr_uri).unwrap();
    now.fetch_add(121_000, Ordering::SeqCst);
    let expired = client
        .post(format!("{base}/vega-sync/v2/pair/request"))
        .json(&PairRequestBody {
            invite_id: exp_parsed.invite_id.clone(),
            phone_device_id: "phone-1".into(),
            phone_name: "Pixel".into(),
            phone_nonce: "n9".into(),
            pair_proof: compute_pair_proof(&exp_parsed.invite_secret, &exp_parsed.invite_id, "phone-1", "n9").unwrap(),
            requested_categories: vec!["history".into()],
        })
        .send()
        .await
        .unwrap();
    assert_eq!(expired.status().as_u16(), 410);

    server.shutdown().await;
}

#[tokio::test]
async fn full_encrypted_pairing_rpc_guards_bidirectional_sync_and_revocation() {
    let base_ts = 1_700_000_000_000i64;
    let desktop_store = Arc::new(Mutex::new(SyncStore::open_in_memory().unwrap()));
    let mut mobile_store = SyncStore::open_in_memory().unwrap();
    let vault = Arc::new(MemoryCredentialVault::new());

    // Seed desktop and mobile with concurrent edits.
    {
        let mut ds = desktop_store.lock().unwrap();
        ds.upsert_history(
            HistoryInput {
                entry_key: "prov-a:desk-ep".into(),
                title_key: "prov-a:/show/d".into(),
                playable_key: "prov-a:desk-ep".into(),
                provider: "prov-a".into(),
                link: "/show/d".into(),
                title: "Desktop Show".into(),
                poster: None,
                background: None,
                episode_title: None,
                season_title: None,
                episode_json: None,
                media_type: Some("series".into()),
                is_series: true,
                playback_rate: None,
                last_played_ms: base_ts + 1000,
                visible: true,
                progress_only: false,
                version_hlc: None,
            },
            base_ts + 1000,
        )
        .unwrap();
    }
    mobile_store
        .upsert_progress(
            ProgressInput {
                playable_key: "prov-a:mob-ep".into(),
                title_key: "prov-a:/show/m".into(),
                provider: Some("prov-a".into()),
                position_ms: 55_000,
                duration_ms: Some(120_000),
                completed: false,
                session_id: Some("ms1".into()),
                session_started_hlc: None,
                last_played_ms: base_ts + 2000,
                version_hlc: None,
            },
            base_ts + 2000,
        )
        .unwrap();
    mobile_store
        .upsert_watchlist(
            WatchlistInput {
                link: "/movie/mob".into(),
                title: "Mobile Movie".into(),
                poster: "".into(),
                provider: "prov-a".into(),
                external_item_json: None,
                updated_at_ms: base_ts + 2100,
                version_hlc: None,
            },
            base_ts + 2100,
        )
        .unwrap();

    let server = start_lan_sync_server(
        desktop_store.clone(),
        vault.clone(),
        LanSyncServerConfig {
            bind_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
            desktop_device_id: "desk-live".into(),
            desktop_name: "Living Room".into(),
            endpoints_override: None,
            enabled_categories: None,
            discovery_port: None,
            clock_ms: Some(Arc::new(move || base_ts + 10_000)),
            on_remote_push: None,
            download_root: None,
            min_free_space_bytes: 0,
            available_space_fn: None,
            on_file_received: None,
            tls_cert_path: None,
        },
    )
    .await
    .unwrap();
    let base = format!("https://{}", server.local_addr());
    let client = pinned_client(server.tls_fingerprint());

    // Pair with only "history" allowed (watchlist omitted to test 403).
    let invite = server.create_pairing_invite(None).unwrap();
    let parsed = parse_pairing_uri(&invite.qr_uri).unwrap();
    let phone_id = "phone-live";
    let phone_nonce = "pn-live";
    let proof = compute_pair_proof(&parsed.invite_secret, &parsed.invite_id, phone_id, phone_nonce).unwrap();
    let req_resp: PairRequestResponse = client
        .post(format!("{base}/vega-sync/v2/pair/request"))
        .json(&PairRequestBody {
            invite_id: parsed.invite_id.clone(),
            phone_device_id: phone_id.into(),
            phone_name: "Phone".into(),
            phone_nonce: phone_nonce.into(),
            pair_proof: proof.clone(),
            requested_categories: vec!["history".into()],
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let pair_key = derive_pair_key(
        &parsed.invite_secret,
        &parsed.desktop_device_id,
        phone_id,
        &parsed.invite_id,
        phone_nonce,
    )
    .unwrap();
    assert_eq!(
        req_resp.confirmation_code,
        compute_confirmation_code(&pair_key, &parsed.desktop_device_id, phone_id, &parsed.invite_id)
    );
    server.set_enabled_categories(&["watchlist".into()]).unwrap();
    assert!(server.approve_pairing(&req_resp.request_id, Some(vec!["history".into()])).is_err());
    server.set_enabled_categories(&["history".into(), "watchlist".into()]).unwrap();
    let mut device = server.approve_pairing(&req_resp.request_id, Some(vec!["history".into()])).unwrap();
    assert_eq!(device.device_id, phone_id);
    assert_eq!(device.pairing_state, "pending_phone_confirm");
    assert!(vault.get_pair_key(phone_id).unwrap().is_none());

    let status: PairStatusResponse = client
        .post(format!("{base}/vega-sync/v2/pair/status"))
        .json(&PairStatusRequest {
            invite_id: parsed.invite_id.clone(),
            request_id: req_resp.request_id.clone(),
            phone_device_id: phone_id.into(),
            phone_nonce: phone_nonce.into(),
            pair_proof: proof.clone(),
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(status.status, "approved");
    assert_eq!(status.key_fingerprint.as_deref(), Some(key_fingerprint(&pair_key).as_str()));

    let confirm_res: PairStatusResponse = client
        .post(format!("{base}/vega-sync/v2/pair/confirm"))
        .json(&PairStatusRequest {
            invite_id: parsed.invite_id,
            request_id: req_resp.request_id,
            phone_device_id: phone_id.into(),
            phone_nonce: phone_nonce.into(),
            pair_proof: proof,
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(confirm_res.status, "confirmed");
    device = desktop_store.lock().unwrap().get_device(phone_id).unwrap().unwrap();
    assert_eq!(device.pairing_state, "trusted");
    assert_eq!(vault.get_pair_key(phone_id).unwrap(), Some(pair_key));

    // Version mismatch returns 426.
    let mismatch = client
        .post(format!("{base}/vega-sync/v2/session/hello"))
        .json(&serde_json::json!({
            "protocolVersion": 1,
            "peerDeviceId": phone_id,
            "clientNonce": "x",
            "envelope": { "iv": "AAAAAAAAAAAAAAAA", "ciphertext": "AAAAAAAAAAAAAAAAAAAAAAAA" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(mismatch.status().as_u16(), 426);

    let (session_id, session_key, hello) =
        establish_session(&client, &base, phone_id, "desk-live", &pair_key, vec!["history".into(), "watchlist".into()]).await;
    assert_eq!(hello.categories, vec!["history"]);
    let initial_gen = hello.db_generation;

    // 1. Pull snapshot for history.
    let r1 = send_rpc(
        &client,
        &base,
        &session_id,
        &session_key,
        1,
        RpcRequest::SnapshotPage {
            category: "history".into(),
            after_key: None,
            limit: Some(50),
            max_bytes: None,
        },
    )
    .await;
    assert_eq!(r1.status().as_u16(), 200);
    let e1: RpcEnvelopeResponse = r1.json().await.unwrap();
    let RpcResponse::SnapshotPage { page } = open_json(&session_key, &rpc_s2c_aad(&session_id, 1), &e1.envelope).unwrap() else {
        panic!("expected snapshot page");
    };
    mobile_store
        .apply_remote_changes("desk-live", "history", &page.items, Some(page.watermark_seq), base_ts + 10_000, MAX_CLOCK_DRIFT_MS)
        .unwrap();
    assert_eq!(mobile_store.get_library_counts().unwrap().history_total, 1);

    // 2. Push mobile change to desktop.
    let mob_changes = mobile_store.read_changes_since("history", 0, None, None).unwrap();
    let r2 = send_rpc(
        &client,
        &base,
        &session_id,
        &session_key,
        2,
        RpcRequest::PushChanges {
            category: "history".into(),
            changes: mob_changes.changes,
            next_cursor: Some(mob_changes.next_cursor),
            prev_cursor: None,
        },
    )
    .await;
    assert_eq!(r2.status().as_u16(), 200);
    let e2: RpcEnvelopeResponse = r2.json().await.unwrap();
    let RpcResponse::PushResult { result } = open_json(&session_key, &rpc_s2c_aad(&session_id, 2), &e2.envelope).unwrap() else {
        panic!("expected push result");
    };
    assert_eq!(result.applied, 1);
    assert_eq!(desktop_store.lock().unwrap().get_library_counts().unwrap().progress, 1);

    // 3. Replayed seq returns 401.
    let replay = send_rpc(
        &client,
        &base,
        &session_id,
        &session_key,
        2,
        RpcRequest::GetCategoryState { category: "history".into() },
    )
    .await;
    assert_eq!(replay.status().as_u16(), 401);

    // 4. Tampered ciphertext returns 401 and does not advance seq.
    let tampered = client
        .post(format!("{base}/vega-sync/v2/rpc"))
        .json(&RpcEnvelopeRequest {
            session_id: session_id.clone(),
            seq: 99,
            envelope: EncryptedEnvelope {
                iv: e2.envelope.iv.clone(),
                ciphertext: e2.envelope.ciphertext.clone(),
            },
        })
        .send()
        .await
        .unwrap();
    assert_eq!(tampered.status().as_u16(), 401);

    // 5. Disallowed category returns 403.
    let forbidden = send_rpc(
        &client,
        &base,
        &session_id,
        &session_key,
        3,
        RpcRequest::GetCategoryState { category: "watchlist".into() },
    )
    .await;
    assert_eq!(forbidden.status().as_u16(), 403);

    // 6. Backup restore rotates db_generation and is visible in GetCategoryState.
    let new_meta = desktop_store.lock().unwrap().reset_for_backup_restore().unwrap();
    assert_ne!(new_meta.db_generation, initial_gen);
    // Re-trust phone so we can verify generation rotation response.
    desktop_store
        .lock()
        .unwrap()
        .upsert_device(vega_sync_store::DeviceInput {
            device_id: device.device_id.clone(),
            display_name: device.display_name.clone(),
            public_identity: device.public_identity.clone(),
            pairing_state: device.pairing_state.clone(),
            allowed_categories: device.allowed_categories.clone(),
            last_contact_ms: device.last_contact_ms,
            last_sync_ms: device.last_sync_ms,
            asset_share_mode: device.asset_share_mode.clone(),
            created_at_ms: device.created_at_ms,
        })
        .unwrap();
    let r4 = send_rpc(
        &client,
        &base,
        &session_id,
        &session_key,
        4,
        RpcRequest::GetCategoryState { category: "history".into() },
    )
    .await;
    assert_eq!(r4.status().as_u16(), 200);
    let e4: RpcEnvelopeResponse = r4.json().await.unwrap();
    let RpcResponse::CategoryState { db_generation, .. } =
        open_json(&session_key, &rpc_s2c_aad(&session_id, 4), &e4.envelope).unwrap()
    else {
        panic!("expected category state");
    };
    assert_eq!(db_generation, new_meta.db_generation);

    // 7. Revocation immediately kills active session while preserving local data.
    desktop_store
        .lock()
        .unwrap()
        .upsert_watchlist(
            WatchlistInput {
                link: "/movie/keep".into(),
                title: "Keep".into(),
                poster: "".into(),
                provider: "prov-a".into(),
                external_item_json: None,
                updated_at_ms: base_ts + 3000,
                version_hlc: None,
            },
            base_ts + 3000,
        )
        .unwrap();
    server.revoke_device(phone_id).unwrap();
    let after_revoke = send_rpc(
        &client,
        &base,
        &session_id,
        &session_key,
        5,
        RpcRequest::GetCategoryState { category: "history".into() },
    )
    .await;
    assert_eq!(after_revoke.status().as_u16(), 401);
    assert!(vault.get_pair_key(phone_id).unwrap().is_none());
    assert_eq!(desktop_store.lock().unwrap().get_library_counts().unwrap().watchlist, 1);

    server.shutdown().await;
}

#[tokio::test]
async fn feed_and_providers_sync_over_encrypted_rpc_with_push_callback() {
    let base_ts = 1_700_000_000_000i64;
    let desktop_store = Arc::new(Mutex::new(SyncStore::open_in_memory().unwrap()));
    let mut mobile_store = SyncStore::open_in_memory().unwrap();
    let vault = Arc::new(MemoryCredentialVault::new());
    let pushed_categories: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let pushed_ref = pushed_categories.clone();

    mobile_store
        .upsert_feed_catalog(
            FeedCatalogInput {
                id: "feed-1".into(),
                name: "Top Movies".into(),
                service: "tmdb".into(),
                source_json: r#"{"kind":"tmdb-preset","preset":"popular-movies"}"#.into(),
                filters_json: None,
                hidden: false,
                sort_order: 0,
                created_at_ms: base_ts,
                updated_at_ms: base_ts + 100,
                version_hlc: None,
            },
            base_ts + 100,
        )
        .unwrap();
    mobile_store
        .upsert_provider_source(
            ProviderSourceInput {
                author: "org/repo".into(),
                url: "https://raw.githubusercontent.com/org/repo/main".into(),
                manifest_url: None,
                name: Some("Org".into()),
                is_default: true,
                updated_at_ms: base_ts + 200,
                version_hlc: None,
            },
            base_ts + 200,
        )
        .unwrap();
    mobile_store
        .upsert_provider_state(
            ProviderStateInput {
                source_author: "org/repo".into(),
                provider_value: "alpha".into(),
                installed: true,
                disabled: false,
                updated_at_ms: base_ts + 300,
                version_hlc: None,
            },
            base_ts + 300,
        )
        .unwrap();

    let server = start_lan_sync_server(
        desktop_store.clone(),
        vault,
        LanSyncServerConfig {
            bind_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
            desktop_device_id: "desk-fp".into(),
            desktop_name: "Desk".into(),
            endpoints_override: None,
            enabled_categories: None,
            discovery_port: None,
            clock_ms: Some(Arc::new(move || base_ts + 10_000)),
            on_remote_push: Some(Arc::new(move |cat: &str| {
                pushed_ref.lock().unwrap().push(cat.to_string());
            })),
            download_root: None,
            min_free_space_bytes: 0,
            available_space_fn: None,
            on_file_received: None,
            tls_cert_path: None,
        },
    )
    .await
    .unwrap();
    let base = format!("https://{}", server.local_addr());
    let client = pinned_client(server.tls_fingerprint());

    let invite = server.create_pairing_invite(None).unwrap();
    let parsed = parse_pairing_uri(&invite.qr_uri).unwrap();
    let phone_id = "phone-fp";
    let proof = compute_pair_proof(&parsed.invite_secret, &parsed.invite_id, phone_id, "pn").unwrap();
    let req_resp: PairRequestResponse = client
        .post(format!("{base}/vega-sync/v2/pair/request"))
        .json(&PairRequestBody {
            invite_id: parsed.invite_id.clone(),
            phone_device_id: phone_id.into(),
            phone_name: "Phone".into(),
            phone_nonce: "pn".into(),
            pair_proof: proof.clone(),
            requested_categories: vec!["feed".into(), "providers".into()],
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let pair_key = derive_pair_key(
        &parsed.invite_secret,
        &parsed.desktop_device_id,
        phone_id,
        &parsed.invite_id,
        "pn",
    )
    .unwrap();
    server
        .approve_pairing(&req_resp.request_id, Some(vec!["feed".into(), "providers".into()]))
        .unwrap();
    let _confirmed: PairStatusResponse = client
        .post(format!("{base}/vega-sync/v2/pair/confirm"))
        .json(&PairStatusRequest {
            invite_id: parsed.invite_id,
            request_id: req_resp.request_id,
            phone_device_id: phone_id.into(),
            phone_nonce: "pn".into(),
            pair_proof: proof,
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let (session_id, session_key, _) = establish_session(
        &client,
        &base,
        phone_id,
        "desk-fp",
        &pair_key,
        vec!["feed".into(), "providers".into()],
    )
    .await;

    let mut seq = 1u64;
    for cat in ["feed", "providers"] {
        let out = mobile_store.read_changes_since(cat, 0, None, None).unwrap();
        let res = send_rpc(
            &client,
            &base,
            &session_id,
            &session_key,
            seq,
            RpcRequest::PushChanges {
                category: cat.into(),
                changes: out.changes,
                next_cursor: Some(out.next_cursor),
                prev_cursor: None,
            },
        )
        .await;
        seq += 1;
        assert_eq!(res.status().as_u16(), 200);
        let env: RpcEnvelopeResponse = res.json().await.unwrap();
        let RpcResponse::PushResult { result } =
            open_json(&session_key, &rpc_s2c_aad(&session_id, seq - 1), &env.envelope).unwrap()
        else {
            panic!("expected push result");
        };
        assert!(result.applied >= 1);
    }

    assert_eq!(desktop_store.lock().unwrap().read_feed_catalogs().unwrap().len(), 1);
    assert!(desktop_store.lock().unwrap().read_provider_sources().unwrap().is_empty());
    assert_eq!(desktop_store.lock().unwrap().read_provider_states().unwrap().len(), 1);
    assert_eq!(*pushed_categories.lock().unwrap(), vec!["feed", "providers"]);

    // Verify category denied when session only negotiates "feed".
    let (feed_only_sess, feed_only_key, _) = establish_session(
        &client,
        &base,
        phone_id,
        "desk-fp",
        &pair_key,
        vec!["feed".into()],
    )
    .await;
    let denied = send_rpc(
        &client,
        &base,
        &feed_only_sess,
        &feed_only_key,
        1,
        RpcRequest::GetCategoryState {
            category: "providers".into(),
        },
    )
    .await;
    assert_eq!(denied.status().as_u16(), 403);

    server.shutdown().await;
}

#[test]
fn binary_frame_crypto_roundtrip_and_tamper_rejection() {
    let key = hex32("0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20");
    let iv = hex12("a1b2c3d4e5f60708090a0b0c");
    let plaintext = b"chunk-binary-payload-0123456789";
    let sha = hex::encode(sha256_bytes(plaintext));
    let aad = file_c2s_aad("sess-1", 7, "tr_12345678", 0, plaintext.len(), &sha);
    let frame = seal_binary_frame_with_iv(&key, &iv, &aad, plaintext).unwrap();
    assert_eq!(frame.len(), 12 + plaintext.len() + 16);
    let opened = open_binary_frame(&key, &aad, &frame).unwrap();
    assert_eq!(opened, plaintext);

    // Wrong offset in AAD fails authentication.
    let bad_aad = file_c2s_aad("sess-1", 7, "tr_12345678", 1, plaintext.len(), &sha);
    assert!(open_binary_frame(&key, &bad_aad, &frame).is_err());

    // Flipped payload byte fails authentication.
    let mut corrupted = frame.clone();
    corrupted[15] ^= 0xff;
    assert!(open_binary_frame(&key, &aad, &corrupted).is_err());
}

async fn pair_and_open(
    client: &Client,
    base: &str,
    server: &vega_sync_lan::RunningLanSyncServer,
    phone_id: &str,
    categories: Vec<String>,
) -> (String, [u8; 32]) {
    let invite = server.create_pairing_invite(None).unwrap();
    let parsed = parse_pairing_uri(&invite.qr_uri).unwrap();
    let nonce = vega_sync_lan::random_hex(8).unwrap();
    let proof = compute_pair_proof(&parsed.invite_secret, &parsed.invite_id, phone_id, &nonce).unwrap();
    let req_resp: PairRequestResponse = client
        .post(format!("{base}/vega-sync/v2/pair/request"))
        .json(&PairRequestBody {
            invite_id: parsed.invite_id.clone(),
            phone_device_id: phone_id.into(),
            phone_name: "Test Phone".into(),
            phone_nonce: nonce.clone(),
            pair_proof: proof.clone(),
            requested_categories: categories.clone(),
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let pair_key = derive_pair_key(
        &parsed.invite_secret,
        &parsed.desktop_device_id,
        phone_id,
        &parsed.invite_id,
        &nonce,
    )
    .unwrap();
    server
        .approve_pairing(&req_resp.request_id, Some(categories.clone()))
        .unwrap();
    let _confirmed: PairStatusResponse = client
        .post(format!("{base}/vega-sync/v2/pair/confirm"))
        .json(&PairStatusRequest {
            invite_id: parsed.invite_id,
            request_id: req_resp.request_id,
            phone_device_id: phone_id.into(),
            phone_nonce: nonce,
            pair_proof: proof,
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let (session_id, session_key, _) =
        establish_session(client, base, phone_id, &parsed.desktop_device_id, &pair_key, categories).await;
    (session_id, session_key)
}

async fn call_rpc_ok(
    client: &Client,
    base: &str,
    session_id: &str,
    session_key: &[u8; 32],
    seq: u64,
    rpc: RpcRequest,
) -> RpcResponse {
    let res = send_rpc(client, base, session_id, session_key, seq, rpc).await;
    assert_eq!(res.status().as_u16(), 200, "unexpected RPC status");
    let env: RpcEnvelopeResponse = res.json().await.unwrap();
    open_json(session_key, &rpc_s2c_aad(session_id, seq), &env.envelope).unwrap()
}

async fn upload_chunk_req(
    client: &Client,
    base: &str,
    session_id: &str,
    session_key: &[u8; 32],
    seq: u64,
    transfer_id: &str,
    offset: u64,
    chunk: &[u8],
    override_sha: Option<&str>,
) -> reqwest::Response {
    let real_sha = hex::encode(sha256_bytes(chunk));
    let header_sha = override_sha.unwrap_or(&real_sha);
    let aad = file_c2s_aad(session_id, seq, transfer_id, offset, chunk.len(), header_sha);
    let frame = seal_binary_frame(session_key, &aad, chunk).unwrap();
    client
        .post(format!("{base}/vega-sync/v2/files/upload-chunk"))
        .header("content-type", "application/octet-stream")
        .header("x-vega-session-id", session_id)
        .header("x-vega-seq", seq.to_string())
        .header("x-vega-transfer-id", transfer_id)
        .header("x-vega-offset", offset.to_string())
        .header("x-vega-length", chunk.len().to_string())
        .header("x-vega-chunk-sha256", header_sha)
        .body(frame)
        .send()
        .await
        .unwrap()
}

#[tokio::test]
async fn bidirectional_resumable_file_transfers_security_and_failure_cases() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().to_path_buf();
    let show_dir = root.join("Show Alpha");
    std::fs::create_dir_all(&show_dir).unwrap();

    // Seed an existing desktop video + paired subtitle.
    let video_path = show_dir.join("ep1.mp4");
    let mut video_bytes = vec![0u8; 1_200_000];
    for (idx, b) in video_bytes.iter_mut().enumerate() {
        *b = ((idx * 31) % 251) as u8;
    }
    std::fs::write(&video_path, &video_bytes).unwrap();
    let video_sha = hex::encode(sha256_bytes(&video_bytes));

    let sub_path = show_dir.join("ep1.en.srt");
    let sub_bytes = b"1\n00:00:00,000 --> 00:00:01,000\nHello\n";
    std::fs::write(&sub_path, sub_bytes).unwrap();

    // Seed colliding filename for upload safety check.
    let collide_dir = root.join("Upload Show");
    std::fs::create_dir_all(&collide_dir).unwrap();
    let existing_other = collide_dir.join("movie.mp4");
    std::fs::write(&existing_other, b"do-not-overwrite").unwrap();

    let db_dir = tempfile::tempdir().unwrap();
    let db_path = db_dir.path().join("sync.sqlite");
    let store = Arc::new(Mutex::new(SyncStore::open(&db_path).unwrap()));
    {
        let mut s = store.lock().unwrap();
        s.upsert_asset(
            AssetInput {
                media_key: "vid:ep1".into(),
                asset_id: "ep1".into(),
                title: "Ep 1".into(),
                show_name: Some("Show Alpha".into()),
                episode_name: Some("ep1".into()),
                season_title: None,
                media_type: "series".into(),
                is_subtitle: false,
                imdb_id: None,
                poster: None,
                background: None,
                synopsis: None,
                provider: Some("prov-a".into()),
                info_url: Some("/s/a".into()),
                source_link: Some("/e/1".into()),
                suggested_file_name: Some("ep1.mp4".into()),
                digest_sha256: None,
                total_bytes: video_bytes.len() as i64,
                variant: None,
                subtitle_parent_key: None,
                skip_json: None,
                completed_at_ms: 1000,
                updated_at_ms: 1000,
                version_hlc: None,
            },
            1000,
        )
        .unwrap();
        s.upsert_local_file(LocalFileInput {
            media_key: "vid:ep1".into(),
            local_uri: video_path.to_string_lossy().into_owned(),
            display_file_name: Some("ep1.mp4".into()),
            availability: "available".into(),
            suppressed_auto_download: false,
            verified_at_ms: None,
            updated_at_ms: 1000,
        })
        .unwrap();
        s.upsert_asset(
            AssetInput {
                media_key: "sub:ep1".into(),
                asset_id: "ep1_subtitle_en".into(),
                title: "English".into(),
                show_name: Some("Show Alpha".into()),
                episode_name: Some("ep1".into()),
                season_title: None,
                media_type: "series".into(),
                is_subtitle: true,
                imdb_id: None,
                poster: None,
                background: None,
                synopsis: None,
                provider: Some("prov-a".into()),
                info_url: Some("/s/a".into()),
                source_link: Some("/e/1".into()),
                suggested_file_name: Some("ep1.en.srt".into()),
                digest_sha256: None,
                total_bytes: sub_bytes.len() as i64,
                variant: None,
                subtitle_parent_key: Some("vid:ep1".into()),
                skip_json: None,
                completed_at_ms: 1000,
                updated_at_ms: 1000,
                version_hlc: None,
            },
            1000,
        )
        .unwrap();
        s.upsert_local_file(LocalFileInput {
            media_key: "sub:ep1".into(),
            local_uri: sub_path.to_string_lossy().into_owned(),
            display_file_name: Some("ep1.en.srt".into()),
            availability: "available".into(),
            suppressed_auto_download: false,
            verified_at_ms: None,
            updated_at_ms: 1000,
        })
        .unwrap();
    }

    let vault = Arc::new(MemoryCredentialVault::new());
    let received_events: Arc<Mutex<Vec<ReceivedFileEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let events_ref = received_events.clone();
    let avail_space = Arc::new(AtomicI64::new(100_000_000));
    let avail_ref = avail_space.clone();

    let server = start_lan_sync_server(
        store.clone(),
        vault,
        LanSyncServerConfig {
            bind_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
            desktop_device_id: "desk-xfer".into(),
            desktop_name: "Desk Xfer".into(),
            endpoints_override: None,
            enabled_categories: None,
            discovery_port: None,
            clock_ms: Some(Arc::new(|| 1_700_000_100_000)),
            on_remote_push: None,
            download_root: Some(root.clone()),
            min_free_space_bytes: 1024,
            available_space_fn: Some(Arc::new(move |_| {
                let v = avail_ref.load(Ordering::SeqCst);
                if v < 0 { None } else { Some(v as u64) }
            })),
            on_file_received: Some(Arc::new(move |ev| {
                events_ref.lock().unwrap().push(ev);
            })),
            tls_cert_path: None,
        },
    )
    .await
    .unwrap();
    let base = format!("https://{}", server.local_addr());
    let client = pinned_client(server.tls_fingerprint());

    // 0. Default sharing mode is "selected": unshared assets are hidden and return 403.
    let (default_sess, default_key) =
        pair_and_open(&client, &base, &server, "phone-unshared", vec!["assets".into()]).await;
    let RpcResponse::AvailableFiles { files: unshared_files, .. } =
        call_rpc_ok(&client, &base, &default_sess, &default_key, 1, RpcRequest::ListAvailableFiles).await
    else {
        panic!("expected AvailableFiles");
    };
    assert!(unshared_files.is_empty());
    let unshared_prep = send_rpc(
        &client,
        &base,
        &default_sess,
        &default_key,
        2,
        RpcRequest::PrepareDownload { media_key: "vid:ep1".into() },
    )
    .await;
    assert_eq!(unshared_prep.status().as_u16(), 403);

    let (session_id, session_key) =
        pair_and_open(&client, &base, &server, "phone-xfer", vec!["assets".into()]).await;
    store.lock().unwrap().set_device_asset_share_mode("phone-xfer", "all").unwrap();

    // 1. List and prepare download (with paired subtitle).
    let RpcResponse::AvailableFiles { files, .. } =
        call_rpc_ok(&client, &base, &session_id, &session_key, 1, RpcRequest::ListAvailableFiles).await
    else {
        panic!("expected AvailableFiles");
    };
    assert_eq!(files.len(), 2);

    let RpcResponse::DownloadPrepared { offer, related_subtitles, .. } = call_rpc_ok(
        &client,
        &base,
        &session_id,
        &session_key,
        2,
        RpcRequest::PrepareDownload { media_key: "vid:ep1".into() },
    )
    .await
    else {
        panic!("expected DownloadPrepared");
    };
    assert_eq!(offer.digest_sha256.as_deref(), Some(video_sha.as_str()));
    assert_eq!(related_subtitles.len(), 1);

    // Download chunk 0, verify decrypt + SHA-256.
    let dl_req = DownloadChunkRequest {
        media_key: "vid:ep1".into(),
        expected_digest_sha256: video_sha.clone(),
        offset: 0,
        length: 600_000,
    };
    let dl_env = seal_json(&session_key, &rpc_c2s_aad(&session_id, 3), &dl_req).unwrap();
    let dl_res = client
        .post(format!("{base}/vega-sync/v2/files/download-chunk"))
        .json(&RpcEnvelopeRequest { session_id: session_id.clone(), seq: 3, envelope: dl_env })
        .send()
        .await
        .unwrap();
    assert_eq!(dl_res.status().as_u16(), 200);
    let chunk_sha_dl = dl_res.headers().get("x-vega-chunk-sha256").unwrap().to_str().unwrap().to_string();
    let frame = dl_res.bytes().await.unwrap();
    let plain_chunk = open_binary_frame(
        &session_key,
        &file_s2c_aad(&session_id, 3, "vid:ep1", 0, 600_000, &chunk_sha_dl),
        &frame,
    )
    .unwrap();
    assert_eq!(plain_chunk, &video_bytes[..600_000]);

    // Source changed mid-download -> 409 source_changed.
    let wrong_digest_req = DownloadChunkRequest {
        media_key: "vid:ep1".into(),
        expected_digest_sha256: "f".repeat(64),
        offset: 600_000,
        length: 600_000,
    };
    let wd_env = seal_json(&session_key, &rpc_c2s_aad(&session_id, 4), &wrong_digest_req).unwrap();
    let wd_res = client
        .post(format!("{base}/vega-sync/v2/files/download-chunk"))
        .json(&RpcEnvelopeRequest { session_id: session_id.clone(), seq: 4, envelope: wd_env })
        .send()
        .await
        .unwrap();
    assert_eq!(wd_res.status().as_u16(), 409);

    // 2. Resumable upload > 512 KiB (1 MiB total in two chunks) + collision safety.
    let mut upload_bytes = vec![0u8; 1_048_576];
    for (idx, b) in upload_bytes.iter_mut().enumerate() {
        *b = ((idx * 17 + 5) % 251) as u8;
    }
    let upload_sha = hex::encode(sha256_bytes(&upload_bytes));
    let make_upload_asset = |name: &str, mk: &str| AssetInput {
        media_key: mk.into(),
        asset_id: "up-1".into(),
        title: "Upload Movie".into(),
        show_name: Some("Upload Show".into()),
        episode_name: None,
        season_title: None,
        media_type: "movie".into(),
        is_subtitle: false,
        imdb_id: None,
        poster: None,
        background: None,
        synopsis: None,
        provider: Some("prov-a".into()),
        info_url: Some("/m/up".into()),
        source_link: None,
        suggested_file_name: Some(name.into()),
        digest_sha256: Some(upload_sha.clone()),
        total_bytes: upload_bytes.len() as i64,
        variant: None,
        subtitle_parent_key: None,
        skip_json: None,
        completed_at_ms: 2000,
        updated_at_ms: 2000,
        version_hlc: None,
    };

    // Path traversal and disallowed extension must fail with 400.
    let bad_path = send_rpc(
        &client,
        &base,
        &session_id,
        &session_key,
        5,
        RpcRequest::InitUpload {
            asset: make_upload_asset("../../evil.mp4", "vid:bad1"),
            digest_sha256: upload_sha.clone(),
            total_bytes: upload_bytes.len() as u64,
            suggested_file_name: "../../evil.mp4".into(),
            transfer_id: None,
        },
    )
    .await;
    assert_eq!(bad_path.status().as_u16(), 400);

    let bad_ext = send_rpc(
        &client,
        &base,
        &session_id,
        &session_key,
        6,
        RpcRequest::InitUpload {
            asset: make_upload_asset("payload.exe", "vid:bad2"),
            digest_sha256: upload_sha.clone(),
            total_bytes: upload_bytes.len() as u64,
            suggested_file_name: "payload.exe".into(),
            transfer_id: None,
        },
    )
    .await;
    assert_eq!(bad_ext.status().as_u16(), 400);

    // Insufficient space -> 507.
    avail_space.store(100, Ordering::SeqCst);
    let no_space = send_rpc(
        &client,
        &base,
        &session_id,
        &session_key,
        7,
        RpcRequest::InitUpload {
            asset: make_upload_asset("movie.mp4", "vid:up1"),
            digest_sha256: upload_sha.clone(),
            total_bytes: upload_bytes.len() as u64,
            suggested_file_name: "movie.mp4".into(),
            transfer_id: Some("up_test_0001".into()),
        },
    )
    .await;
    assert_eq!(no_space.status().as_u16(), 507);
    avail_space.store(100_000_000, Ordering::SeqCst);

    // Start upload session, send 600 KiB chunk (> 512 KiB JSON limit!).
    let RpcResponse::UploadSession { transfer_id, already_present, verified_ranges, .. } = call_rpc_ok(
        &client,
        &base,
        &session_id,
        &session_key,
        8,
        RpcRequest::InitUpload {
            asset: make_upload_asset("movie.mp4", "vid:up1"),
            digest_sha256: upload_sha.clone(),
            total_bytes: upload_bytes.len() as u64,
            suggested_file_name: "movie.mp4".into(),
            transfer_id: Some("up_test_0001".into()),
        },
    )
    .await
    else {
        panic!("expected UploadSession");
    };
    assert!(!already_present);
    assert!(verified_ranges.is_empty());

    let up1 = upload_chunk_req(
        &client,
        &base,
        &session_id,
        &session_key,
        9,
        &transfer_id,
        0,
        &upload_bytes[..600_000],
        None,
    )
    .await;
    assert_eq!(up1.status().as_u16(), 200);

    // Corrupted chunk SHA rejected with 422 and not persisted.
    let bad_chunk = upload_chunk_req(
        &client,
        &base,
        &session_id,
        &session_key,
        10,
        &transfer_id,
        600_000,
        &upload_bytes[600_000..],
        Some(&"0".repeat(64)),
    )
    .await;
    assert_eq!(bad_chunk.status().as_u16(), 422);

    // JSON /rpc still enforces 512 KiB body limit.
    let oversized_rpc = client
        .post(format!("{base}/vega-sync/v2/rpc"))
        .header("content-type", "application/json")
        .body(vec![b' '; 600 * 1024])
        .send()
        .await
        .unwrap();
    assert_eq!(oversized_rpc.status().as_u16(), 413);

    // Resume upload after simulated disconnect: InitUpload returns verified range [0, 600_000).
    let RpcResponse::UploadSession { verified_ranges: resumed, verified_bytes, .. } = call_rpc_ok(
        &client,
        &base,
        &session_id,
        &session_key,
        11,
        RpcRequest::InitUpload {
            asset: make_upload_asset("movie.mp4", "vid:up1"),
            digest_sha256: upload_sha.clone(),
            total_bytes: upload_bytes.len() as u64,
            suggested_file_name: "movie.mp4".into(),
            transfer_id: Some("up_test_0001".into()),
        },
    )
    .await
    else {
        panic!("expected UploadSession on resume");
    };
    assert_eq!(verified_bytes, 600_000);
    assert_eq!(resumed.len(), 1);

    // Pending metadata must survive reopening the store without another InitUpload.
    *store.lock().unwrap() = SyncStore::open(&db_path).unwrap();
    assert!(store.lock().unwrap().get_asset_with_local_file("vid:up1").unwrap().is_none());
    let up2 = upload_chunk_req(
        &client,
        &base,
        &session_id,
        &session_key,
        12,
        &transfer_id,
        600_000,
        &upload_bytes[600_000..],
        None,
    )
    .await;
    assert_eq!(up2.status().as_u16(), 200);

    let RpcResponse::UploadFinalized { display_file_name, digest_sha256, total_bytes, .. } =
        call_rpc_ok(
            &client,
            &base,
            &session_id,
            &session_key,
            13,
            RpcRequest::FinalizeUpload { transfer_id: transfer_id.clone() },
        )
        .await
    else {
        panic!("expected UploadFinalized");
    };
    assert_eq!(digest_sha256, upload_sha);
    assert_eq!(total_bytes, upload_bytes.len() as u64);
    assert_eq!(display_file_name, "movie_1.mp4");
    assert_eq!(std::fs::read(&existing_other).unwrap(), b"do-not-overwrite");
    assert_eq!(std::fs::read(collide_dir.join("movie_1.mp4")).unwrap(), upload_bytes);
    assert_eq!(received_events.lock().unwrap().len(), 1);

    // 3. Re-uploading identical digest deduplicates immediately.
    let RpcResponse::UploadSession { already_present: dup, .. } = call_rpc_ok(
        &client,
        &base,
        &session_id,
        &session_key,
        14,
        RpcRequest::InitUpload {
            asset: make_upload_asset("movie_dup.mp4", "vid:up-dup"),
            digest_sha256: upload_sha.clone(),
            total_bytes: upload_bytes.len() as u64,
            suggested_file_name: "movie_dup.mp4".into(),
            transfer_id: None,
        },
    )
    .await
    else {
        panic!("expected UploadSession dedup");
    };
    assert!(dup);

    let lookup = |key: &str| store.lock().unwrap().get_asset_with_local_file(key).unwrap().unwrap();
    let original = lookup("vid:up1");
    assert_eq!(lookup("vid:up-dup").local_file.unwrap().local_uri,
        original.local_file.as_ref().unwrap().local_uri);
    assert_eq!(received_events.lock().unwrap().len(), 2);
    for seq in [15, 16] {
        let result = call_rpc_ok(&client, &base, &session_id, &session_key, seq,
            RpcRequest::InitUpload {
                asset: make_upload_asset("replacement.mp4", "vid:up1"),
                digest_sha256: "a".repeat(64),
                total_bytes: upload_bytes.len() as u64,
                suggested_file_name: "replacement.mp4".into(),
                transfer_id: None,
            }).await;
        assert!(matches!(result, RpcResponse::UploadSession { already_present: false, .. }));
        assert_eq!(lookup("vid:up1").asset, original.asset);
    }

    // 4. Revoking peer mid-upload cancels transfer, deletes .part, preserves completed files.
    let RpcResponse::UploadSession { transfer_id: cancel_tid, .. } = call_rpc_ok(
        &client,
        &base,
        &session_id,
        &session_key,
        17,
        RpcRequest::InitUpload {
            asset: AssetInput {
                media_key: "vid:revoke-test".into(),
                asset_id: "rev1".into(),
                title: "Revoke Test".into(),
                show_name: Some("Revoke Show".into()),
                episode_name: None,
                season_title: None,
                media_type: "movie".into(),
                is_subtitle: false,
                imdb_id: None,
                poster: None,
                background: None,
                synopsis: None,
                provider: Some("prov-a".into()),
                info_url: Some("/m/rev".into()),
                source_link: None,
                suggested_file_name: Some("rev.mp4".into()),
                digest_sha256: Some("d".repeat(64)),
                total_bytes: 2048,
                variant: None,
                subtitle_parent_key: None,
                skip_json: None,
                completed_at_ms: 3000,
                updated_at_ms: 3000,
                version_hlc: None,
            },
            digest_sha256: "d".repeat(64),
            total_bytes: 2048,
            suggested_file_name: "rev.mp4".into(),
            transfer_id: Some("up_revoke_01".into()),
        },
    )
    .await
    else {
        panic!("expected UploadSession");
    };
    let part_file = root.join(".vega-sync-staging").join(format!("{cancel_tid}.part"));
    let partial_chunk = vec![7u8; 512];
    let pr = upload_chunk_req(
        &client,
        &base,
        &session_id,
        &session_key,
        18,
        &cancel_tid,
        0,
        &partial_chunk,
        None,
    )
    .await;
    assert_eq!(pr.status().as_u16(), 200);
    assert!(part_file.is_file());

    server.revoke_device("phone-xfer").unwrap();
    assert!(!part_file.exists());
    assert_eq!(lookup("vid:up1").asset, original.asset);
    assert_eq!(std::fs::read(collide_dir.join("movie_1.mp4")).unwrap(), upload_bytes);
    assert!(collide_dir.join("movie_1.mp4").is_file());
    let after_revoke = upload_chunk_req(
        &client,
        &base,
        &session_id,
        &session_key,
        19,
        &cancel_tid,
        512,
        &partial_chunk,
        None,
    )
    .await;
    assert_eq!(after_revoke.status().as_u16(), 401);

    // 5. Disallowed category returns 403 on file endpoints.
    let (hist_sess, hist_key) =
        pair_and_open(&client, &base, &server, "phone-hist", vec!["history".into()]).await;
    let denied_files = send_rpc(
        &client,
        &base,
        &hist_sess,
        &hist_key,
        1,
        RpcRequest::ListAvailableFiles,
    )
    .await;
    assert_eq!(denied_files.status().as_u16(), 403);

    server.shutdown().await;
}

#[tokio::test]
async fn staged_snapshot_push_close_session_pair_cancel_and_part_truncation_recovery() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().to_path_buf();
    let db_dir = tempfile::tempdir().unwrap();
    let store = Arc::new(Mutex::new(SyncStore::open(&db_dir.path().join("sync.sqlite")).unwrap()));
    let vault = Arc::new(MemoryCredentialVault::new());
    let base_ts = 1_700_000_000_000i64;

    let server = start_lan_sync_server(
        store.clone(),
        vault,
        LanSyncServerConfig {
            bind_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
            desktop_device_id: "desk-stage".into(),
            desktop_name: "Desk Stage".into(),
            endpoints_override: None,
            enabled_categories: Some(vec!["history".into(), "assets".into()]),
            discovery_port: None,
            clock_ms: Some(Arc::new(move || base_ts + 5000)),
            on_remote_push: None,
            download_root: Some(root.clone()),
            min_free_space_bytes: 0,
            available_space_fn: Some(Arc::new(|_| Some(100_000_000))),
            on_file_received: None,
            tls_cert_path: None,
        },
    )
    .await
    .unwrap();
    let base = format!("https://{}", server.local_addr());
    let client = pinned_client(server.tls_fingerprint());

    // 1. Pair cancel removes pending request from server.
    let cancel_invite = server.create_pairing_invite(None).unwrap();
    let cancel_parsed = parse_pairing_uri(&cancel_invite.qr_uri).unwrap();
    let cancel_proof = compute_pair_proof(&cancel_parsed.invite_secret, &cancel_parsed.invite_id, "phone-cancel", "nc1").unwrap();
    let req_resp: PairRequestResponse = client
        .post(format!("{base}/vega-sync/v2/pair/request"))
        .json(&PairRequestBody {
            invite_id: cancel_parsed.invite_id.clone(),
            phone_device_id: "phone-cancel".into(),
            phone_name: "Cancel Phone".into(),
            phone_nonce: "nc1".into(),
            pair_proof: cancel_proof.clone(),
            requested_categories: vec!["history".into()],
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(server.list_pending_pairings().len(), 1);
    let cancel_res = client
        .post(format!("{base}/vega-sync/v2/pair/cancel"))
        .json(&PairStatusRequest {
            invite_id: cancel_parsed.invite_id,
            request_id: req_resp.request_id.clone(),
            phone_device_id: "phone-cancel".into(),
            phone_nonce: "nc1".into(),
            pair_proof: cancel_proof,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(cancel_res.status().as_u16(), 200);
    assert!(server.list_pending_pairings().is_empty());

    // 2. Staged snapshot push commits atomically only on CommitSnapshotPush.
    let (session_id, session_key) = pair_and_open(
        &client,
        &base,
        &server,
        "phone-stage",
        vec!["history".into(), "assets".into()],
    )
    .await;
    store
        .lock()
        .unwrap()
        .set_device_asset_share_mode("phone-stage", "all")
        .unwrap();

    let mut phone_store = SyncStore::open_in_memory().unwrap();
    phone_store
        .upsert_history(
            HistoryInput {
                entry_key: "prov-a:/show/staged".into(),
                title_key: "prov-a:/show/staged".into(),
                playable_key: "prov-a:/ep/1".into(),
                provider: "prov-a".into(),
                link: "/show/staged".into(),
                title: "Staged Show".into(),
                poster: None,
                background: None,
                episode_title: Some("Ep 1".into()),
                season_title: None,
                episode_json: None,
                media_type: Some("series".into()),
                is_series: true,
                playback_rate: None,
                last_played_ms: base_ts + 100,
                visible: true,
                progress_only: false,
                version_hlc: None,
            },
            base_ts + 100,
        )
        .unwrap();
    let snap = phone_store.read_snapshot_page("history", None, Some(50), None).unwrap();
    assert!(matches!(
        call_rpc_ok(
            &client,
            &base,
            &session_id,
            &session_key,
            1,
            RpcRequest::BeginSnapshotPush {
                category: "history".into(),
                generation: "gen-1".into(),
            },
        )
        .await,
        RpcResponse::SnapshotPushStarted { .. }
    ));
    assert!(matches!(
        call_rpc_ok(
            &client,
            &base,
            &session_id,
            &session_key,
            2,
            RpcRequest::PushSnapshotPage {
                category: "history".into(),
                generation: "gen-1".into(),
                changes: snap.items,
            },
        )
        .await,
        RpcResponse::SnapshotPageStaged { staged: 1 }
    ));
    assert_eq!(store.lock().unwrap().get_library_counts().unwrap().history_total, 0);
    let RpcResponse::SnapshotPushCommitted { result } = call_rpc_ok(
        &client,
        &base,
        &session_id,
        &session_key,
        3,
        RpcRequest::CommitSnapshotPush {
            category: "history".into(),
            generation: "gen-1".into(),
            watermark_seq: snap.watermark_seq,
        },
    )
    .await
    else {
        panic!("expected SnapshotPushCommitted");
    };
    assert_eq!(result.applied, 1);
    assert_eq!(store.lock().unwrap().get_library_counts().unwrap().history_total, 1);

    // 3. Truncating .part on disk between chunks causes InitUpload resume to reset verified ranges.
    let payload = vec![42u8; 4096];
    let digest = hex::encode(sha256_bytes(&payload));
    let trunc_asset = AssetInput {
        media_key: "vid:trunc".into(),
        asset_id: "trunc-1".into(),
        title: "Truncate Movie".into(),
        show_name: Some("Truncate Show".into()),
        episode_name: None,
        season_title: None,
        media_type: "movie".into(),
        is_subtitle: false,
        imdb_id: None,
        poster: None,
        background: None,
        synopsis: None,
        provider: Some("prov-a".into()),
        info_url: Some("/m/trunc".into()),
        source_link: None,
        suggested_file_name: Some("trunc.mp4".into()),
        digest_sha256: Some(digest.clone()),
        total_bytes: payload.len() as i64,
        variant: None,
        subtitle_parent_key: None,
        skip_json: None,
        completed_at_ms: 2000,
        updated_at_ms: 2000,
        version_hlc: None,
    };
    let RpcResponse::UploadSession { transfer_id, .. } = call_rpc_ok(
        &client,
        &base,
        &session_id,
        &session_key,
        4,
        RpcRequest::InitUpload {
            asset: trunc_asset.clone(),
            digest_sha256: digest.clone(),
            total_bytes: payload.len() as u64,
            suggested_file_name: "trunc.mp4".into(),
            transfer_id: Some("up_trunc_01".into()),
        },
    )
    .await
    else {
        panic!("expected UploadSession");
    };
    let c1 = upload_chunk_req(&client, &base, &session_id, &session_key, 5, &transfer_id, 0, &payload[..2048], None).await;
    assert_eq!(c1.status().as_u16(), 200);
    let part_file = root.join(".vega-sync-staging").join(format!("{transfer_id}.part"));
    std::fs::OpenOptions::new().write(true).open(&part_file).unwrap().set_len(128).unwrap();

    let RpcResponse::UploadSession { verified_ranges, verified_bytes, .. } = call_rpc_ok(
        &client,
        &base,
        &session_id,
        &session_key,
        6,
        RpcRequest::InitUpload {
            asset: trunc_asset,
            digest_sha256: digest,
            total_bytes: payload.len() as u64,
            suggested_file_name: "trunc.mp4".into(),
            transfer_id: Some("up_trunc_01".into()),
        },
    )
    .await
    else {
        panic!("expected UploadSession after truncation");
    };
    assert_eq!(verified_bytes, 0);
    assert!(verified_ranges.is_empty());

    // 4. CloseSession invalidates further RPCs on that session.
    assert!(matches!(
        call_rpc_ok(&client, &base, &session_id, &session_key, 7, RpcRequest::CloseSession).await,
        RpcResponse::SessionClosed
    ));
    let after_close = send_rpc(
        &client,
        &base,
        &session_id,
        &session_key,
        8,
        RpcRequest::GetCategoryState { category: "history".into() },
    )
    .await;
    assert_eq!(after_close.status().as_u16(), 401);

    server.shutdown().await;
}

#[tokio::test]
async fn pinned_tls_rejects_plaintext_wrong_pin_and_persists_cert() {
    let dir = tempfile::tempdir().unwrap();
    let cert_path = dir.path().join("sync-lan-tls-cert.der");
    let store = Arc::new(Mutex::new(SyncStore::open_in_memory().unwrap()));
    let vault = Arc::new(MemoryCredentialVault::new());

    let start_with_vault = |s: Arc<Mutex<SyncStore>>, v: Arc<MemoryCredentialVault>, cp: std::path::PathBuf| async move {
        start_lan_sync_server(
            s,
            v,
            LanSyncServerConfig {
                bind_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
                desktop_device_id: "desk-tls".into(),
                desktop_name: "Desk TLS".into(),
                endpoints_override: None,
                enabled_categories: Some(vec!["history".into()]),
                discovery_port: None,
                clock_ms: Some(Arc::new(|| 1_700_000_000_000)),
                on_remote_push: None,
                download_root: None,
                min_free_space_bytes: 0,
                available_space_fn: None,
                on_file_received: None,
                tls_cert_path: Some(cp),
            },
        )
        .await
        .unwrap()
    };

    let server1 = start_with_vault(store.clone(), vault.clone(), cert_path.clone()).await;
    let fp1 = server1.tls_fingerprint().to_string();
    assert_eq!(fp1.len(), 64);
    assert!(cert_path.exists());

    // 1. Plaintext HTTP fails against TLS listener.
    let plain_res = async {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut stream = tokio::net::TcpStream::connect(server1.local_addr()).await?;
        stream
            .write_all(b"GET /vega-sync/v2/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
            .await?;
        let mut buf = Vec::new();
        let _ = stream.read_to_end(&mut buf).await;
        Ok::<Vec<u8>, std::io::Error>(buf)
    }
    .await
    .unwrap();
    assert!(
        !String::from_utf8_lossy(&plain_res).starts_with("HTTP/1.1 200"),
        "plaintext HTTP must fail on TLS listener"
    );

    // 2. Wrong TLS certificate pin is rejected during handshake.
    let wrong_pin = if fp1.starts_with('0') { "1".repeat(64) } else { "0".repeat(64) };
    let wrong_err = pinned_client(&wrong_pin)
        .get(format!("https://{}/vega-sync/v2/health", server1.local_addr()))
        .send()
        .await;
    assert!(wrong_err.is_err(), "wrong TLS pin must be rejected");

    // 3. Matching TLS certificate pin succeeds and pairing URI carries tls pin.
    let ok_health: HealthResponse = pinned_client(&fp1)
        .get(format!("https://{}/vega-sync/v2/health", server1.local_addr()))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ok_health.device_id, "desk-tls");
    let invite = server1.create_pairing_invite(None).unwrap();
    assert_eq!(invite.tls_fingerprint, fp1);
    assert!(invite.qr_uri.contains(&format!("&tls={fp1}")));
    let parsed = parse_pairing_uri(&invite.qr_uri).unwrap();
    assert_eq!(parsed.tls_fingerprint.as_deref(), Some(fp1.as_str()));
    assert!(invite.endpoints[0].starts_with("https://"));

    server1.shutdown().await;

    // 4. Restart preserves identical cert DER & SHA-256 fingerprint.
    let server2 = start_with_vault(store.clone(), vault.clone(), cert_path.clone()).await;
    assert_eq!(server2.tls_fingerprint(), fp1);
    let ok2 = pinned_client(&fp1)
        .get(format!("https://{}/vega-sync/v2/health", server2.local_addr()))
        .send()
        .await;
    assert!(ok2.is_ok());
    server2.shutdown().await;

    // 5. Rotating/deleting TLS key generates a new cert and rejects the old pin.
    vault.delete_tls_key().unwrap();
    let _ = std::fs::remove_file(&cert_path);
    let server3 = start_with_vault(store, vault, cert_path).await;
    assert_ne!(server3.tls_fingerprint(), fp1);
    let old_pin_err = pinned_client(&fp1)
        .get(format!("https://{}/vega-sync/v2/health", server3.local_addr()))
        .send()
        .await;
    assert!(old_pin_err.is_err(), "old pin must fail after key rotation");
    let new_pin_ok = pinned_client(server3.tls_fingerprint())
        .get(format!("https://{}/vega-sync/v2/health", server3.local_addr()))
        .send()
        .await;
    assert!(new_pin_ok.is_ok());
    server3.shutdown().await;
}

#[test]
fn signal_key_room_and_token_are_symmetric_and_isolated() {
    let pair_key = [0x11u8; 32];
    let k1 = vega_sync_lan::derive_signal_key(&pair_key, "phone-a", "desk-b").unwrap();
    let k2 = vega_sync_lan::derive_signal_key(&pair_key, "desk-b", "phone-a").unwrap();
    assert_eq!(k1, k2);
    assert_ne!(k1, pair_key);
    let hello_key = derive_hello_key(&pair_key, "phone-a", "desk-b", "cn-1").unwrap();
    assert_ne!(k1, hello_key);
    let room = vega_sync_lan::derive_room_id(&k1);
    let token = vega_sync_lan::derive_signal_token(&k1);
    assert_eq!(room.len(), 64);
    assert_eq!(token.len(), 64);
    assert_ne!(room, token);
}

#[tokio::test]
async fn dispatch_local_request_allows_authenticated_routes_and_blocks_pairing() {
    let store = Arc::new(Mutex::new(SyncStore::open_in_memory().unwrap()));
    let vault = Arc::new(MemoryCredentialVault::new());
    let server = start_lan_sync_server(
        store,
        vault,
        LanSyncServerConfig {
            bind_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
            desktop_device_id: "desk-p2p".into(),
            desktop_name: "Desk P2P".into(),
            endpoints_override: None,
            enabled_categories: None,
            discovery_port: None,
            clock_ms: None,
            on_remote_push: None,
            download_root: None,
            min_free_space_bytes: 0,
            available_space_fn: None,
            on_file_received: None,
            tls_cert_path: None,
        },
    )
    .await
    .unwrap();

    // Health route succeeds through in-process dispatch.
    let (status, _hdrs, body) = server
        .dispatch_local_request("GET", "/vega-sync/v2/health", vec![], vec![])
        .await
        .unwrap();
    assert_eq!(status, 200);
    let health: HealthResponse = serde_json::from_slice(&body).unwrap();
    assert_eq!(health.device_id, "desk-p2p");
    assert_eq!(health.protocol_version, 2);

    // Pairing routes are strictly rejected over P2P dispatch.
    let pair_err = server
        .dispatch_local_request("POST", "/vega-sync/v2/pair/request", vec![], b"{}".to_vec())
        .await;
    assert!(pair_err.is_err());

    // Unauthenticated RPC is rejected by the router's normal auth guards.
    let (rpc_status, _, _) = server
        .dispatch_local_request(
            "POST",
            "/vega-sync/v2/rpc",
            vec![("content-type".into(), "application/json".into())],
            b"{}".to_vec(),
        )
        .await
        .unwrap();
    assert!(rpc_status >= 400);

    server.shutdown().await;
}
