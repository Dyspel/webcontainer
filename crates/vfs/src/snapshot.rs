//! Copy-on-write snapshots of the whole filesystem.
//!
//! The VFS keeps its inodes in a persistent map of reference-counted inodes
//! whose file bytes are reference counted too (`pmap`, `inode`). So:
//!
//! - `snapshot()` clones the map: O(1) time and memory, nothing is copied.
//! - A write after a snapshot copies the inode it touches and the trie path
//!   to it (about log32(N) nodes of at most 32 pointers), never file bytes
//!   it does not replace. A snapshot therefore costs memory in proportion
//!   to what changed since it was taken.
//! - `restore()` puts an old map back: O(1), plus the diff it reports.
//! - `fork()` gives a second `Vfs` the same map: O(1); the two then diverge
//!   copy-on-write like a snapshot and the live tree do.
//! - `diff_since()` compares two maps, skipping every subtree they share,
//!   so it costs O(changes), not O(files).
//!
//! Dropping a snapshot releases whatever only it still referenced.

use crate::inode::{Inode, InodeId, InodeKind, ROOT_INODE};
use crate::ops::Vfs;
use crate::pmap::PMap;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::rc::Rc;

/// Deepest directory nesting a diff follows. Real trees are far shallower;
/// the bound only stops a detached directory cycle (a directory renamed
/// into its own subtree) from looping.
const MAX_DEPTH: usize = 4096;

/// A frozen version of the filesystem. Cloning it is O(1).
#[derive(Clone)]
pub struct VfsSnapshot {
    inodes: PMap<Rc<Inode>>,
}

impl VfsSnapshot {
    /// Number of inodes (files, directories, symlinks) in the snapshot.
    pub fn inode_count(&self) -> usize {
        self.inodes.len()
    }
}

/// Paths that differ between two versions of the tree, each list sorted.
///
/// `added`: exists only in the newer version. `deleted`: only in the older.
/// `modified`: in both, with different bytes, symlink target, kind or mode
/// (a timestamp alone is not a change). A directory that appears or goes
/// is listed together with everything under it.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct VfsDiff {
    pub added: Vec<String>,
    pub modified: Vec<String>,
    pub deleted: Vec<String>,
}

impl VfsDiff {
    pub fn is_empty(&self) -> bool {
        self.added.is_empty() && self.modified.is_empty() && self.deleted.is_empty()
    }

    /// Keep only paths at or under `prefix` (an absolute, normalized path).
    pub fn retain_under(&mut self, prefix: &str) {
        if prefix == "/" {
            return;
        }
        let under = |p: &String| {
            p == prefix || (p.starts_with(prefix) && p.as_bytes().get(prefix.len()) == Some(&b'/'))
        };
        self.added.retain(under);
        self.modified.retain(under);
        self.deleted.retain(under);
    }
}

impl Vfs {
    /// Freeze the current tree. O(1).
    pub fn snapshot(&self) -> VfsSnapshot {
        VfsSnapshot {
            inodes: self.inodes.clone(),
        }
    }

    /// Replace the tree with `snapshot`'s. Returns what this changed, seen
    /// from the tree as it was before the call (so `added` lists paths the
    /// restore brought back). O(1) plus the size of that diff.
    pub fn restore(&mut self, snapshot: &VfsSnapshot) -> VfsDiff {
        let changes = diff_trees(&self.inodes, &snapshot.inodes);
        self.inodes = snapshot.inodes.clone();
        changes
    }

    /// What changed since `snapshot` was taken.
    pub fn diff_since(&self, snapshot: &VfsSnapshot) -> VfsDiff {
        diff_trees(&snapshot.inodes, &self.inodes)
    }

    /// A new, independent filesystem holding `snapshot`'s tree. O(1).
    pub fn from_snapshot(snapshot: &VfsSnapshot) -> Vfs {
        Vfs::from_inodes(snapshot.inodes.clone())
    }

    /// A new, independent filesystem holding this tree. O(1); the two share
    /// everything until either writes. Watchers are not carried over.
    pub fn fork(&self) -> Vfs {
        Vfs::from_inodes(self.inodes.clone())
    }
}

/// One stored snapshot.
pub struct SnapshotEntry {
    pub id: u32,
    pub label: Option<String>,
    /// Milliseconds since the Unix epoch.
    pub created_at: f64,
    pub snapshot: VfsSnapshot,
}

/// Numbered snapshots of one filesystem. Ids are never reused, so a stale
/// id fails instead of naming a different snapshot. Deleting an entry
/// drops the only reference the store holds; memory nothing else shares is
/// freed then (WASM linear memory never shrinks, but the allocator reuses
/// it).
pub struct SnapshotStore {
    next_id: u32,
    entries: BTreeMap<u32, SnapshotEntry>,
}

