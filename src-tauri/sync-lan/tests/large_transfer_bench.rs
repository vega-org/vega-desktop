use reqwest::Client;
use ring::digest::{Context, SHA256};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Instant;
use vega_sync_lan::{
    build_pinned_rustls_client_config, compute_pair_proof, derive_hello_key, derive_pair_key,
    derive_session_key, file_c2s_aad, file_s2c_aad, hello_c2s_aad, hello_s2c_aad, open_binary_frame,
    open_json, parse_pairing_uri, rpc_c2s_aad, rpc_s2c_aad, seal_binary_frame, seal_json,
    start_lan_sync_server, ClientHelloPayload, DownloadChunkRequest, LanSyncServerConfig,
    MemoryCredentialVault, PairRequestBody, PairRequestResponse, RpcEnvelopeRequest,
    RpcEnvelopeResponse, RpcRequest, RpcResponse, ServerHelloPayload, SessionHelloRequest,
    SessionHelloResponse, PROTOCOL_VERSION,
};
use vega_sync_store::{AssetInput, HistoryInput, ProgressInput, SyncStore};

const CHUNK_BYTES: usize = 4 * 1024 * 1024;
const TOTAL_CHUNKS: usize = 1028; // 4 GiB + 16 MiB = 4,311,744,512 bytes
const INTERRUPT_CHUNK: usize = 750; // ~72.96%
const TOTAL_BYTES: u64 = (CHUNK_BYTES as u64) * (TOTAL_CHUNKS as u64);

fn pinned_client(cert_sha256: &str) -> Client {
    let cfg = build_pinned_rustls_client_config(cert_sha256).expect("pinned tls config");
    Client::builder()
        .use_preconfigured_tls(cfg)
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .expect("reqwest client")
}

