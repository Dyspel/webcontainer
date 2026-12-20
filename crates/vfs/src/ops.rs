use crate::dir_entry::DirEntry;
use crate::error::VfsError;
use crate::inode::{allocate_inode_id, Inode, InodeId, InodeKind, ROOT_INODE};
use crate::path;
use crate::pmap::PMap;
use crate::watch::{WatchCallback, WatchEvent, WatchEventKind, WatchRegistry, WatcherId};
use std::rc::Rc;

const MAX_SYMLINK_FOLLOWS: u32 = 40;

/// VFS statistics.
#[derive(Debug, Default)]
pub struct VfsStats {
    pub total_files: u64,
    pub total_dirs: u64,
    pub total_size: u64,
    pub total_inodes: u64,
}

/// The main virtual filesystem.
pub struct Vfs {
    /// Every inode, keyed by id. A persistent map of shared inodes: cloning
    /// it is O(1), which is all a snapshot is (see `snapshot.rs`).
    pub(crate) inodes: PMap<Rc<Inode>>,
    watchers: WatchRegistry,
}

/// Mutable access to one inode, copying it first if a snapshot still
/// shares it. A free function so callers can hold `self.watchers` too.
pub(crate) fn mut_inode(inodes: &mut PMap<Rc<Inode>>, id: InodeId) -> Option<&mut Inode> {
    inodes.get_mut(id).map(Rc::make_mut)
}

impl Vfs {
    /// Create a new VFS with a root directory.
    pub fn new() -> Self {
        let now = Self::now();
        let root = Inode::new_directory(ROOT_INODE, ROOT_INODE, now);
        let mut inodes = PMap::new();
        inodes.insert(ROOT_INODE, Rc::new(root));
        Self {
            inodes,
            watchers: WatchRegistry::new(),
        }
    }

    /// A VFS over an existing inode map (a snapshot's, or another VFS's).
    pub(crate) fn from_inodes(inodes: PMap<Rc<Inode>>) -> Self {
        Self {
            inodes,
            watchers: WatchRegistry::new(),
        }
    }

