use std::collections::HashMap;
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};

pub type InodeId = u64;

/// Root inode is always ID 1
pub const ROOT_INODE: InodeId = 1;

static NEXT_INODE_ID: AtomicU64 = AtomicU64::new(2);

pub fn allocate_inode_id() -> InodeId {
    NEXT_INODE_ID.fetch_add(1, Ordering::Relaxed)
}

#[derive(Debug, Clone)]
pub enum InodeKind {
    File(FileData),
    Directory(DirectoryData),
    Symlink(String),
}

/// A file's bytes. Reference counted so that copying the inode (which a
/// write to a snapshotted file does, see `pmap`) never copies the bytes:
/// a snapshot and the live tree share the contents until one of them
/// replaces them.
#[derive(Debug, Clone)]
pub struct FileData {
    pub contents: Rc<Vec<u8>>,
}

#[derive(Debug, Clone)]
pub struct DirectoryData {
    pub entries: HashMap<String, InodeId>,
    pub parent: InodeId,
}

#[derive(Debug, Clone)]
pub struct Inode {
    pub id: InodeId,
    /// The directory holding this inode (the root holds itself). Kept for
    /// every kind so a snapshot diff can name a changed file without
    /// walking the whole tree.
    pub parent: InodeId,
    pub kind: InodeKind,
    pub mode: u32,
    pub size: u64,
    pub created_at: f64,
    pub modified_at: f64,
    pub accessed_at: f64,
    pub nlink: u32,
    /// Extended attributes (POSIX xattrs). Key/value pairs the
    /// filesystem stores alongside the inode. Used by tools that
    /// need to attach metadata that doesn't fit POSIX mode bits
    /// (e.g. SELinux contexts, macOS Finder flags, content-type
    /// hints). The map starts empty; persistence layer's
    /// tree_export carries it through alongside mode + mtime when
    /// non-empty.
    pub xattrs: HashMap<String, Vec<u8>>,
}

impl Inode {
    pub fn new_file(id: InodeId, parent: InodeId, contents: Vec<u8>, now: f64) -> Self {
        let size = contents.len() as u64;
        Self {
            id,
            parent,
            kind: InodeKind::File(FileData {
                contents: Rc::new(contents),
            }),
            mode: 0o644,
            size,
            created_at: now,
            modified_at: now,
            accessed_at: now,
            nlink: 1,
            xattrs: HashMap::new(),
        }
    }

    pub fn new_directory(id: InodeId, parent: InodeId, now: f64) -> Self {
        let mut entries = HashMap::new();
        entries.insert(".".to_string(), id);
        entries.insert("..".to_string(), parent);
        Self {
            id,
            parent,
            kind: InodeKind::Directory(DirectoryData { entries, parent }),
            mode: 0o755,
            size: 0,
            created_at: now,
            modified_at: now,
            accessed_at: now,
            nlink: 2,
            xattrs: HashMap::new(),
        }
    }

    pub fn new_symlink(id: InodeId, parent: InodeId, target: String, now: f64) -> Self {
        let size = target.len() as u64;
        Self {
            id,
            parent,
            kind: InodeKind::Symlink(target),
            mode: 0o777,
            size,
            created_at: now,
            modified_at: now,
            accessed_at: now,
            nlink: 1,
            xattrs: HashMap::new(),
        }
    }

    pub fn is_file(&self) -> bool {
        matches!(self.kind, InodeKind::File(_))
    }

    pub fn is_directory(&self) -> bool {
        matches!(self.kind, InodeKind::Directory(_))
    }

    pub fn is_symlink(&self) -> bool {
        matches!(self.kind, InodeKind::Symlink(_))
    }

    pub fn as_file(&self) -> Option<&FileData> {
        match &self.kind {
            InodeKind::File(data) => Some(data),
            _ => None,
        }
    }

    pub fn as_file_mut(&mut self) -> Option<&mut FileData> {
        match &mut self.kind {
            InodeKind::File(data) => Some(data),
            _ => None,
        }
    }

    pub fn as_directory(&self) -> Option<&DirectoryData> {
        match &self.kind {
            InodeKind::Directory(data) => Some(data),
            _ => None,
        }
    }

    pub fn as_directory_mut(&mut self) -> Option<&mut DirectoryData> {
        match &mut self.kind {
            InodeKind::Directory(data) => Some(data),
            _ => None,
        }
    }

    pub fn as_symlink(&self) -> Option<&str> {
        match &self.kind {
            InodeKind::Symlink(target) => Some(target),
            _ => None,
        }
    }
}