async fn pair_and_open(
    client: &Client,
    base: &str,
    server: &vega_sync_lan::RunningLanSyncServer,
    phone_id: &str,
    categories: Vec<String>,
) -> (String, [u8; 32]) {
    let invite = server.create_pairing_invite(None).expect("invite");
    let parsed = parse_pairing_uri(&invite.qr_uri).expect("parse uri");
    let nonce = format!("n-{phone_id}");
    let proof = compute_pair_proof(&parsed.invite_secret, &parsed.invite_id, phone_id, &nonce).unwrap();
    let req_resp: PairRequestResponse = client
        .post(format!("{base}/vega-sync/v2/pair/request"))
        .json(&PairRequestBody {
            invite_id: parsed.invite_id.clone(),
            phone_device_id: phone_id.into(),
            phone_name: "Bench Phone".into(),
            phone_nonce: nonce.clone(),
            pair_proof: proof,
            requested_categories: categories.clone(),
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    server.approve_pairing(&req_resp.request_id, Some(categories.clone())).unwrap();
    let pair_key = derive_pair_key(
        &parsed.invite_secret,
        &parsed.desktop_device_id,
        phone_id,
        &parsed.invite_id,
        &nonce,
    )
    .unwrap();
    open_session(client, base, &parsed.desktop_device_id, phone_id, &pair_key, categories).await
}

async fn open_session(
    client: &Client,
    base: &str,
    desktop_id: &str,
    phone_id: &str,
    pair_key: &[u8; 32],
    categories: Vec<String>,
) -> (String, [u8; 32]) {
    let client_nonce = format!("cn-{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos());
    let hello_key = derive_hello_key(pair_key, phone_id, desktop_id, &client_nonce).unwrap();
    let hello_env = seal_json(
        &hello_key,
        &hello_c2s_aad(phone_id, &client_nonce),
        &ClientHelloPayload {
            protocol_version: PROTOCOL_VERSION,
            peer_device_id: phone_id.into(),
            categories,
        },
    )
    .unwrap();
    let resp: SessionHelloResponse = client
        .post(format!("{base}/vega-sync/v2/session/hello"))
        .json(&SessionHelloRequest {
            protocol_version: PROTOCOL_VERSION,
            peer_device_id: phone_id.into(),
            client_nonce: client_nonce.clone(),
            envelope: hello_env,
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let server_hello: ServerHelloPayload = open_json(
        &hello_key,
        &hello_s2c_aad(phone_id, &client_nonce, &resp.server_nonce),
        &resp.envelope,
    )
    .unwrap();
    let session_key = derive_session_key(
        pair_key,
        &server_hello.session_id,
        phone_id,
        desktop_id,
        &client_nonce,
        &resp.server_nonce,
    )
    .unwrap();
    (server_hello.session_id, session_key)
}

async fn call_rpc(
    client: &Client,
    base: &str,
    session_id: &str,
    session_key: &[u8; 32],
    seq: u64,
    req: RpcRequest,
) -> (RpcResponse, usize) {
    let envelope = seal_json(session_key, &rpc_c2s_aad(session_id, seq), &req).unwrap();
    let body = serde_json::to_vec(&RpcEnvelopeRequest {
        session_id: session_id.into(),
        seq,
        envelope,
    })
    .unwrap();
    let req_bytes = body.len();
    let raw = client
        .post(format!("{base}/vega-sync/v2/rpc"))
        .header("content-type", "application/json")
        .body(body)
        .send()
        .await
        .unwrap();
    let status = raw.status().as_u16();
    let resp_bytes = raw.bytes().await.unwrap();
    assert_eq!(status, 200, "unexpected status {status}: {}", String::from_utf8_lossy(&resp_bytes));
    let env: RpcEnvelopeResponse = serde_json::from_slice(&resp_bytes).unwrap();
    let decoded: RpcResponse = open_json(session_key, &rpc_s2c_aad(session_id, seq), &env.envelope).unwrap();
    (decoded, req_bytes + resp_bytes.len())
}

fn fill_pattern(buf: &mut [u8], chunk_index: usize) {
    let byte = ((chunk_index.wrapping_mul(37)) & 0xff) as u8;
    buf.fill(byte);
    let idx_bytes = (chunk_index as u64).to_le_bytes();
    buf[..8].copy_from_slice(&idx_bytes);
    let end = buf.len();
    buf[end - 8..end].copy_from_slice(&idx_bytes);
}

#[tokio::test]
#[ignore = "writes >8 GiB temporary files; run explicitly with --ignored --nocapture"]
async fn bench_10k_sync_and_4gib_resumable_pinned_tls() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("downloads");
    std::fs::create_dir_all(&root).unwrap();
    let db_path = dir.path().join("vega-sync.sqlite");
    let cert_path = dir.path().join("sync-lan-tls-cert.der");
    let src_path = dir.path().join("source_4gib.mp4");
    let dl_path = dir.path().join("downloaded_4gib.mp4");

    // 1. Seed 10,000 history + 10,000 progress rows in real on-disk SQLite.
    let seed_start = Instant::now();
    let store_raw = SyncStore::open(&db_path).expect("open sqlite");
    let base_ts = 1_700_000_000_000i64;
    let mut store_raw = store_raw;
    for i in 0..10_000i64 {
        store_raw
            .upsert_history(
                HistoryInput {
                    entry_key: format!("prov-a:/show/{i}"),
                    title_key: format!("prov-a:/show/{i}"),
                    playable_key: format!("prov-a:/ep/{i}"),
                    provider: "prov-a".into(),
                    link: format!("/show/{i}"),
                    title: format!("Bench Title {i}"),
                    poster: None,
                    background: None,
                    episode_title: Some(format!("Ep {i}")),
                    season_title: None,
                    episode_json: None,
                    media_type: Some("series".into()),
                    is_series: true,
                    playback_rate: None,
                    last_played_ms: base_ts + i,
                    visible: true,
                    progress_only: false,
                    version_hlc: None,
                },
                base_ts + i,
            )
            .unwrap();
        store_raw
            .upsert_progress(
                ProgressInput {
                    playable_key: format!("prov-a:/ep/{i}"),
                    title_key: format!("prov-a:/show/{i}"),
                    provider: Some("prov-a".into()),
                    position_ms: 120_000 + i,
                    duration_ms: Some(3_600_000),
                    completed: false,
                    session_id: Some(format!("s-{i}")),
                    session_started_hlc: None,
                    last_played_ms: base_ts + i,
                    version_hlc: None,
                },
                base_ts + i,
            )
            .unwrap();
    }
    let seed_ms = seed_start.elapsed().as_millis();
    println!("BENCH_10K_SEED_MS={seed_ms}");

    let store = Arc::new(std::sync::Mutex::new(store_raw));
    let vault = Arc::new(MemoryCredentialVault::new());
    let server = start_lan_sync_server(
        store.clone(),
        vault.clone(),
        LanSyncServerConfig {
            bind_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
            desktop_device_id: "desk-bench".into(),
            desktop_name: "Bench Desk".into(),
            endpoints_override: None,
            enabled_categories: Some(vec!["history".into(), "assets".into()]),
            discovery_port: None,
            clock_ms: None,
            on_remote_push: None,
            download_root: Some(root.clone()),
            min_free_space_bytes: 0,
            available_space_fn: Some(Arc::new(|_| Some(TOTAL_BYTES * 4))),
            on_file_received: None,
            tls_cert_path: Some(cert_path.clone()),
        },
    )
    .await
    .unwrap();
    let fp = server.tls_fingerprint().to_string();
    let base = format!("https://{}", server.local_addr());
    let client = pinned_client(&fp);
    let invite = server.create_pairing_invite(None).unwrap();
    let parsed = parse_pairing_uri(&invite.qr_uri).unwrap();
    let nonce = "n-bench";
    let proof = compute_pair_proof(&parsed.invite_secret, &parsed.invite_id, "phone-bench", nonce).unwrap();
    let req_resp: PairRequestResponse = client
        .post(format!("{base}/vega-sync/v2/pair/request"))
        .json(&PairRequestBody {
            invite_id: parsed.invite_id.clone(),
            phone_device_id: "phone-bench".into(),
            phone_name: "Bench Phone".into(),
            phone_nonce: nonce.into(),
            pair_proof: proof,
            requested_categories: vec!["history".into(), "assets".into()],
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    server
        .approve_pairing(&req_resp.request_id, Some(vec!["history".into(), "assets".into()]))
        .unwrap();
    let pair_key = derive_pair_key(
        &parsed.invite_secret,
        &parsed.desktop_device_id,
        "phone-bench",
        &parsed.invite_id,
        nonce,
    )
    .unwrap();
    let (mut session_id, mut session_key) = open_session(
        &client,
        &base,
        "desk-bench",
        "phone-bench",
        &pair_key,
        vec!["history".into(), "assets".into()],
    )
    .await;

    // 2. Pull full 10k snapshot + measure 1-edit incremental delta bytes.
    let snap_start = Instant::now();
    let mut seq = 1u64;
    let mut after_key: Option<String> = None;
    let mut snap_wire_bytes = 0usize;
    let mut snap_records = 0usize;
    let mut watermark;
    loop {
        let (resp, wb) = call_rpc(
            &client,
            &base,
            &session_id,
            &session_key,
            seq,
            RpcRequest::SnapshotPage {
                category: "history".into(),
                after_key: after_key.clone(),
                limit: Some(250),
                max_bytes: None,
            },
        )
        .await;
        seq += 1;
        snap_wire_bytes += wb;
        let RpcResponse::SnapshotPage { page } = resp else { panic!("expected SnapshotPage"); };
        watermark = page.watermark_seq;
        snap_records += page.items.len();
        if !page.has_more {
            break;
        }
        after_key = page.next_cursor;
    }
    let snap_ms = snap_start.elapsed().as_millis();
    println!("BENCH_10K_SNAPSHOT_RECORDS={snap_records} WIRE_BYTES={snap_wire_bytes} MS={snap_ms}");
    assert_eq!(snap_records, 20_000);

    {
        let mut g = store.lock().unwrap();
        g.upsert_progress(
            ProgressInput {
                playable_key: "prov-a:/ep/42".into(),
                title_key: "prov-a:/show/42".into(),
                provider: Some("prov-a".into()),
                position_ms: 999_000,
                duration_ms: Some(3_600_000),
                completed: false,
                session_id: Some("s-42-new".into()),
                session_started_hlc: None,
                last_played_ms: base_ts + 50_000,
                version_hlc: None,
            },
            base_ts + 50_000,
        )
        .unwrap();
    }
    let delta_start = Instant::now();
    let (delta_resp, delta_wire_bytes) = call_rpc(
        &client,
        &base,
        &session_id,
        &session_key,
        seq,
        RpcRequest::PullChanges {
            category: "history".into(),
            after_seq: watermark,
            limit: Some(250),
            max_bytes: None,
        },
    )
    .await;
    seq += 1;
    let delta_ms = delta_start.elapsed().as_millis();
    let RpcResponse::Changes { page: delta_page } = delta_resp else { panic!("expected Changes"); };
    assert_eq!(delta_page.changes.len(), 1);
    println!("BENCH_1_EDIT_DELTA_CHANGES={} WIRE_BYTES={delta_wire_bytes} MS={delta_ms}", delta_page.changes.len());

    // 3. Create 4 GiB + 16 MiB source file & compute SHA-256.
    let gen_start = Instant::now();
    let mut chunk = vec![0u8; CHUNK_BYTES];
    let mut whole_hasher = Context::new(&SHA256);
    {
        let mut f = File::create(&src_path).unwrap();
        for idx in 0..TOTAL_CHUNKS {
            fill_pattern(&mut chunk, idx);
            whole_hasher.update(&chunk);
            f.write_all(&chunk).unwrap();
        }
        f.flush().unwrap();
    }
    let src_digest = hex::encode(whole_hasher.finish().as_ref());
    println!("BENCH_4GIB_GEN_BYTES={TOTAL_BYTES} SHA256={src_digest} MS={}", gen_start.elapsed().as_millis());

    // 4. Upload 73%, restart server (verifying persisted TLS cert + SQLite ranges), resume remaining 27%.
    let asset = AssetInput {
        media_key: "vid:bench4gib".into(),
        asset_id: "bench4gib".into(),
        title: "Bench 4GiB".into(),
        show_name: Some("Bench".into()),
        episode_name: None,
        season_title: None,
        media_type: "movie".into(),
        is_subtitle: false,
        imdb_id: None,
        poster: None,
        background: None,
        synopsis: None,
        provider: None,
        info_url: None,
        source_link: None,
        suggested_file_name: Some("bench_4gib.mp4".into()),
        digest_sha256: Some(src_digest.clone()),
        total_bytes: TOTAL_BYTES as i64,
        variant: None,
        subtitle_parent_key: None,
        skip_json: None,
        completed_at_ms: base_ts,
        updated_at_ms: base_ts,
        version_hlc: None,
    };
    let (init_resp, _) = call_rpc(
        &client,
        &base,
        &session_id,
        &session_key,
        seq,
        RpcRequest::InitUpload {
            asset: asset.clone(),
            digest_sha256: src_digest.clone(),
            total_bytes: TOTAL_BYTES,
            suggested_file_name: "bench_4gib.mp4".into(),
            transfer_id: Some("up_bench_4gib".into()),
        },
    )
    .await;
    seq += 1;
    let RpcResponse::UploadSession { transfer_id, verified_bytes, .. } = init_resp else { panic!("expected UploadSession"); };
    assert_eq!(verified_bytes, 0);

    let up1_start = Instant::now();
    let mut src_file = File::open(&src_path).unwrap();
    for idx in 0..INTERRUPT_CHUNK {
        src_file.read_exact(&mut chunk).unwrap();
        let offset = (idx as u64) * (CHUNK_BYTES as u64);
        let chunk_sha = hex::encode(vega_sync_lan::sha256_bytes(&chunk));
        let frame = seal_binary_frame(
            &session_key,
            &file_c2s_aad(&session_id, seq, &transfer_id, offset, chunk.len(), &chunk_sha),
            &chunk,
        )
        .unwrap();
        let r = client
            .post(format!("{base}/vega-sync/v2/files/upload-chunk"))
            .header("content-type", "application/octet-stream")
            .header("x-vega-session-id", &session_id)
            .header("x-vega-seq", seq.to_string())
            .header("x-vega-transfer-id", &transfer_id)
            .header("x-vega-offset", offset.to_string())
            .header("x-vega-length", chunk.len().to_string())
            .header("x-vega-chunk-sha256", &chunk_sha)
            .body(frame)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 200);
        seq += 1;
    }
    let up1_secs = up1_start.elapsed().as_secs_f64();
    let up1_mb = (INTERRUPT_CHUNK * CHUNK_BYTES) as f64 / (1024.0 * 1024.0);
    println!("BENCH_UPLOAD_PART1_MB={up1_mb:.1} SECS={up1_secs:.2} MBPS={:.1}", up1_mb / up1_secs);

    // Simulate hard restart mid-transfer.
    server.shutdown().await;
    let server2 = start_lan_sync_server(
        store.clone(),
        vault.clone(),
        LanSyncServerConfig {
            bind_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
            desktop_device_id: "desk-bench".into(),
            desktop_name: "Bench Desk".into(),
            endpoints_override: None,
            enabled_categories: Some(vec!["history".into(), "assets".into()]),
            discovery_port: None,
            clock_ms: None,
            on_remote_push: None,
            download_root: Some(root.clone()),
            min_free_space_bytes: 0,
            available_space_fn: Some(Arc::new(|_| Some(TOTAL_BYTES * 4))),
            on_file_received: None,
            tls_cert_path: Some(cert_path),
        },
    )
    .await
    .unwrap();
    assert_eq!(server2.tls_fingerprint(), fp, "TLS fingerprint must persist across restart");
    let base2 = format!("https://{}", server2.local_addr());
    (session_id, session_key) = open_session(
        &client,
        &base2,
        "desk-bench",
        "phone-bench",
        &pair_key,
        vec!["history".into(), "assets".into()],
    )
    .await;
    seq = 1;

    let (resume_resp, _) = call_rpc(
        &client,
        &base2,
        &session_id,
        &session_key,
        seq,
        RpcRequest::InitUpload {
            asset,
            digest_sha256: src_digest.clone(),
            total_bytes: TOTAL_BYTES,
            suggested_file_name: "bench_4gib.mp4".into(),
            transfer_id: Some(transfer_id.clone()),
        },
    )
    .await;
    seq += 1;
    let RpcResponse::UploadSession { verified_bytes: resumed_bytes, .. } = resume_resp else { panic!("expected UploadSession"); };
    let expected_resumed = (INTERRUPT_CHUNK as u64) * (CHUNK_BYTES as u64);
    assert_eq!(resumed_bytes, expected_resumed, "verified chunks must be skipped across restart");
    println!("BENCH_UPLOAD_RESUMED_SKIPPED_BYTES={resumed_bytes}");

    let up2_start = Instant::now();
    src_file.seek(SeekFrom::Start(expected_resumed)).unwrap();
    for idx in INTERRUPT_CHUNK..TOTAL_CHUNKS {
        src_file.read_exact(&mut chunk).unwrap();
        let offset = (idx as u64) * (CHUNK_BYTES as u64);
        let chunk_sha = hex::encode(vega_sync_lan::sha256_bytes(&chunk));
        let frame = seal_binary_frame(
            &session_key,
            &file_c2s_aad(&session_id, seq, &transfer_id, offset, chunk.len(), &chunk_sha),
            &chunk,
        )
        .unwrap();
        let r = client
            .post(format!("{base2}/vega-sync/v2/files/upload-chunk"))
            .header("content-type", "application/octet-stream")
            .header("x-vega-session-id", &session_id)
            .header("x-vega-seq", seq.to_string())
            .header("x-vega-transfer-id", &transfer_id)
            .header("x-vega-offset", offset.to_string())
            .header("x-vega-length", chunk.len().to_string())
            .header("x-vega-chunk-sha256", &chunk_sha)
            .body(frame)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 200);
        seq += 1;
    }
    let up2_secs = up2_start.elapsed().as_secs_f64();
    let up2_mb = ((TOTAL_CHUNKS - INTERRUPT_CHUNK) * CHUNK_BYTES) as f64 / (1024.0 * 1024.0);
    println!("BENCH_UPLOAD_PART2_MB={up2_mb:.1} SECS={up2_secs:.2} MBPS={:.1}", up2_mb / up2_secs);

    let fin_start = Instant::now();
    let (fin_resp, _) = call_rpc(
        &client,
        &base2,
        &session_id,
        &session_key,
        seq,
        RpcRequest::FinalizeUpload { transfer_id },
    )
    .await;
    seq += 1;
    let RpcResponse::UploadFinalized { digest_sha256: fin_sha, total_bytes: fin_len, .. } = fin_resp else { panic!("expected UploadFinalized"); };
    assert_eq!(fin_sha, src_digest);
    assert_eq!(fin_len, TOTAL_BYTES);
    println!("BENCH_UPLOAD_FINALIZE_MS={}", fin_start.elapsed().as_millis());

    // 5. Mark asset shared and download back over pinned TLS with interrupt at 73% -> resume.
    {
        let mut g = store.lock().unwrap();
        let mut dev = g.get_device("phone-bench").unwrap().unwrap();
        dev.asset_share_mode = "all".into();
        g.upsert_device(vega_sync_store::DeviceInput {
            device_id: dev.device_id,
            display_name: dev.display_name,
            public_identity: dev.public_identity,
            pairing_state: dev.pairing_state,
            allowed_categories: dev.allowed_categories,
            last_contact_ms: dev.last_contact_ms,
            last_sync_ms: dev.last_sync_ms,
            asset_share_mode: "all".into(),
            created_at_ms: dev.created_at_ms,
        })
        .unwrap();
    }
    let dl_start = Instant::now();
    let mut dl_file = File::create(&dl_path).unwrap();
    let mut dl_hasher = Context::new(&SHA256);
    for idx in 0..TOTAL_CHUNKS {
        if idx == INTERRUPT_CHUNK {
            let (new_sid, new_skey) = open_session(
                &client,
                &base2,
                "desk-bench",
                "phone-bench",
                &pair_key,
                vec!["history".into(), "assets".into()],
            )
            .await;
            session_id = new_sid;
            session_key = new_skey;
            seq = 1;
        }
        let offset = (idx as u64) * (CHUNK_BYTES as u64);
        let env = seal_json(
            &session_key,
            &rpc_c2s_aad(&session_id, seq),
            &DownloadChunkRequest {
                media_key: "vid:bench4gib".into(),
                expected_digest_sha256: src_digest.clone(),
                offset,
                length: CHUNK_BYTES as u32,
            },
        )
        .unwrap();
        let body = serde_json::to_vec(&RpcEnvelopeRequest {
            session_id: session_id.clone(),
            seq,
            envelope: env,
        })
        .unwrap();
        let resp = client
            .post(format!("{base2}/vega-sync/v2/files/download-chunk"))
            .header("content-type", "application/json")
            .body(body)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 200);
        let chunk_sha = resp
            .headers()
            .get("x-vega-chunk-sha256")
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        let frame = resp.bytes().await.unwrap();
        let plaintext = open_binary_frame(
            &session_key,
            &file_s2c_aad(&session_id, seq, "vid:bench4gib", offset, CHUNK_BYTES, &chunk_sha),
            &frame,
        )
        .unwrap();
        assert_eq!(hex::encode(vega_sync_lan::sha256_bytes(&plaintext)), chunk_sha);
        dl_hasher.update(&plaintext);
        dl_file.write_all(&plaintext).unwrap();
        seq += 1;
    }
    dl_file.flush().unwrap();
    let dl_secs = dl_start.elapsed().as_secs_f64();
    let dl_digest = hex::encode(dl_hasher.finish().as_ref());
    assert_eq!(dl_digest, src_digest);
    let dl_mb = TOTAL_BYTES as f64 / (1024.0 * 1024.0);
    println!("BENCH_DOWNLOAD_TOTAL_MB={dl_mb:.1} SECS={dl_secs:.2} MBPS={:.1} DIGEST_OK=true", dl_mb / dl_secs);

    server2.shutdown().await;
    let _ = pair_and_open;
}