    fn now() -> f64 {
        #[cfg(target_arch = "wasm32")]
        {
            js_sys::Date::now()
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            use std::time::{SystemTime, UNIX_EPOCH};
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as f64)
                .unwrap_or(0.0)
        }
    }

    /// Resolve a path to an inode ID, following symlinks.
    pub fn resolve_path(&self, path: &str) -> Result<InodeId, VfsError> {
        let mut visited: std::collections::HashSet<InodeId> = std::collections::HashSet::new();
        self.resolve_path_inner(path, MAX_SYMLINK_FOLLOWS, &mut visited)
    }

    fn resolve_path_inner(
        &self,
        path: &str,
        symlink_budget: u32,
        visited: &mut std::collections::HashSet<InodeId>,
    ) -> Result<InodeId, VfsError> {
        let normalized = path::normalize(path);
        if normalized == "/" {
            return Ok(ROOT_INODE);
        }

        let components: Vec<&str> = normalized.split('/').filter(|c| !c.is_empty()).collect();

        let mut current = ROOT_INODE;

        for (i, component) in components.iter().enumerate() {
            let inode = self
                .inodes
                .get(current)
                .ok_or_else(|| VfsError::not_found("stat", &normalized))?;

            match &inode.kind {
                InodeKind::Directory(dir) => {
                    current = *dir.entries.get(*component).ok_or_else(|| {
                        let partial: String = format!("/{}", components[..=i].join("/"));
                        VfsError::not_found("stat", partial)
                    })?;

                    // Check if the resolved inode is a symlink
                    if let Some(target_inode) = self.inodes.get(current) {
                        if let InodeKind::Symlink(target) = &target_inode.kind {
                            if !visited.insert(current) {
                                // We've already dereferenced this exact link on
                                // the current resolution — a cycle. POSIX says
                                // ELOOP on detection, not after budget.
                                return Err(VfsError::symlink_loop("stat", &normalized));
                            }
                            if symlink_budget == 0 {
                                return Err(VfsError::symlink_loop("stat", &normalized));
                            }
                            let resolved_target = if path::is_absolute(target) {
                                target.clone()
                            } else {
                                let parent_path = format!("/{}", components[..i].join("/"));
                                path::join(&parent_path, target)
                            };
                            // Append remaining components
                            let remaining: String = if i + 1 < components.len() {
                                format!("/{}", components[i + 1..].join("/"))
                            } else {
                                String::new()
                            };
                            let full_path = format!("{}{}", resolved_target, remaining);
                            return self.resolve_path_inner(
                                &full_path,
                                symlink_budget - 1,
                                visited,
                            );
                        }
                    }
                }
                InodeKind::Symlink(target) => {
                    if !visited.insert(current) {
                        return Err(VfsError::symlink_loop("stat", &normalized));
                    }
                    if symlink_budget == 0 {
                        return Err(VfsError::symlink_loop("stat", &normalized));
                    }
                    let resolved_target = if path::is_absolute(target) {
                        target.clone()
                    } else {
                        let parent_path = format!("/{}", components[..i].join("/"));
                        path::join(&parent_path, target)
                    };
                    let remaining: String = if i < components.len() {
                        format!("/{}", components[i..].join("/"))
                    } else {
                        String::new()
                    };
                    let full_path = format!("{}{}", resolved_target, remaining);
                    return self.resolve_path_inner(&full_path, symlink_budget - 1, visited);
                }
                InodeKind::File(_) => {
                    if i < components.len() - 1 {
                        let partial: String = format!("/{}", components[..=i].join("/"));
                        return Err(VfsError::not_directory("stat", partial));
                    }
                }
            }
        }

        Ok(current)
    }

    /// Resolve a path to its parent directory inode ID and the child name.
    fn resolve_parent(&self, path: &str) -> Result<(InodeId, String), VfsError> {
        let normalized = path::normalize(path);
        let (parent_path, name) = path::split(&normalized);
        if name.is_empty() {
            return Err(VfsError::InvalidArgument {
                op: "resolve".into(),
                path: normalized,
            });
        }
        let parent_id = self.resolve_path(parent_path)?;
        Ok((parent_id, name.to_string()))
    }

    /// Read a file's contents as bytes.
    pub fn read_file(&self, file_path: &str) -> Result<Vec<u8>, VfsError> {
        let inode_id = self.resolve_path(file_path)?;
        let inode = self
            .inodes
            .get(inode_id)
            .ok_or_else(|| VfsError::not_found("read", file_path))?;
        match &inode.kind {
            InodeKind::File(data) => Ok(data.contents.as_ref().clone()),
            InodeKind::Directory(_) => Err(VfsError::is_directory("read", file_path)),
            InodeKind::Symlink(_) => Err(VfsError::Other(
                "internal: unexpected symlink after resolution".into(),
            )),
        }
    }

    /// Write data to a file, creating it if it doesn't exist.
    pub fn write_file(&mut self, file_path: &str, data: Vec<u8>) -> Result<(), VfsError> {
        let normalized = path::normalize(file_path);

        // Try to find existing file
        match self.resolve_path(&normalized) {
            Ok(inode_id) => {
                let inode = mut_inode(&mut self.inodes, inode_id)
                    .ok_or_else(|| VfsError::not_found("write", &normalized))?;
                match &mut inode.kind {
                    InodeKind::File(file_data) => {
                        inode.size = data.len() as u64;
                        inode.modified_at = Self::now();
                        file_data.contents = Rc::new(data);
                        self.watchers.notify(
                            inode_id,
                            WatchEvent {
                                kind: WatchEventKind::Change,
                                filename: normalized.clone(),
                            },
                        );
                        Ok(())
                    }
                    InodeKind::Directory(_) => Err(VfsError::is_directory("write", &normalized)),
                    InodeKind::Symlink(_) => Err(VfsError::Other(
                        "internal: unexpected symlink after resolution".into(),
                    )),
                }
            }
            Err(VfsError::NotFound { .. }) => {
                // Create new file
                let (parent_id, name) = self.resolve_parent(&normalized)?;
                let parent = self
                    .inodes
                    .get(parent_id)
                    .ok_or_else(|| VfsError::not_found("write", &normalized))?;
                if !parent.is_directory() {
                    return Err(VfsError::not_directory("write", &normalized));
                }

                let now = Self::now();
                let new_id = allocate_inode_id();
                let new_inode = Inode::new_file(new_id, parent_id, data, now);
                self.inodes.insert(new_id, Rc::new(new_inode));

                let parent = mut_inode(&mut self.inodes, parent_id).ok_or_else(|| {
                    VfsError::Other("internal: parent inode missing after validation".into())
                })?;
                if let InodeKind::Directory(dir) = &mut parent.kind {
                    dir.entries.insert(name.clone(), new_id);
                    parent.modified_at = now;
                }

                self.watchers.notify(
                    parent_id,
                    WatchEvent {
                        kind: WatchEventKind::Rename,
                        filename: name,
                    },
                );
                Ok(())
            }
            Err(e) => Err(e),
        }
    }

    /// Create a directory.
    pub fn mkdir(&mut self, dir_path: &str, recursive: bool) -> Result<(), VfsError> {
        let normalized = path::normalize(dir_path);

        if recursive {
            let components: Vec<&str> = normalized.split('/').filter(|c| !c.is_empty()).collect();
            let mut current_path = String::new();
            for component in components {
                current_path = format!("{}/{}", current_path, component);
                match self.resolve_path(&current_path) {
                    Ok(id) => {
                        let inode = self.inodes.get(id).ok_or_else(|| {
                            VfsError::Other("internal: inode missing after resolution".into())
                        })?;
                        if !inode.is_directory() {
                            return Err(VfsError::not_directory("mkdir", &current_path));
                        }
                    }
                    Err(VfsError::NotFound { .. }) => {
                        self.mkdir_single(&current_path)?;
                    }
                    Err(e) => return Err(e),
                }
            }
            Ok(())
        } else {
            self.mkdir_single(&normalized)
        }
    }

    fn mkdir_single(&mut self, dir_path: &str) -> Result<(), VfsError> {
        let (parent_id, name) = self.resolve_parent(dir_path)?;
        let parent = self
            .inodes
            .get(parent_id)
            .ok_or_else(|| VfsError::not_found("mkdir", dir_path))?;

        if !parent.is_directory() {
            return Err(VfsError::not_directory("mkdir", dir_path));
        }

        if let Some(dir) = parent.as_directory() {
            if dir.entries.contains_key(&name) {
                return Err(VfsError::already_exists("mkdir", dir_path));
            }
        }

        let now = Self::now();
        let new_id = allocate_inode_id();
        let new_dir = Inode::new_directory(new_id, parent_id, now);
        self.inodes.insert(new_id, Rc::new(new_dir));

        let parent = mut_inode(&mut self.inodes, parent_id).ok_or_else(|| {
            VfsError::Other("internal: parent inode missing after validation".into())
        })?;
        if let InodeKind::Directory(dir) = &mut parent.kind {
            dir.entries.insert(name.clone(), new_id);
            parent.modified_at = now;
        }

        self.watchers.notify(
            parent_id,
            WatchEvent {
                kind: WatchEventKind::Rename,
                filename: name,
            },
        );
        Ok(())
    }

    /// Read directory entries.
    pub fn readdir(&self, dir_path: &str) -> Result<Vec<String>, VfsError> {
        let inode_id = self.resolve_path(dir_path)?;
        let inode = self
            .inodes
            .get(inode_id)
            .ok_or_else(|| VfsError::not_found("readdir", dir_path))?;
        match &inode.kind {
            InodeKind::Directory(dir) => Ok(dir
                .entries
                .keys()
                .filter(|k| *k != "." && *k != "..")
                .cloned()
                .collect()),
            _ => Err(VfsError::not_directory("readdir", dir_path)),
        }
    }

    /// Read directory entries with file type information.
    pub fn readdir_with_types(&self, dir_path: &str) -> Result<Vec<DirEntry>, VfsError> {
        let inode_id = self.resolve_path(dir_path)?;
        let inode = self
            .inodes
            .get(inode_id)
            .ok_or_else(|| VfsError::not_found("readdir", dir_path))?;
        match &inode.kind {
            InodeKind::Directory(dir) => {
                let mut entries = Vec::new();
                for (name, &child_id) in &dir.entries {
                    if name == "." || name == ".." {
                        continue;
                    }
                    if let Some(child) = self.inodes.get(child_id) {
                        entries.push(DirEntry {
                            name: name.clone(),
                            inode_id: child_id,
                            is_file: child.is_file(),
                            is_directory: child.is_directory(),
                            is_symlink: child.is_symlink(),
                        });
                    }
                }
                Ok(entries)
            }
            _ => Err(VfsError::not_directory("readdir", dir_path)),
        }
    }

    /// Remove a file or directory.
    pub fn rm(&mut self, target_path: &str, recursive: bool) -> Result<(), VfsError> {
        let normalized = path::normalize(target_path);
        if normalized == "/" {
            return Err(VfsError::PermissionDenied {
                op: "rm".into(),
                path: "/".into(),
            });
        }

        let inode_id = self.resolve_path(&normalized)?;
        let inode = self
            .inodes
            .get(inode_id)
            .ok_or_else(|| VfsError::not_found("rm", &normalized))?;

        if inode.is_directory() {
            if !recursive {
                // Check if empty (only . and ..)
                if let Some(dir) = inode.as_directory() {
                    let real_entries: usize = dir
                        .entries
                        .keys()
                        .filter(|k| *k != "." && *k != "..")
                        .count();
                    if real_entries > 0 {
                        return Err(VfsError::not_empty("rm", &normalized));
                    }
                }
            }
            if recursive {
                self.rm_recursive(inode_id)?;
            }
        }

        // Remove from parent directory
        let (parent_id, name) = self.resolve_parent(&normalized)?;
        let parent = mut_inode(&mut self.inodes, parent_id)
            .ok_or_else(|| VfsError::not_found("rm", &normalized))?;
        if let InodeKind::Directory(dir) = &mut parent.kind {
            dir.entries.remove(&name);
            parent.modified_at = Self::now();
        }

        // Remove the inode itself (if not already removed by rm_recursive)
        self.inodes.remove(inode_id);

        self.watchers.notify(
            parent_id,
            WatchEvent {
                kind: WatchEventKind::Rename,
                filename: name,
            },
        );
        Ok(())
    }

    fn rm_recursive(&mut self, inode_id: InodeId) -> Result<(), VfsError> {
        let children: Vec<(String, InodeId)> = {
            let inode = self.inodes.get(inode_id);
            match inode {
                Some(inode) => match &inode.kind {
                    InodeKind::Directory(dir) => dir
                        .entries
                        .iter()
                        .filter(|(k, _)| *k != "." && *k != "..")
                        .map(|(k, v)| (k.clone(), *v))
                        .collect(),
                    _ => Vec::new(),
                },
                None => Vec::new(),
            }
        };

        for (_name, child_id) in children {
            let is_dir = self
                .inodes
                .get(child_id)
                .map(|n| n.is_directory())
                .unwrap_or(false);
            if is_dir {
                self.rm_recursive(child_id)?;
            }
            self.inodes.remove(child_id);
        }

        Ok(())
    }

    /// Rename/move a file or directory.
    pub fn rename(&mut self, old_path: &str, new_path: &str) -> Result<(), VfsError> {
        let old_normalized = path::normalize(old_path);
        let new_normalized = path::normalize(new_path);

        let inode_id = self.resolve_path(&old_normalized)?;

        // If target exists, check POSIX constraints before mutating state
        if let Ok(existing_id) = self.resolve_path(&new_normalized) {
            if let Some(existing_inode) = self.inodes.get(existing_id) {
                if let InodeKind::Directory(dir) = &existing_inode.kind {
                    let real_entries: usize = dir
                        .entries
                        .keys()
                        .filter(|k| *k != "." && *k != "..")
                        .count();
                    if real_entries > 0 {
                        return Err(VfsError::not_empty("rename", &new_normalized));
                    }
                }
            }
            self.inodes.remove(existing_id);
        }

        // Remove from old parent
        let (old_parent_id, old_name) = self.resolve_parent(&old_normalized)?;
        let old_parent = mut_inode(&mut self.inodes, old_parent_id)
            .ok_or_else(|| VfsError::Other("internal: old parent inode missing".into()))?;
        if let InodeKind::Directory(dir) = &mut old_parent.kind {
            dir.entries.remove(&old_name);
        }

        // Add to new parent
        let (new_parent_id, new_name) = self.resolve_parent(&new_normalized)?;

        let new_parent = mut_inode(&mut self.inodes, new_parent_id)
            .ok_or_else(|| VfsError::Other("internal: new parent inode missing".into()))?;
        if let InodeKind::Directory(dir) = &mut new_parent.kind {
            dir.entries.insert(new_name.clone(), inode_id);
        }

        // Update the parent reference (and `..` for a directory)
        if let Some(inode) = mut_inode(&mut self.inodes, inode_id) {
            inode.parent = new_parent_id;
            if let InodeKind::Directory(dir) = &mut inode.kind {
                dir.parent = new_parent_id;
                dir.entries.insert("..".to_string(), new_parent_id);
            }
        }

        let now = Self::now();
        if let Some(p) = mut_inode(&mut self.inodes, old_parent_id) {
            p.modified_at = now;
        }
        if let Some(p) = mut_inode(&mut self.inodes, new_parent_id) {
            p.modified_at = now;
        }

        self.watchers.notify(
            old_parent_id,
            WatchEvent {
                kind: WatchEventKind::Rename,
                filename: old_name,
            },
        );
        self.watchers.notify(
            new_parent_id,
            WatchEvent {
                kind: WatchEventKind::Rename,
                filename: new_name,
            },
        );

        Ok(())
    }

    /// Read a symlink's target without following it. Returns EINVAL if
    /// the path exists but is not a symlink, ENOENT if it doesn't exist.
    pub fn readlink(&self, link_path: &str) -> Result<String, VfsError> {
        let (parent_id, name) = self.resolve_parent(link_path)?;
        let parent = self
            .inodes
            .get(parent_id)
            .ok_or_else(|| VfsError::not_found("readlink", link_path))?;
        let child_id = parent
            .as_directory()
            .and_then(|d| d.entries.get(&name))
            .copied()
            .ok_or_else(|| VfsError::not_found("readlink", link_path))?;
        let child = self
            .inodes
            .get(child_id)
            .ok_or_else(|| VfsError::not_found("readlink", link_path))?;
        match &child.kind {
            InodeKind::Symlink(target) => Ok(target.clone()),
            _ => Err(VfsError::invalid_argument("readlink", link_path)),
        }
    }

    /// Create a symlink.
    ///
    /// Target validation:
    ///   - must be non-empty
    ///   - must be ≤ 4096 bytes (matches POSIX PATH_MAX)
    ///   - must not contain NUL (would interact badly with C-string consumers)
    ///
    /// The target is stored verbatim so readlink() can return it unchanged
    /// (POSIX semantics). Normalization of `..` / `.` happens during
    /// resolution, not storage.
    ///
    /// If an entry already exists at link_path, returns EEXIST — matches
    /// `ln -s` without `-f`.
    pub fn symlink(&mut self, target: &str, link_path: &str) -> Result<(), VfsError> {
        if target.is_empty() {
            return Err(VfsError::invalid_argument("symlink", link_path));
        }
        if target.len() > 4096 {
            return Err(VfsError::name_too_long("symlink", link_path));
        }
        if target.contains('\0') {
            return Err(VfsError::invalid_argument("symlink", link_path));
        }

        let (parent_id, name) = self.resolve_parent(link_path)?;
        let parent = self
            .inodes
            .get(parent_id)
            .ok_or_else(|| VfsError::not_found("symlink", link_path))?;
        if !parent.is_directory() {
            return Err(VfsError::not_directory("symlink", link_path));
        }
        if parent
            .as_directory()
            .map(|d| d.entries.contains_key(&name))
            .unwrap_or(false)
        {
            return Err(VfsError::already_exists("symlink", link_path));
        }

        let now = Self::now();
        let new_id = allocate_inode_id();
        let symlink = Inode::new_symlink(new_id, parent_id, target.to_string(), now);
        self.inodes.insert(new_id, Rc::new(symlink));

        let parent = mut_inode(&mut self.inodes, parent_id).ok_or_else(|| {
            VfsError::Other("internal: parent inode missing after validation".into())
        })?;
        if let InodeKind::Directory(dir) = &mut parent.kind {
            dir.entries.insert(name, new_id);
            parent.modified_at = now;
        }

        Ok(())
    }

    /// Check if a path exists.
    pub fn exists(&self, file_path: &str) -> bool {
        self.resolve_path(file_path).is_ok()
    }

    /// Add a watcher for file changes.
    pub fn watch(
        &mut self,
        watch_path: &str,
        recursive: bool,
        callback: WatchCallback,
    ) -> Result<WatcherId, VfsError> {
        let inode_id = self.resolve_path(watch_path)?;
        Ok(self.watchers.add_watcher(inode_id, recursive, callback))
    }

    /// Remove a watcher.
    pub fn unwatch(&mut self, watcher_id: WatcherId) {
        self.watchers.remove_watcher(watcher_id);
    }

    /// Get inode by ID (for internal use).
    pub fn get_inode(&self, id: InodeId) -> Option<&Inode> {
        self.inodes.get(id).map(|inode| &**inode)
    }

    /// Set POSIX-style mode bits on the inode at `path`.
    ///
    /// Used by tree_import to restore mode from a snapshot. The
    /// chmod surface intentionally does NOT enforce ownership or
    /// validate mode bits beyond truncating to u32 — the runtime
    /// (worker/builtins/fs.ts) carries that logic when it matters
    /// for real-Node parity.
    pub fn chmod(&mut self, path: &str, mode: u32) -> Result<(), VfsError> {
        let id = self.resolve_path(path)?;
        if let Some(inode) = mut_inode(&mut self.inodes, id) {
            inode.mode = mode;
            Ok(())
        } else {
            Err(VfsError::not_found("chmod", path))
        }
    }

    /// Set the inode's modified-at timestamp.
    ///
    /// Used by tree_import to restore mtime from a snapshot. Time
    /// is a wall-clock f64 in milliseconds since the Unix epoch
    /// (matching what the rest of the VFS surface stores). The
    /// in-memory representation already tracks accessed/created
    /// timestamps; this only touches `modified_at` because that's
    /// what the snapshot format carries.
    pub fn set_mtime(&mut self, path: &str, mtime: f64) -> Result<(), VfsError> {
        let id = self.resolve_path(path)?;
        if let Some(inode) = mut_inode(&mut self.inodes, id) {
            inode.modified_at = mtime;
            Ok(())
        } else {
            Err(VfsError::not_found("set_mtime", path))
        }
    }

    /// Set an extended attribute (xattr) on the inode at `path`.
    ///
    /// Matches the POSIX setxattr surface (`setxattr(2)` on Linux,
    /// `setxattr()` on macOS). Stores arbitrary bytes keyed by a
    /// name. Used by callers that need to attach metadata that
    /// doesn't fit the mode/mtime/size triple — SELinux contexts,
    /// macOS Finder metadata, content-type hints, etc. The
    /// persistence layer carries these through export/mount so a
    /// reload preserves them.
    pub fn setxattr(&mut self, path: &str, name: &str, value: Vec<u8>) -> Result<(), VfsError> {
        let id = self.resolve_path(path)?;
        if let Some(inode) = mut_inode(&mut self.inodes, id) {
            inode.xattrs.insert(name.to_string(), value);
            Ok(())
        } else {
            Err(VfsError::not_found("setxattr", path))
        }
    }

    /// Read an extended attribute (xattr) from the inode at `path`.
    /// Returns None when the key isn't set; this is distinct from
    /// a key set to an empty Vec, which returns Some(empty).
    pub fn getxattr(&self, path: &str, name: &str) -> Result<Option<Vec<u8>>, VfsError> {
        let id = self.resolve_path(path)?;
        if let Some(inode) = self.inodes.get(id) {
            Ok(inode.xattrs.get(name).cloned())
        } else {
            Err(VfsError::not_found("getxattr", path))
        }
    }

    /// List the names of all xattrs set on the inode at `path`.
    pub fn listxattr(&self, path: &str) -> Result<Vec<String>, VfsError> {
        let id = self.resolve_path(path)?;
        if let Some(inode) = self.inodes.get(id) {
            Ok(inode.xattrs.keys().cloned().collect())
        } else {
            Err(VfsError::not_found("listxattr", path))
        }
    }

    /// Remove an xattr from the inode at `path`. Returns true if a
    /// value was actually removed (i.e. the key existed).
    pub fn removexattr(&mut self, path: &str, name: &str) -> Result<bool, VfsError> {
        let id = self.resolve_path(path)?;
        if let Some(inode) = mut_inode(&mut self.inodes, id) {
            Ok(inode.xattrs.remove(name).is_some())
        } else {
            Err(VfsError::not_found("removexattr", path))
        }
    }

    /// Get the number of inodes (for debugging/testing).
    pub fn inode_count(&self) -> usize {
        self.inodes.len()
    }

    /// Get filesystem statistics.
    pub fn stats(&self) -> VfsStats {
        let mut stats = VfsStats::default();
        for inode in self.inodes.values() {
            stats.total_inodes += 1;
            match &inode.kind {
                InodeKind::File(data) => {
                    stats.total_files += 1;
                    stats.total_size += data.contents.len() as u64;
                }
                InodeKind::Directory(_) => {
                    stats.total_dirs += 1;
                }
                InodeKind::Symlink(_) => {
                    stats.total_files += 1; // Count symlinks as files
                }
            }
        }
        stats
    }
}

