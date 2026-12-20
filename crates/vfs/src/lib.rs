pub mod dir_entry;
pub mod encoding;
pub mod error;
pub mod file_data;
pub mod inode;
pub mod mount;
pub mod ops;
pub mod path;
pub mod pmap;
pub mod snapshot;
pub mod tree_export;
pub mod tree_import;
pub mod watch;

pub use error::{Errno, VfsError};
pub use inode::{Inode, InodeId, InodeKind};
pub use ops::{Vfs, VfsStats};
pub use snapshot::{SnapshotEntry, SnapshotStore, VfsDiff, VfsSnapshot};
