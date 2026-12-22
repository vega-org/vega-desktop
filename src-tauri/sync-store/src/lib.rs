pub mod backup;
pub mod hlc;
pub mod migration;
pub mod mutations;
pub mod queries;
pub mod wire_privacy;
pub mod remote;
pub mod schema;
pub mod types;

use rusqlite::Connection;
use std::path::Path;

pub use hlc::{Hlc, HlcError, HlcState, MAX_CLOCK_DRIFT_MS};
pub use schema::SCHEMA_VERSION;
pub use types::*;

pub struct SyncStore {
    pub(crate) conn: Connection,
}

impl SyncStore {
    pub fn open(path: &Path) -> Result<Self, String> {
        let conn = schema::open_path(path)?;
        Ok(Self { conn })
    }

    pub fn open_in_memory() -> Result<Self, String> {
        let conn = schema::open_in_memory()?;
        Ok(Self { conn })
    }
}