impl Default for Vfs {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_vfs() -> Vfs {
        Vfs {
            inodes: {
                let mut map = PMap::new();
                let now = 0.0;
                map.insert(
                    ROOT_INODE,
                    Rc::new(Inode::new_directory(ROOT_INODE, ROOT_INODE, now)),
                );
                map
            },
            watchers: WatchRegistry::new(),
        }
    }

    #[test]
    fn test_mkdir_and_readdir() {
        let mut vfs = make_vfs();
        vfs.mkdir("/foo", false).unwrap();
        vfs.mkdir("/foo/bar", false).unwrap();

        let entries = vfs.readdir("/").unwrap();
        assert!(entries.contains(&"foo".to_string()));

        let entries = vfs.readdir("/foo").unwrap();
        assert!(entries.contains(&"bar".to_string()));
    }

    #[test]
    fn test_write_and_read_file() {
        let mut vfs = make_vfs();
        vfs.mkdir("/dir", false).unwrap();
        vfs.write_file("/dir/test.txt", b"hello world".to_vec())
            .unwrap();

        let data = vfs.read_file("/dir/test.txt").unwrap();
        assert_eq!(data, b"hello world");
    }

    #[test]
    fn test_rm_file() {
        let mut vfs = make_vfs();
        vfs.write_file("/test.txt", b"data".to_vec()).unwrap();
        assert!(vfs.exists("/test.txt"));

        vfs.rm("/test.txt", false).unwrap();
        assert!(!vfs.exists("/test.txt"));
    }

