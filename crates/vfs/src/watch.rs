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
#[derive(Default)]
pub struct WatchRegistry {
    watchers: HashMap<WatcherId, WatcherEntry>,
    /// Map from inode to list of watcher IDs watching it.
    inode_watchers: HashMap<InodeId, Vec<WatcherId>>,
}

impl WatchRegistry {
    pub fn new() -> Self {
        Self::default()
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
        self.inode_watchers.entry(inode_id).or_default().push(id);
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

    /// Number of active watchers.
    pub fn count(&self) -> usize {
        self.watchers.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::rc::Rc;

    #[test]
    fn test_add_and_remove_watcher() {
        let mut registry = WatchRegistry::new();
        let id = registry.add_watcher(1, false, Box::new(|_| {}));
        assert_eq!(registry.count(), 1);
        registry.remove_watcher(id);
        assert_eq!(registry.count(), 0);
    }

    #[test]
    fn test_notify_fires_callback() {
        let mut registry = WatchRegistry::new();
        let events = Rc::new(RefCell::new(Vec::new()));
        let events_clone = events.clone();
        registry.add_watcher(
            1,
            false,
            Box::new(move |e| {
                events_clone.borrow_mut().push(e);
            }),
        );

        registry.notify(
            1,
            WatchEvent {
                kind: WatchEventKind::Change,
                filename: "test.txt".into(),
            },
        );

        let captured = events.borrow();
        assert_eq!(captured.len(), 1);
        assert_eq!(captured[0].kind, WatchEventKind::Change);
        assert_eq!(captured[0].filename, "test.txt");
    }

    #[test]
    fn test_notify_wrong_inode_no_callback() {
        let mut registry = WatchRegistry::new();
        let events = Rc::new(RefCell::new(Vec::new()));
        let events_clone = events.clone();
        registry.add_watcher(
            1,
            false,
            Box::new(move |e| {
                events_clone.borrow_mut().push(e);
            }),
        );

        registry.notify(
            2,
            WatchEvent {
                kind: WatchEventKind::Change,
                filename: "other.txt".into(),
            },
        );

        assert_eq!(events.borrow().len(), 0);
    }

    #[test]
    fn test_notify_parent_recursive_only() {
        let mut registry = WatchRegistry::new();
        let recursive_events = Rc::new(RefCell::new(Vec::new()));
        let non_recursive_events = Rc::new(RefCell::new(Vec::new()));

        let r = recursive_events.clone();
        registry.add_watcher(
            1,
            true,
            Box::new(move |e| {
                r.borrow_mut().push(e);
            }),
        );

        let nr = non_recursive_events.clone();
        registry.add_watcher(
            1,
            false,
            Box::new(move |e| {
                nr.borrow_mut().push(e);
            }),
        );

        registry.notify_parent(
            1,
            WatchEvent {
                kind: WatchEventKind::Rename,
                filename: "child.txt".into(),
            },
        );

        assert_eq!(recursive_events.borrow().len(), 1);
        assert_eq!(non_recursive_events.borrow().len(), 0);
    }

    #[test]
    fn test_remove_nonexistent_watcher() {
        let mut registry = WatchRegistry::new();
        registry.remove_watcher(999); // should not panic
    }

    #[test]
    fn test_multiple_watchers_on_same_inode() {
        let mut registry = WatchRegistry::new();
        let count = Rc::new(RefCell::new(0));

        let c1 = count.clone();
        registry.add_watcher(
            1,
            false,
            Box::new(move |_| {
                *c1.borrow_mut() += 1;
            }),
        );
        let c2 = count.clone();
        registry.add_watcher(
            1,
            false,
            Box::new(move |_| {
                *c2.borrow_mut() += 1;
            }),
        );

        registry.notify(
            1,
            WatchEvent {
                kind: WatchEventKind::Change,
                filename: "f.txt".into(),
            },
        );

        assert_eq!(*count.borrow(), 2);
    }
}
