use serde::Serialize;
use socket2::{Domain, Protocol, Socket, Type};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use tokio::net::UdpSocket;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use crate::protocol::PROTOCOL_VERSION;

pub const DISCOVERY_DEFAULT_PORT: u16 = 47833;
pub const DISCOVERY_PROBE_MAGIC: &[u8] = b"VEGA_SYNC_DISCOVER_V2";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DiscoveryReply {
    service: &'static str,
    protocol_version: u32,
}

pub fn is_private_lan_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, _, _] = v4.octets();
            v4.is_loopback()
                || a == 10
                || (a == 172 && (16..=31).contains(&b))
                || (a == 192 && b == 168)
                || (a == 169 && b == 254)
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_private_lan_ip(IpAddr::V4(mapped));
            }
            let seg0 = v6.segments()[0];
            v6.is_loopback()
                || (seg0 & 0xfe00) == 0xfc00
                || (seg0 & 0xffc0) == 0xfe80
        }
    }
}

pub struct DiscoveryResponder {
    shutdown_tx: Option<oneshot::Sender<()>>,
    handle: Option<JoinHandle<()>>,
}

impl DiscoveryResponder {
    pub fn start(
        port: u16,
        _device_id: String,
        _display_name: String,
        _endpoints_fn: Arc<dyn Fn() -> Vec<String> + Send + Sync>,
        _tls_fingerprint: Option<String>,
    ) -> Result<Self, String> {
        let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))
            .map_err(|e| format!("Failed creating discovery socket: {e}"))?;
        let _ = socket.set_reuse_address(true);
        let _ = socket.set_nonblocking(true);
        let addr = SocketAddr::from((Ipv4Addr::UNSPECIFIED, port));
        socket
            .bind(&addr.into())
            .map_err(|e| format!("Failed binding discovery socket on port {port}: {e}"))?;
        let std_sock: std::net::UdpSocket = socket.into();
        let udp = UdpSocket::from_std(std_sock)
            .map_err(|e| format!("Failed registering discovery socket: {e}"))?;

        let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
        let handle = tokio::spawn(async move {
            let mut buf = [0u8; 256];
            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => break,
                    res = udp.recv_from(&mut buf) => {
                        let Ok((len, peer)) = res else { continue; };
                        if !is_private_lan_ip(peer.ip()) {
                            continue;
                        }
                        if &buf[..len] != DISCOVERY_PROBE_MAGIC {
                            continue;
                        }
                        // Pre-pair discovery reveals only service ID and protocol version.
                        let reply = DiscoveryReply {
                            service: "vega-sync-v2",
                            protocol_version: PROTOCOL_VERSION,
                        };
                        if let Ok(bytes) = serde_json::to_vec(&reply) {
                            let _ = udp.send_to(&bytes, peer).await;
                        }
                    }
                }
            }
        });

        Ok(Self {
            shutdown_tx: Some(shutdown_tx),
            handle: Some(handle),
        })
    }

    pub async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = self.handle.take() {
            let _ = handle.await;
        }
    }
}