    #[test]
    fn test_rm_recursive() {
        let mut vfs = make_vfs();
        vfs.mkdir("/dir", false).unwrap();
        vfs.write_file("/dir/a.txt", b"a".to_vec()).unwrap();
        vfs.mkdir("/dir/sub", false).unwrap();
        vfs.write_file("/dir/sub/b.txt", b"b".to_vec()).unwrap();

        vfs.rm("/dir", true).unwrap();
        assert!(!vfs.exists("/dir"));
    }

    #[test]
    fn test_rename() {
        let mut vfs = make_vfs();
        vfs.write_file("/old.txt", b"content".to_vec()).unwrap();
        vfs.rename("/old.txt", "/new.txt").unwrap();

        assert!(!vfs.exists("/old.txt"));
        let data = vfs.read_file("/new.txt").unwrap();
        assert_eq!(data, b"content");
    }

    #[test]
    fn test_mkdir_recursive() {
        let mut vfs = make_vfs();
        vfs.mkdir("/a/b/c/d", true).unwrap();
        assert!(vfs.exists("/a/b/c/d"));
    }

    #[test]
    fn test_not_found_error() {
        let vfs = make_vfs();
        let err = vfs.read_file("/nonexistent").unwrap_err();
        assert!(matches!(err, VfsError::NotFound { .. }));
    }

