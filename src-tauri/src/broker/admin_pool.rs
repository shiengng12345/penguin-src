//! Per-connection Admin REST concurrency budget (spec §6.1: "Bounded
//! concurrency is enforced in Rust (4 in-flight Admin requests per
//! connection)"). The webview's polling slots (`src/lib/broker-polling.ts`)
//! bound IPC calls; one IPC call can issue several HTTP requests, so the real
//! bound must live where the HTTP requests are made. One semaphore per
//! connection id for the process lifetime; Phase 2's message read shares it.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use tokio::sync::Semaphore;

pub const ADMIN_MAX_IN_FLIGHT_PER_CONNECTION: usize = 4;

fn pools() -> &'static Mutex<HashMap<String, Arc<Semaphore>>> {
    static POOLS: OnceLock<Mutex<HashMap<String, Arc<Semaphore>>>> = OnceLock::new();
    POOLS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn connection_admin_pool(connection_id: &str) -> Arc<Semaphore> {
    let mut map = pools()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    map.entry(connection_id.to_string())
        .or_insert_with(|| Arc::new(Semaphore::new(ADMIN_MAX_IN_FLIGHT_PER_CONNECTION)))
        .clone()
}
