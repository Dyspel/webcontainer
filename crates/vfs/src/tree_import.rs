use crate::error::VfsError;
use crate::ops::Vfs;
use crate::path;
use serde_json::Value;

/// Import a FileSystemTree JSON into the VFS at the given mount point.
///
/// The tree format is:
/// ```json
/// {
///   "filename.txt": { "file": { "contents": "..." } },
///   "dirname": { "directory": { "child.txt": { "file": { "contents": "..." } } } },
///   "link": { "file": { "symlink": "/target" } }
/// }
/// ```
pub fn import_tree(vfs: &mut Vfs, tree_json: &str, mount_point: &str) -> Result<(), VfsError> {
    let tree: Value = serde_json::from_str(tree_json)
        .map_err(|e| VfsError::Other(format!("Invalid JSON: {}", e)))?;

    let mount = path::normalize(mount_point);

    // Ensure mount point exists
    if !vfs.exists(&mount) {
        vfs.mkdir(&mount, true)?;
    }

    import_value(vfs, &tree, &mount)
}

fn import_value(vfs: &mut Vfs, value: &Value, current_path: &str) -> Result<(), VfsError> {
    let obj = value.as_object().ok_or_else(|| {
        VfsError::Other("Expected object in FileSystemTree".into())
    })?;

    for (name, node) in obj {
        let child_path = path::join(current_path, name);
        let node_obj = node.as_object().ok_or_else(|| {
            VfsError::Other(format!("Expected object for entry '{}'", name))
        })?;

        if let Some(file_val) = node_obj.get("file") {
            let file_obj = file_val.as_object().ok_or_else(|| {
                VfsError::Other(format!("Expected object for file '{}'", name))
            })?;

            // Check if it's a symlink
            if let Some(symlink_target) = file_obj.get("symlink") {
                let target = symlink_target.as_str().ok_or_else(|| {
                    VfsError::Other(format!("Symlink target must be a string for '{}'", name))
                })?;
                vfs.symlink(target, &child_path)?;
            } else if let Some(contents) = file_obj.get("contents") {
                let encoding = file_obj.get("encoding")
                    .and_then(|v| v.as_str());

                let data = match (contents, encoding) {
                    (Value::String(s), Some("base64")) => {
                        // Base64-encoded binary content
                        crate::encoding::encode(s, "base64")
                            .map_err(|e| VfsError::Other(format!(
                                "Base64 decode error for '{}': {}", name, e
                            )))?
                    }
                    (Value::String(s), _) => s.as_bytes().to_vec(),
                    (Value::Array(arr), _) => {
                        // Byte array: [1, 2, 3, ...]
                        arr.iter()
                            .filter_map(|v| v.as_u64().map(|n| n as u8))
                            .collect()
                    }
                    _ => {
                        return Err(VfsError::Other(format!(
                            "Unsupported contents type for file '{}'", name
                        )));
                    }
                };
                vfs.write_file(&child_path, data)?;
            }
            // Apply metadata sidecars if present. Optional for
            // back-compat with snapshots produced before this
            // change — missing fields leave the inode at its
            // construction-time defaults.
            apply_metadata(vfs, &child_path, file_obj)?;
        } else if let Some(dir_val) = node_obj.get("directory") {
            vfs.mkdir(&child_path, false)?;
            import_value(vfs, dir_val, &child_path)?;
            apply_metadata(vfs, &child_path, node_obj)?;
        }
    }

    Ok(())
}

/// Apply optional mode + mtime fields from a tree-export object
/// onto the inode at `path`. Silently ignores missing fields so
/// snapshots from older exporters round-trip unchanged.
fn apply_metadata(vfs: &mut Vfs, path: &str, obj: &serde_json::Map<String, Value>) -> Result<(), VfsError> {
    if let Some(mode_val) = obj.get("mode") {
        if let Some(mode) = mode_val.as_u64() {
            // u32 fits — POSIX modes are at most 0o7777 in
            // practice, well within u32 range.
            let _ = vfs.chmod(path, mode as u32);
        }
    }
    if let Some(mtime_val) = obj.get("mtime") {
        if let Some(mtime) = mtime_val.as_f64() {
            let _ = vfs.set_mtime(path, mtime);
        }
    }
    Ok(())
}