impl Default for SnapshotStore {
    fn default() -> Self {
        Self::new()
    }
}

impl SnapshotStore {
    pub fn new() -> Self {
        SnapshotStore {
            next_id: 1,
            entries: BTreeMap::new(),
        }
    }

    /// Snapshot `vfs` and keep it. Returns the new id.
    pub fn take(&mut self, vfs: &Vfs, label: Option<String>, created_at: f64) -> u32 {
        let id = self.next_id;
        self.next_id += 1;
        self.entries.insert(
            id,
            SnapshotEntry {
                id,
                label,
                created_at,
                snapshot: vfs.snapshot(),
            },
        );
        id
    }

    pub fn get(&self, id: u32) -> Option<&SnapshotEntry> {
        self.entries.get(&id)
    }

    /// Forget a snapshot. False when there was none with that id.
    pub fn delete(&mut self, id: u32) -> bool {
        self.entries.remove(&id).is_some()
    }

    /// All snapshots, oldest first.
    pub fn list(&self) -> impl Iterator<Item = &SnapshotEntry> {
        self.entries.values()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

fn child_path(dir: &str, name: &str) -> String {
    if dir == "/" {
        format!("/{}", name)
    } else {
        format!("{}/{}", dir, name)
    }
}

fn real_entries(inode: &Inode) -> impl Iterator<Item = (&String, &InodeId)> {
    inode
        .as_directory()
        .into_iter()
        .flat_map(|d| d.entries.iter())
        .filter(|(name, _)| name.as_str() != "." && name.as_str() != "..")
}

/// Absolute paths of inodes in one version of the tree, found by walking
/// `parent` links up to the root and memoized per diff.
struct Paths<'a> {
    inodes: &'a PMap<Rc<Inode>>,
    cache: HashMap<InodeId, Option<String>>,
}

impl<'a> Paths<'a> {
    fn new(inodes: &'a PMap<Rc<Inode>>) -> Self {
        Paths {
            inodes,
            cache: HashMap::new(),
        }
    }

    fn path(&mut self, id: InodeId) -> Option<String> {
        self.path_at(id, 0)
    }