    #[test]
    fn test_readdir_with_types() {
        let mut vfs = make_vfs();
        vfs.mkdir("/dir", false).unwrap();
        vfs.write_file("/dir/file.txt", b"data".to_vec()).unwrap();
        vfs.mkdir("/dir/subdir", false).unwrap();

        let entries = vfs.readdir_with_types("/dir").unwrap();
        assert_eq!(entries.len(), 2);

        let file_entry = entries.iter().find(|e| e.name == "file.txt").unwrap();
        assert!(file_entry.is_file);
        assert!(!file_entry.is_directory);

        let dir_entry = entries.iter().find(|e| e.name == "subdir").unwrap();
        assert!(dir_entry.is_directory);
        assert!(!dir_entry.is_file);
    }

    #[test]
    fn test_symlink() {
        let mut vfs = make_vfs();
        vfs.write_file("/target.txt", b"symlink target".to_vec())
            .unwrap();
        vfs.symlink("/target.txt", "/link.txt").unwrap();

        let data = vfs.read_file("/link.txt").unwrap();
        assert_eq!(data, b"symlink target");
    }

    #[test]
    fn test_readlink_returns_target() {
        let mut vfs = make_vfs();
        vfs.write_file("/target.txt", b"x".to_vec()).unwrap();
        vfs.symlink("/target.txt", "/link.txt").unwrap();
        assert_eq!(vfs.readlink("/link.txt").unwrap(), "/target.txt");
    }

