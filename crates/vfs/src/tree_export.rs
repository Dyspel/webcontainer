use crate::error::VfsError;
use crate::inode::InodeKind;
use crate::ops::Vfs;
use crate::path;
use serde_json::{json, Value};

/// Export a VFS directory subtree as a FileSystemTree JSON string.
pub fn export_tree(vfs: &Vfs, export_path: &str) -> Result<String, VfsError> {
    let value = export_value(vfs, export_path)?;
    serde_json::to_string(&value)
        .map_err(|e| VfsError::Other(format!("JSON serialization error: {}", e)))
}

fn export_value(vfs: &Vfs, current_path: &str) -> Result<Value, VfsError> {
    let inode_id = vfs.resolve_path(current_path)?;
    let inode = vfs
        .get_inode(inode_id)
        .ok_or_else(|| VfsError::not_found("export", current_path))?;

    match &inode.kind {
        InodeKind::Directory(dir) => {
            let mut obj = serde_json::Map::new();
            for (name, &child_id) in &dir.entries {
                if name == "." || name == ".." {
                    continue;
                }
                let child_path = path::join(current_path, name);
                let child_inode = vfs
                    .get_inode(child_id)
                    .ok_or_else(|| VfsError::not_found("export", &child_path))?;

                // Metadata sidecars — preserve POSIX mode and mtime
                // alongside the content. Both serialize as compact
                // JSON numbers; round-trip is exact for the mode
                // bits and millisecond precision for mtime. Import
                // is tolerant: missing fields keep the inode's
                // construction-time defaults, so old snapshots
                // (without these fields) load unchanged.
                let mode = child_inode.mode;
                let mtime = child_inode.modified_at;
                match &child_inode.kind {
                    InodeKind::File(data) => {
                        match String::from_utf8(data.contents.as_ref().clone()) {
                            Ok(text) => {
                                obj.insert(
                                    name.clone(),
                                    json!({
                                        "file": { "contents": text, "mode": mode, "mtime": mtime }
                                    }),
                                );
                            }
                            Err(_) => {
                                // Binary content: base64 encode and mark encoding
                                let encoded = crate::encoding::decode(&data.contents, "base64")
                                    .unwrap_or_default();
                                obj.insert(name.clone(), json!({
                                    "file": { "contents": encoded, "encoding": "base64", "mode": mode, "mtime": mtime }
                                }));
                            }
                        }
                    }
                    InodeKind::Directory(_) => {
                        let subtree = export_value(vfs, &child_path)?;
                        obj.insert(
                            name.clone(),
                            json!({
                                "directory": subtree,
                                "mode": mode,
                                "mtime": mtime
                            }),
                        );
                    }
                    InodeKind::Symlink(target) => {
                        obj.insert(
                            name.clone(),
                            json!({
                                "file": { "symlink": target, "mode": mode, "mtime": mtime }
                            }),
                        );
                    }
                }
            }
            Ok(Value::Object(obj))
        }
        _ => Err(VfsError::not_directory("export", current_path)),
    }
}
