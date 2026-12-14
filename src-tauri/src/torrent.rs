use axum::serve::Listener;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

use librqbit::api::Api;
use librqbit::http_api::{HttpApi, HttpApiOptions};
use librqbit::{Session, SessionOptions};

struct TorrentRuntime {
    session: Arc<Session>,
    api_port: u16,
    disable_upload: bool,
    http_task: JoinHandle<()>,
}

struct TorrentManagerInner {
    enabled: bool,
    disable_upload: bool,
    cleaned_once: bool,
    runtime: Option<TorrentRuntime>,
}

pub struct TorrentManager {
    download_dir: PathBuf,
    inner: Mutex<TorrentManagerInner>,
}

impl TorrentManager {
    pub fn new(download_dir: PathBuf) -> Self {
        Self {
            download_dir,
            inner: Mutex::new(TorrentManagerInner {
                enabled: false,
                disable_upload: false,
                cleaned_once: false,
                runtime: None,
            }),
        }
    }

    async fn start_runtime(
        download_dir: &PathBuf,
        cleaned_once: &mut bool,
        disable_upload: bool,
    ) -> anyhow::Result<TorrentRuntime> {
        if !*cleaned_once {
            // Automatically clean up download_dir once to clear orphaned torrents from crashes.
            let _ = std::fs::remove_dir_all(download_dir);
            *cleaned_once = true;
        }
        std::fs::create_dir_all(download_dir)?;

        // CORS_ALLOW_REGEXP is configured at process startup in lib.rs::run() before spawning threads.
        let session_opts = SessionOptions {
            disable_upload,
            ..Default::default()
        };
        let session = Session::new_with_opts(download_dir.clone(), session_opts).await?;
        let api = Api::new(session.clone(), None, None);

        let opts = HttpApiOptions {
            read_only: false,
            basic_auth: None,
            allow_create: true,
        };
        let http_api = HttpApi::new(api, Some(opts));

        let dual_listener = librqbit_dualstack_sockets::socket::MaybeDualstackSocket::<
            tokio::net::TcpListener,
        >::bind_tcp("127.0.0.1:0".parse()?, Default::default())?;
        let api_port = dual_listener.local_addr()?.0.port();

        let http_task = tokio::spawn(async move {
            if let Err(e) = http_api.make_http_api_and_run(dual_listener, None).await {
                vlog_warn!("librqbit http api error: {}", e);
            }
        });

        Ok(TorrentRuntime {
            session,
            api_port,
            disable_upload,
            http_task,
        })
    }

    async fn stop_runtime(runtime: TorrentRuntime) {
        runtime.http_task.abort();
        runtime.session.stop().await;
    }

    pub async fn configure(
        &self,
        enabled: bool,
        disable_upload: bool,
    ) -> Result<Option<u16>, String> {
        let mut inner = self.inner.lock().await;
        inner.enabled = enabled;
        inner.disable_upload = disable_upload;

        if !enabled {
            if let Some(runtime) = inner.runtime.take() {
                Self::stop_runtime(runtime).await;
            }
            return Ok(None);
        }

        if let Some(ref runtime) = inner.runtime {
            if runtime.disable_upload == disable_upload {
                return Ok(Some(runtime.api_port));
            }
        }

        if let Some(runtime) = inner.runtime.take() {
            Self::stop_runtime(runtime).await;
        }

        let runtime = Self::start_runtime(
            &self.download_dir,
            &mut inner.cleaned_once,
            disable_upload,
        )
        .await
        .map_err(|e| format!("Failed to start torrent engine: {}", e))?;
        let port = runtime.api_port;
        inner.runtime = Some(runtime);
        Ok(Some(port))
    }

    pub async fn get_api_port(&self) -> Result<u16, String> {
        let mut inner = self.inner.lock().await;
        if !inner.enabled {
            return Err("Torrenting is disabled in Settings".to_string());
        }
        if let Some(ref runtime) = inner.runtime {
            return Ok(runtime.api_port);
        }
        let disable_upload = inner.disable_upload;
        let runtime = Self::start_runtime(
            &self.download_dir,
            &mut inner.cleaned_once,
            disable_upload,
        )
        .await
        .map_err(|e| format!("Failed to start torrent engine: {}", e))?;
        let port = runtime.api_port;
        inner.runtime = Some(runtime);
        Ok(port)
    }

    pub async fn shutdown(&self) {
        let mut inner = self.inner.lock().await;
        if let Some(runtime) = inner.runtime.take() {
            Self::stop_runtime(runtime).await;
        }
    }
}