    fn path_at(&mut self, id: InodeId, depth: usize) -> Option<String> {
        if id == ROOT_INODE {
            return Some("/".to_string());
        }
        if depth > MAX_DEPTH {
            return None;
        }
        if let Some(known) = self.cache.get(&id) {
            return known.clone();
        }
        let inodes = self.inodes;
        let found = inodes.get(id).and_then(|inode| {
            let parent = inodes.get(inode.parent)?;
            let name = real_entries(parent)
                .find(|(_, child)| **child == id)
                .map(|(name, _)| name.clone())?;
            Some((inode.parent, name))
        });
        let result = match found {
            Some((parent, name)) => self
                .path_at(parent, depth + 1)
                .map(|dir| child_path(&dir, &name)),
            None => None,
        };
        self.cache.insert(id, result.clone());
        result
    }
}

/// Every path at or under `id` (reached as `path`), into `out`.
fn collect_subtree(
    inodes: &PMap<Rc<Inode>>,
    id: InodeId,
    path: String,
    out: &mut BTreeMap<String, InodeId>,
) {
    let mut stack = vec![(id, path, 0usize)];
    while let Some((id, path, depth)) = stack.pop() {
        if let Some(inode) = inodes.get(id) {
            if depth < MAX_DEPTH {
                for (name, child) in real_entries(inode) {
                    stack.push((*child, child_path(&path, name), depth + 1));
                }
            }
        }
        out.insert(path, id);
    }
}

/// Same bytes / target / kind and mode. Timestamps are not compared.
fn same_content(a: &Inode, b: &Inode) -> bool {
    if a.mode != b.mode {
        return false;
    }
    match (&a.kind, &b.kind) {
        (InodeKind::File(x), InodeKind::File(y)) => {
            Rc::ptr_eq(&x.contents, &y.contents) || x.contents == y.contents
        }
        (InodeKind::Symlink(x), InodeKind::Symlink(y)) => x == y,
        (InodeKind::Directory(_), InodeKind::Directory(_)) => true,
        _ => false,
    }
}

fn diff_trees(old: &PMap<Rc<Inode>>, new: &PMap<Rc<Inode>>) -> VfsDiff {
    if old.ptr_eq(new) {
        return VfsDiff::default();
    }
    // Inodes present in both versions whose node differs. Inodes present on
    // one side only were created or removed, which their parent directory's
    // entries also show; they are reported from there, with a path.
    let mut changed: Vec<(InodeId, Rc<Inode>, Rc<Inode>)> = Vec::new();
    old.diff(new, Rc::ptr_eq, |id, a, b| {
        if let (Some(a), Some(b)) = (a, b) {
            changed.push((id, Rc::clone(a), Rc::clone(b)));
        }
    });

    let mut old_paths = Paths::new(old);
    let mut new_paths = Paths::new(new);
    let mut added: BTreeMap<String, InodeId> = BTreeMap::new();
    let mut deleted: BTreeMap<String, InodeId> = BTreeMap::new();
    let mut modified: BTreeSet<String> = BTreeSet::new();

    for (id, a, b) in &changed {
        match (a.as_directory(), b.as_directory()) {
            (Some(da), Some(db)) => {
                if let Some(dir) = old_paths.path(*id) {
                    for (name, child) in real_entries(a) {
                        if db.entries.get(name) != Some(child) {
                            collect_subtree(old, *child, child_path(&dir, name), &mut deleted);
                        }
                    }
                }
                if let Some(dir) = new_paths.path(*id) {
                    for (name, child) in real_entries(b) {
                        if da.entries.get(name) != Some(child) {
                            collect_subtree(new, *child, child_path(&dir, name), &mut added);
                        }
                    }
                    if a.mode != b.mode {
                        modified.insert(dir);
                    }
                }
            }
            _ => {
                if !same_content(a, b) {
                    if let Some(path) = new_paths.path(*id) {
                        modified.insert(path);
                    }
                }
            }
        }
    }

    // A path both gone and back was replaced (removed and written again,
    // or renamed onto). It is a change only if what is there now differs.
    let replaced: Vec<String> = added
        .keys()
        .filter(|p| deleted.contains_key(*p))
        .cloned()
        .collect();
    for path in replaced {
        let (Some(new_id), Some(old_id)) = (added.remove(&path), deleted.remove(&path)) else {
            continue;
        };
        let differs = match (old.get(old_id), new.get(new_id)) {
            (Some(a), Some(b)) => !same_content(a, b),
            _ => true,
        };
        if differs {
            modified.insert(path);
        }
    }
    // Something renamed into place is reported as added there, not also as
    // modified.
    modified.retain(|p| !added.contains_key(p));

    VfsDiff {
        added: added.into_keys().collect(),
        modified: modified.into_iter().collect(),
        deleted: deleted.into_keys().collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vfs() -> Vfs {
        let mut v = Vfs::new();
        v.mkdir("/p/src", true).unwrap();
        v.write_file("/p/src/a.js", b"a".to_vec()).unwrap();
        v.write_file("/p/src/b.js", b"b".to_vec()).unwrap();
        v.mkdir("/p/node_modules/x", true).unwrap();
        v.write_file("/p/node_modules/x/index.js", b"x".to_vec())
            .unwrap();
        v
    }

    fn strs(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn restore_brings_back_the_tree_and_reports_the_changes() {
        let mut v = vfs();
        let snap = v.snapshot();
        v.write_file("/p/src/a.js", b"changed".to_vec()).unwrap();
        v.rm("/p/src/b.js", false).unwrap();
        v.write_file("/p/src/c.js", b"new".to_vec()).unwrap();
        v.rm("/p/node_modules", true).unwrap();

        let since = v.diff_since(&snap);
        assert_eq!(since.added, strs(&["/p/src/c.js"]));
        assert_eq!(since.modified, strs(&["/p/src/a.js"]));
        assert_eq!(
            since.deleted,
            strs(&[
                "/p/node_modules",
                "/p/node_modules/x",
                "/p/node_modules/x/index.js",
                "/p/src/b.js"
            ])
        );

        let applied = v.restore(&snap);
        // Seen from before the restore: the mirror image.
        assert_eq!(applied.added, since.deleted);
        assert_eq!(applied.deleted, since.added);
        assert_eq!(applied.modified, since.modified);

        assert_eq!(v.read_file("/p/src/a.js").unwrap(), b"a");
        assert_eq!(v.read_file("/p/src/b.js").unwrap(), b"b");
        assert!(!v.exists("/p/src/c.js"));
        assert_eq!(v.read_file("/p/node_modules/x/index.js").unwrap(), b"x");
        assert!(v.diff_since(&snap).is_empty());
    }

    #[test]
    fn a_snapshot_is_unaffected_by_later_writes() {
        let mut v = vfs();
        let snap = v.snapshot();
        v.write_file("/p/src/a.js", b"changed".to_vec()).unwrap();
        v.chmod("/p/src/b.js", 0o755).unwrap();
        v.rename("/p/src/b.js", "/p/b.js").unwrap();
        let mut back = Vfs::from_snapshot(&snap);
        assert_eq!(back.read_file("/p/src/a.js").unwrap(), b"a");
        assert_eq!(back.read_file("/p/src/b.js").unwrap(), b"b");
        assert_eq!(
            back.get_inode(back.resolve_path("/p/src/b.js").unwrap())
                .unwrap()
                .mode,
            0o644
        );
        // A fork writes without touching its origin.
        back.write_file("/p/src/a.js", b"fork".to_vec()).unwrap();
        assert_eq!(v.read_file("/p/src/a.js").unwrap(), b"changed");
    }

    #[test]
    fn unchanged_bytes_and_timestamps_are_not_changes() {
        let mut v = vfs();
        let snap = v.snapshot();
        v.write_file("/p/src/a.js", b"a".to_vec()).unwrap();
        v.set_mtime("/p/src/b.js", 1.0).unwrap();
        // Removed and written again with the same bytes: no change either.
        v.rm("/p/node_modules/x/index.js", false).unwrap();
        v.write_file("/p/node_modules/x/index.js", b"x".to_vec())
            .unwrap();
        assert!(v.diff_since(&snap).is_empty(), "{:?}", v.diff_since(&snap));
        v.chmod("/p/src/a.js", 0o600).unwrap();
        assert_eq!(v.diff_since(&snap).modified, strs(&["/p/src/a.js"]));
    }

    #[test]
    fn renames_show_as_a_delete_and_an_add() {
        let mut v = vfs();
        let snap = v.snapshot();
        v.rename("/p/src", "/p/lib").unwrap();
        let d = v.diff_since(&snap);
        assert_eq!(d.added, strs(&["/p/lib", "/p/lib/a.js", "/p/lib/b.js"]));
        assert_eq!(d.deleted, strs(&["/p/src", "/p/src/a.js", "/p/src/b.js"]));
        assert!(d.modified.is_empty());
    }

    #[test]
    fn symlinks_and_retain_under() {
        let mut v = vfs();
        v.symlink("/p/src/a.js", "/p/link").unwrap();
        let snap = v.snapshot();
        v.rm("/p/link", false).unwrap();
        v.symlink("/p/src/b.js", "/p/link").unwrap();
        v.write_file("/tmp-file", b"t".to_vec()).unwrap();
        let mut d = v.diff_since(&snap);
        assert_eq!(d.modified, strs(&["/p/link"]));
        assert_eq!(d.added, strs(&["/tmp-file"]));
        d.retain_under("/p");
        assert!(d.added.is_empty());
        assert_eq!(d.modified, strs(&["/p/link"]));
    }

    #[test]
    fn the_store_numbers_lists_and_forgets_snapshots() {
        let mut v = vfs();
        let mut store = SnapshotStore::new();
        let a = store.take(&v, Some("clean".into()), 1.0);
        v.write_file("/p/src/a.js", b"2".to_vec()).unwrap();
        let b = store.take(&v, None, 2.0);
        assert_eq!((a, b), (1, 2));
        let ids: Vec<u32> = store.list().map(|e| e.id).collect();
        assert_eq!(ids, vec![1, 2]);
        assert_eq!(store.get(1).unwrap().label.as_deref(), Some("clean"));
        assert!(store.delete(1));
        assert!(!store.delete(1));
        assert!(store.get(1).is_none());
        // Ids are not reused.
        assert_eq!(store.take(&v, None, 3.0), 3);
        assert_eq!(store.len(), 2);
        v.restore(&store.get(2).unwrap().snapshot.clone());
        assert_eq!(v.read_file("/p/src/a.js").unwrap(), b"2");
    }

    #[test]
    fn snapshot_memory_is_proportional_to_the_changes() {
        let mut v = Vfs::new();
        v.mkdir("/nm", false).unwrap();
        for d in 0..100 {
            let dir = format!("/nm/pkg{}", d);
            v.mkdir(&dir, false).unwrap();
            for f in 0..100 {
                v.write_file(&format!("{}/f{}.js", dir, f), vec![b'x'; 1000])
                    .unwrap();
            }
        }
        let snap = v.snapshot();
        let shared = |v: &Vfs| {
            v.inodes
                .iter()
                .filter(|(id, inode)| {
                    snap.inodes
                        .get(*id)
                        .is_some_and(|old| Rc::ptr_eq(old, inode))
                })
                .count()
        };
        assert_eq!(shared(&v), v.inode_count());
        v.write_file("/nm/pkg5/f5.js", b"y".to_vec()).unwrap();
        // One inode copied; the other 10 101 still shared with the snapshot.
        assert_eq!(shared(&v), v.inode_count() - 1);
        // And the bytes of an inode copied for a metadata change are shared.
        v.chmod("/nm/pkg6/f6.js", 0o600).unwrap();
        let id = v.resolve_path("/nm/pkg6/f6.js").unwrap();
        let (now, then) = (v.inodes.get(id).unwrap(), snap.inodes.get(id).unwrap());
        assert!(!Rc::ptr_eq(now, then));
        assert!(Rc::ptr_eq(
            &now.as_file().unwrap().contents,
            &then.as_file().unwrap().contents
        ));
        drop(snap);
    }
}
