use crate::inode::InodeId;
use std::collections::HashMap;

pub type WatcherId = u64;

static NEXT_WATCHER_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn allocate_watcher_id() -> WatcherId {
    NEXT_WATCHER_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WatchEventKind {
    Change,
    Rename,
}

#[derive(Debug, Clone)]
pub struct WatchEvent {
    pub kind: WatchEventKind,
    pub filename: String,
}

/// Callback type for file watchers. In WASM context, this will be a JS function.
/// For now, we store events and let the JS side poll or use callbacks.
pub type WatchCallback = Box<dyn Fn(WatchEvent)>;

struct WatcherEntry {
    #[allow(dead_code)]
    id: WatcherId,
    inode_id: InodeId,
    recursive: bool,
    callback: WatchCallback,
}

/// Manages file/directory watchers.
pub struct WatchRegistry {
    watchers: HashMap<WatcherId, WatcherEntry>,
    /// Map from inode to list of watcher IDs watching it.
    inode_watchers: HashMap<InodeId, Vec<WatcherId>>,
}

impl WatchRegistry {
    pub fn new() -> Self {
        Self {
            watchers: HashMap::new(),
            inode_watchers: HashMap::new(),
        }
    }

    pub fn add_watcher(
        &mut self,
        inode_id: InodeId,
        recursive: bool,
        callback: WatchCallback,
    ) -> WatcherId {
        let id = allocate_watcher_id();
        let entry = WatcherEntry {
            id,
            inode_id,
            recursive,
            callback,
        };
        self.watchers.insert(id, entry);
        self.inode_watchers
            .entry(inode_id)
            .or_default()
            .push(id);
        id
    }

    pub fn remove_watcher(&mut self, watcher_id: WatcherId) {
        if let Some(entry) = self.watchers.remove(&watcher_id) {
            if let Some(watcher_list) = self.inode_watchers.get_mut(&entry.inode_id) {
                watcher_list.retain(|&id| id != watcher_id);
                if watcher_list.is_empty() {
                    self.inode_watchers.remove(&entry.inode_id);
                }
            }
        }
    }

    /// Notify watchers for an inode about a change event.
    pub fn notify(&self, inode_id: InodeId, event: WatchEvent) {
        if let Some(watcher_ids) = self.inode_watchers.get(&inode_id) {
            for &wid in watcher_ids {
                if let Some(entry) = self.watchers.get(&wid) {
                    (entry.callback)(event.clone());
                }
            }
        }
    }

    /// Notify watchers for a parent directory (for recursive watchers).
    pub fn notify_parent(&self, parent_inode_id: InodeId, event: WatchEvent) {
        if let Some(watcher_ids) = self.inode_watchers.get(&parent_inode_id) {
            for &wid in watcher_ids {
                if let Some(entry) = self.watchers.get(&wid) {
                    if entry.recursive {
                        (entry.callback)(event.clone());
                    }
                }
            }
        }
    }
}