    #[test]
    fn test_readlink_preserves_relative_target() {
        let mut vfs = make_vfs();
        vfs.mkdir("/dir", false).unwrap();
        vfs.write_file("/dir/a.txt", b"a".to_vec()).unwrap();
        // Relative target is preserved verbatim — resolution happens on read.
        vfs.symlink("./a.txt", "/dir/link").unwrap();
        assert_eq!(vfs.readlink("/dir/link").unwrap(), "./a.txt");
    }

    #[test]
    fn test_readlink_errors_on_regular_file() {
        let mut vfs = make_vfs();
        vfs.write_file("/plain.txt", b"x".to_vec()).unwrap();
        let err = vfs.readlink("/plain.txt").unwrap_err();
        assert_eq!(err.code(), "EINVAL");
    }

    #[test]
    fn test_readlink_errors_on_missing() {
        let vfs = make_vfs();
        let err = vfs.readlink("/nope").unwrap_err();
        assert_eq!(err.code(), "ENOENT");
    }

    #[test]
    fn test_symlink_rejects_empty_target() {
        let mut vfs = make_vfs();
        let err = vfs.symlink("", "/link").unwrap_err();
        assert_eq!(err.code(), "EINVAL");
    }

    #[test]
    fn test_symlink_rejects_null_byte_in_target() {
        let mut vfs = make_vfs();
        let err = vfs.symlink("/foo\0bar", "/link").unwrap_err();
        assert_eq!(err.code(), "EINVAL");
    }

