use crate::inode::InodeId;

/// Represents a directory entry returned by readdir with file types.
#[derive(Debug, Clone)]
pub struct DirEntry {
    pub name: String,
    pub inode_id: InodeId,
    pub is_file: bool,
    pub is_directory: bool,
    pub is_symlink: bool,
}