    #[test]
    fn test_symlink_rejects_oversized_target() {
        let mut vfs = make_vfs();
        let huge: String = "a".repeat(5000);
        let err = vfs.symlink(&huge, "/link").unwrap_err();
        assert_eq!(err.code(), "ENAMETOOLONG");
    }

    #[test]
    fn test_symlink_fails_if_link_path_exists() {
        let mut vfs = make_vfs();
        vfs.write_file("/existing", b"x".to_vec()).unwrap();
        let err = vfs.symlink("/target", "/existing").unwrap_err();
        assert_eq!(err.code(), "EEXIST");
    }

    #[test]
    fn test_symlink_absolute_target_with_dotdot_resolves_correctly() {
        let mut vfs = make_vfs();
        vfs.write_file("/bar", b"bar-content".to_vec()).unwrap();
        vfs.symlink("/foo/../bar", "/link").unwrap();
        // readlink returns the raw target (POSIX semantics) …
        assert_eq!(vfs.readlink("/link").unwrap(), "/foo/../bar");
        // … but read_file follows through the normalizing resolver.
        assert_eq!(vfs.read_file("/link").unwrap(), b"bar-content");
    }

    #[test]
    fn test_symlink_followed_on_read_after_target_mutation() {
        let mut vfs = make_vfs();
        vfs.write_file("/t.txt", b"first".to_vec()).unwrap();
        vfs.symlink("/t.txt", "/l.txt").unwrap();
        vfs.write_file("/t.txt", b"second".to_vec()).unwrap();
        // Real symlink semantics: reading through the link reflects the
        // latest target contents, unlike a one-shot copy.
        assert_eq!(vfs.read_file("/l.txt").unwrap(), b"second");
    }

    #[test]
    fn test_overwrite_file() {
        let mut vfs = make_vfs();
        vfs.write_file("/test.txt", b"first".to_vec()).unwrap();
        vfs.write_file("/test.txt", b"second".to_vec()).unwrap();

        let data = vfs.read_file("/test.txt").unwrap();
        assert_eq!(data, b"second");
    }

    // -- Error-path tests --

    #[test]
    fn test_read_nonexistent_file() {
        let vfs = make_vfs();
        let err = vfs.read_file("/does/not/exist").unwrap_err();
        assert!(matches!(err, VfsError::NotFound { .. }));
    }

    #[test]
    fn test_write_to_directory() {
        let mut vfs = make_vfs();
        vfs.mkdir("/dir", false).unwrap();
        let err = vfs.write_file("/dir", b"data".to_vec()).unwrap_err();
        assert!(matches!(err, VfsError::IsDirectory { .. }));
    }

    #[test]
    fn test_write_parent_is_file() {
        let mut vfs = make_vfs();
        vfs.mkdir("/dir", false).unwrap();
        vfs.write_file("/dir/file.txt", b"data".to_vec()).unwrap();
        // Trying to write where a mid-path component is a file (not a directory)
        let err = vfs
            .write_file("/dir/file.txt/sub/child.txt", b"data".to_vec())
            .unwrap_err();
        assert!(matches!(
            err,
            VfsError::NotDirectory { .. } | VfsError::NotFound { .. }
        ));
    }

    #[test]
    fn test_mkdir_where_file_exists() {
        let mut vfs = make_vfs();
        vfs.write_file("/file.txt", b"data".to_vec()).unwrap();
        let err = vfs.mkdir("/file.txt/subdir", false).unwrap_err();
        assert!(matches!(err, VfsError::NotDirectory { .. }));
    }

    #[test]
    fn test_mkdir_already_exists() {
        let mut vfs = make_vfs();
        vfs.mkdir("/dir", false).unwrap();
        let err = vfs.mkdir("/dir", false).unwrap_err();
        assert!(matches!(err, VfsError::AlreadyExists { .. }));
    }

    #[test]
    fn test_rm_nonempty_dir_without_recursive() {
        let mut vfs = make_vfs();
        vfs.mkdir("/dir", false).unwrap();
        vfs.write_file("/dir/file.txt", b"data".to_vec()).unwrap();
        let err = vfs.rm("/dir", false).unwrap_err();
        assert!(matches!(err, VfsError::NotEmpty { .. }));
    }

    #[test]
    fn test_rename_to_nonempty_directory() {
        let mut vfs = make_vfs();
        vfs.write_file("/src.txt", b"data".to_vec()).unwrap();
        vfs.mkdir("/target_dir", false).unwrap();
        vfs.write_file("/target_dir/child.txt", b"child".to_vec())
            .unwrap();

        let err = vfs.rename("/src.txt", "/target_dir").unwrap_err();
        assert!(matches!(err, VfsError::NotEmpty { .. }));
        // Source should still exist since rename failed
        assert!(vfs.exists("/src.txt"));
    }

    #[test]
    fn test_rename_overwrite_empty_dir() {
        let mut vfs = make_vfs();
        vfs.write_file("/src.txt", b"data".to_vec()).unwrap();
        vfs.mkdir("/target_dir", false).unwrap();

        // Should succeed — target is an empty directory
        vfs.rename("/src.txt", "/target_dir").unwrap();
        assert!(!vfs.exists("/src.txt"));
        let data = vfs.read_file("/target_dir").unwrap();
        assert_eq!(data, b"data");
    }

    #[test]
    fn test_rename_overwrite_file() {
        let mut vfs = make_vfs();
        vfs.write_file("/src.txt", b"new".to_vec()).unwrap();
        vfs.write_file("/dst.txt", b"old".to_vec()).unwrap();

        vfs.rename("/src.txt", "/dst.txt").unwrap();
        assert!(!vfs.exists("/src.txt"));
        let data = vfs.read_file("/dst.txt").unwrap();
        assert_eq!(data, b"new");
    }

    #[test]
    fn test_symlink_self_loop_detected_early() {
        // A symlink pointing at itself should ELOOP on the first revisit,
        // not burn through the 40-follow budget before failing.
        let mut vfs = make_vfs();
        // /link -> /link
        vfs.symlink("/link", "/link").unwrap();
        let err = vfs.read_file("/link").unwrap_err();
        assert!(matches!(err, VfsError::SymlinkLoop { .. }));
    }

    #[test]
    fn test_symlink_cycle() {
        let mut vfs = make_vfs();
        vfs.symlink("/b", "/a").unwrap();
        vfs.symlink("/a", "/b").unwrap();

        let err = vfs.read_file("/a").unwrap_err();
        assert!(matches!(err, VfsError::SymlinkLoop { .. }));
    }

    #[test]
    fn test_readdir_on_file() {
        let mut vfs = make_vfs();
        vfs.write_file("/file.txt", b"data".to_vec()).unwrap();
        let err = vfs.readdir("/file.txt").unwrap_err();
        assert!(matches!(err, VfsError::NotDirectory { .. }));
    }

    #[test]
    fn test_rm_root() {
        let mut vfs = make_vfs();
        let err = vfs.rm("/", false).unwrap_err();
        assert!(matches!(err, VfsError::PermissionDenied { .. }));
    }

    // -- Large-blob / non-ASCII path stress
    //
    // Real npm fixtures ship 50-200 MB platform binaries (biome ELF,
    // sharp libvips, swc native bindings). The mega-matrix harness
    // used to cap writes at 10 MiB because we mistakenly believed the
    // VFS panicked on big writes; in reality the kernel's
    // `max_file_size` returned EFBIG and the wasm-bindgen glue path
    // is safe. These tests pin the contract.

    #[test]
    fn test_write_file_100mb_blob_round_trips() {
        let mut vfs = make_vfs();
        let size = 100 * 1024 * 1024;
        let mut blob = Vec::with_capacity(size);
        // Pseudo-random fill (full byte-value coverage) — no zero
        // short-circuit that could mask a copy bug.
        let mut seed: u32 = 0x9E37_79B1;
        for _ in 0..size {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            blob.push((seed >> 16) as u8);
        }
        vfs.write_file("/blob.bin", blob.clone()).unwrap();
        let back = vfs.read_file("/blob.bin").unwrap();
        assert_eq!(back.len(), size);
        // Spot-check head, middle, and tail — full eq would dominate
        // test runtime.
        assert_eq!(&back[..4096], &blob[..4096]);
        assert_eq!(
            &back[size / 2..size / 2 + 4096],
            &blob[size / 2..size / 2 + 4096]
        );
        assert_eq!(&back[size - 4096..], &blob[size - 4096..]);
    }

    #[test]
    fn test_write_file_non_ascii_path_round_trips() {
        let mut vfs = make_vfs();
        vfs.mkdir("/i18n", false).unwrap();
        // JS strings arrive as well-formed UTF-8 via wasm-bindgen.
        // Mix Cyrillic, CJK, emoji, RTL — represents the real npm
        // tarball entries we see (Cyrillic locale fixtures, Japanese
        // package READMEs, emoji-named test files).
        let path = "/i18n/файл-日本語-rust-עברית.bin";
        let bytes: Vec<u8> = (0..=255u8).cycle().take(8192).collect();
        vfs.write_file(path, bytes.clone()).unwrap();
        assert_eq!(vfs.read_file(path).unwrap(), bytes);
    }

    #[test]
    fn test_write_file_full_byte_range_round_trips() {
        // Every byte value 0..=255 round-trips. ELF / WASM / JPEG /
        // sqlite-db / png files all rely on this.
        let mut vfs = make_vfs();
        let bytes: Vec<u8> = (0..=255u8).collect();
        vfs.write_file("/bytes.bin", bytes.clone()).unwrap();
        assert_eq!(vfs.read_file("/bytes.bin").unwrap(), bytes);
    }
}
