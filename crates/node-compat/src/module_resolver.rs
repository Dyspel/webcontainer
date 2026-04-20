use webcontainer_vfs::Vfs;

/// Result of resolving a module specifier.
#[derive(Debug, Clone, PartialEq)]
pub enum ResolveResult {
    /// A built-in module (e.g., "fs", "path").
    Builtin(String),
    /// A file path in the VFS.
    File(String),
    /// Resolution failed.
    NotFound(String),
}

/// List of Node.js built-in module names.
const BUILTINS: &[&str] = &[
    "assert",
    "buffer",
    "child_process",
    "cluster",
    "console",
    "constants",
    "crypto",
    "dgram",
    "dns",
    "domain",
    "events",
    "fs",
    "fs/promises",
    "http",
    "http2",
    "https",
    "module",
    "net",
    "os",
    "path",
    "path/posix",
    "path/win32",
    "perf_hooks",
    "process",
    "punycode",
    "querystring",
    "readline",
    "repl",
    "stream",
    "stream/promises",
    "stream/web",
    "string_decoder",
    "sys",
    "timers",
    "timers/promises",
    "tls",
    "tty",
    "url",
    "util",
    "v8",
    "vm",
    "worker_threads",
    "zlib",
];

/// Check if a module specifier refers to a built-in module.
pub fn is_builtin(specifier: &str) -> bool {
    let name = specifier.strip_prefix("node:").unwrap_or(specifier);
    BUILTINS.contains(&name)
}

/// Resolve a module specifier following the Node.js module resolution algorithm.
///
/// `specifier`: the string from require("specifier")
/// `from_dir`: the directory of the file doing the require
/// `vfs`: the virtual filesystem
pub fn resolve(specifier: &str, from_dir: &str, vfs: &Vfs) -> ResolveResult {
    // 1. Built-in modules
    let bare = specifier.strip_prefix("node:").unwrap_or(specifier);
    if is_builtin(bare) {
        return ResolveResult::Builtin(bare.to_string());
    }

    // 2. Relative or absolute paths
    if specifier.starts_with("./") || specifier.starts_with("../") || specifier.starts_with('/') {
        let abs = if specifier.starts_with('/') {
            specifier.to_string()
        } else {
            format!("{}/{}", from_dir.trim_end_matches('/'), specifier)
        };
        let normalized = webcontainer_vfs::path::normalize(&abs);
        return resolve_file_or_dir(&normalized, vfs);
    }

    // 3. Package (node_modules) lookup
    resolve_node_modules(specifier, from_dir, vfs)
}

/// Try to resolve a path as a file, then as a directory.
fn resolve_file_or_dir(path: &str, vfs: &Vfs) -> ResolveResult {
    // Try exact path
    if is_file(path, vfs) {
        return ResolveResult::File(path.to_string());
    }

    // Try with extensions: .js, .json, .node, .mjs, .cjs
    for ext in &[".js", ".json", ".mjs", ".cjs", ".node"] {
        let with_ext = format!("{}{}", path, ext);
        if is_file(&with_ext, vfs) {
            return ResolveResult::File(with_ext);
        }
    }

    // Try as directory: look for package.json main, then index.js
    if let Some(resolved) = resolve_directory(path, vfs) {
        return ResolveResult::File(resolved);
    }

    ResolveResult::NotFound(format!("Cannot find module '{}'", path))
}

/// Resolve a directory: check package.json "main"/"module", then index.js.
fn resolve_directory(dir: &str, vfs: &Vfs) -> Option<String> {
    // Check package.json
    let pkg_path = format!("{}/package.json", dir);
    if let Ok(data) = vfs.read_file(&pkg_path) {
        if let Ok(pkg) = serde_json::from_slice::<serde_json::Value>(&data) {
            // Try "main" first (CJS entry), then "module" as fallback
            for field in &["main", "module"] {
                if let Some(main) = pkg.get(field).and_then(|v| v.as_str()) {
                    let main_path = format!("{}/{}", dir, main);
                    let normalized = webcontainer_vfs::path::normalize(&main_path);

                    if is_file(&normalized, vfs) {
                        return Some(normalized);
                    }
                    // Try with .js extension
                    let with_js = format!("{}.js", normalized);
                    if is_file(&with_js, vfs) {
                        return Some(with_js);
                    }
                    // Try as directory
                    let index = format!("{}/index.js", normalized);
                    if is_file(&index, vfs) {
                        return Some(index);
                    }
                }
            }

            // Try "exports" field (conditional exports).
            // Prefer CJS entries — if the resolved file ends in .mjs
            // or the package has "type": "module", fall back to "main"
            // which typically points to the CJS distribution.
            if let Some(exports) = pkg.get("exports") {
                if let Some(resolved) = resolve_exports(exports, dir, ".", vfs) {
                    // Accept CJS files (.cjs, .js without "type":"module") and
                    // Node-specific entries. Only skip pure ESM (.mjs or /esm/ paths).
                    let is_pure_esm = resolved.ends_with(".mjs")
                        || resolved.contains("/esm/");
                    // .cjs files are always CJS, even in "type":"module" packages
                    let is_cjs = resolved.ends_with(".cjs");
                    if is_cjs || !is_pure_esm {
                        return Some(resolved);
                    }
                    // Pure ESM entry — fall through to "main"
                }
            }
        }
    }

    // Fallback: index.{js,json,mjs,cjs}
    for ext in &["js", "json", "mjs", "cjs"] {
        let index = format!("{}/index.{}", dir, ext);
        if is_file(&index, vfs) {
            return Some(index);
        }
    }

    None
}

/// Resolve the "exports" field from package.json.
/// Handles string, object with "." entry, and conditional exports.
fn resolve_exports(
    exports: &serde_json::Value,
    pkg_dir: &str,
    subpath: &str,
    vfs: &Vfs,
) -> Option<String> {
    match exports {
        serde_json::Value::String(s) => {
            if subpath == "." {
                let full = format!("{}/{}", pkg_dir, s);
                let normalized = webcontainer_vfs::path::normalize(&full);
                if is_file(&normalized, vfs) {
                    return Some(normalized);
                }
            }
            None
        }
        serde_json::Value::Object(map) => {
            // Try exact subpath match
            if let Some(val) = map.get(subpath) {
                return resolve_export_value(val, pkg_dir, vfs);
            }
            // Try "." entry for the main export
            if subpath == "." {
                if let Some(val) = map.get(".") {
                    return resolve_export_value(val, pkg_dir, vfs);
                }
                // Try conditional exports: prefer CJS ("require") over ESM ("import")
                for key in &["require", "default", "node"] {
                    if let Some(val) = map.get(*key) {
                        return resolve_export_value(val, pkg_dir, vfs);
                    }
                }
            }
            None
        }
        _ => None,
    }
}

fn resolve_export_value(
    val: &serde_json::Value,
    pkg_dir: &str,
    vfs: &Vfs,
) -> Option<String> {
    match val {
        serde_json::Value::String(s) => {
            let full = format!("{}/{}", pkg_dir, s);
            let normalized = webcontainer_vfs::path::normalize(&full);
            if is_file(&normalized, vfs) {
                return Some(normalized);
            }
            None
        }
        serde_json::Value::Object(map) => {
            // Prefer CJS: try "require", "node", "default" — skip "import"
            // which points to ESM files our CJS runtime can't handle.
            for key in &["require", "node", "default"] {
                if let Some(v) = map.get(*key) {
                    if let Some(resolved) = resolve_export_value(v, pkg_dir, vfs) {
                        return Some(resolved);
                    }
                }
            }
            None
        }
        _ => None,
    }
}

/// Walk up the directory tree looking for node_modules.
fn resolve_node_modules(specifier: &str, from_dir: &str, vfs: &Vfs) -> ResolveResult {
    // Split scoped package: @scope/package/subpath → package name = @scope/package
    let (pkg_name, subpath) = split_package_specifier(specifier);

    let mut dir = from_dir.to_string();
    loop {
        let nm_path = format!("{}/node_modules/{}", dir, pkg_name);

        if vfs.exists(&nm_path) {
            if subpath.is_empty() {
                // Resolve the package entry point
                let result = resolve_file_or_dir(&nm_path, vfs);
                if !matches!(result, ResolveResult::NotFound(_)) {
                    return result;
                }
            } else {
                // Check the package's exports field for a matching subpath
                // FIRST (e.g. rollup's `./parseAst`). Packages like rollup
                // only expose subpaths through exports; bare file-tree
                // traversal won't find them.
                let pkg_json_path = format!("{}/package.json", nm_path);
                if let Ok(data) = vfs.read_file(&pkg_json_path) {
                    if let Ok(pkg) = serde_json::from_slice::<serde_json::Value>(&data) {
                        if let Some(exports) = pkg.get("exports") {
                            let exp_subpath = format!("./{}", subpath);
                            if let Some(resolved) = resolve_exports(exports, &nm_path, &exp_subpath, vfs) {
                                return ResolveResult::File(resolved);
                            }
                        }
                    }
                }
                // Fallback: literal path join + extension probing
                let full = format!("{}/{}", nm_path, subpath);
                let result = resolve_file_or_dir(&full, vfs);
                if !matches!(result, ResolveResult::NotFound(_)) {
                    return result;
                }
            }
        }

        // Go up one level
        if let Some(parent_end) = dir.rfind('/') {
            if parent_end == 0 {
                // We're at the root
                let nm_path = format!("/node_modules/{}", pkg_name);
                if vfs.exists(&nm_path) {
                    if subpath.is_empty() {
                        return resolve_file_or_dir(&nm_path, vfs);
                    } else {
                        let full = format!("{}/{}", nm_path, subpath);
                        return resolve_file_or_dir(&full, vfs);
                    }
                }
                break;
            }
            dir = dir[..parent_end].to_string();
        } else {
            break;
        }
    }

    ResolveResult::NotFound(format!("Cannot find module '{}'", specifier))
}

/// Split a package specifier into (package_name, subpath).
/// "@scope/pkg/sub/path" → ("@scope/pkg", "sub/path")
/// "pkg/sub/path" → ("pkg", "sub/path")
/// "pkg" → ("pkg", "")
fn split_package_specifier(specifier: &str) -> (&str, &str) {
    if specifier.starts_with('@') {
        // Scoped: @scope/package[/subpath]
        if let Some(first_slash) = specifier.find('/') {
            if let Some(second_slash) = specifier[first_slash + 1..].find('/') {
                let split = first_slash + 1 + second_slash;
                return (&specifier[..split], &specifier[split + 1..]);
            }
        }
        (specifier, "")
    } else {
        // Unscoped: package[/subpath]
        if let Some(slash) = specifier.find('/') {
            (&specifier[..slash], &specifier[slash + 1..])
        } else {
            (specifier, "")
        }
    }
}

/// Check if a path is a file in the VFS (not a directory).
fn is_file(path: &str, vfs: &Vfs) -> bool {
    vfs.resolve_path(path)
        .ok()
        .and_then(|id| vfs.get_inode(id))
        .map(|inode| inode.is_file())
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup_vfs() -> Vfs {
        let mut vfs = Vfs::new();
        vfs.mkdir("/project", false).ok();
        vfs.mkdir("/project/node_modules", false).ok();
        vfs.mkdir("/project/node_modules/foo", false).ok();
        vfs.write_file(
            "/project/node_modules/foo/index.js",
            b"module.exports = 'foo'".to_vec(),
        )
        .ok();
        vfs.write_file(
            "/project/node_modules/foo/package.json",
            br#"{"name":"foo","version":"1.0.0","main":"index.js"}"#.to_vec(),
        )
        .ok();
        vfs.mkdir("/project/src", false).ok();
        vfs.write_file(
            "/project/src/app.js",
            b"const foo = require('foo')".to_vec(),
        )
        .ok();
        vfs.write_file(
            "/project/src/utils.js",
            b"module.exports = { hello: 'world' }".to_vec(),
        )
        .ok();
        vfs
    }

    #[test]
    fn test_resolve_builtin() {
        let vfs = Vfs::new();
        assert_eq!(
            resolve("fs", "/project", &vfs),
            ResolveResult::Builtin("fs".to_string())
        );
        assert_eq!(
            resolve("node:path", "/project", &vfs),
            ResolveResult::Builtin("path".to_string())
        );
    }

    #[test]
    fn test_resolve_relative() {
        let vfs = setup_vfs();
        assert_eq!(
            resolve("./utils.js", "/project/src", &vfs),
            ResolveResult::File("/project/src/utils.js".to_string())
        );
    }

    #[test]
    fn test_resolve_relative_no_extension() {
        let vfs = setup_vfs();
        assert_eq!(
            resolve("./utils", "/project/src", &vfs),
            ResolveResult::File("/project/src/utils.js".to_string())
        );
    }

    #[test]
    fn test_resolve_node_modules() {
        let vfs = setup_vfs();
        assert_eq!(
            resolve("foo", "/project/src", &vfs),
            ResolveResult::File("/project/node_modules/foo/index.js".to_string())
        );
    }

    #[test]
    fn test_resolve_not_found() {
        let vfs = setup_vfs();
        match resolve("nonexistent", "/project/src", &vfs) {
            ResolveResult::NotFound(_) => {}
            other => panic!("Expected NotFound, got {:?}", other),
        }
    }

    #[test]
    fn test_resolve_directory_index() {
        let mut vfs = Vfs::new();
        vfs.mkdir("/project", false).ok();
        vfs.mkdir("/project/lib", false).ok();
        vfs.write_file("/project/lib/index.js", b"module.exports = {}".to_vec()).ok();

        assert_eq!(
            resolve("./lib", "/project", &vfs),
            ResolveResult::File("/project/lib/index.js".to_string())
        );
    }

    #[test]
    fn test_resolve_package_exports() {
        let mut vfs = Vfs::new();
        vfs.mkdir("/project", false).ok();
        vfs.mkdir("/project/node_modules", false).ok();
        vfs.mkdir("/project/node_modules/bar", false).ok();
        vfs.mkdir("/project/node_modules/bar/dist", false).ok();
        vfs.write_file(
            "/project/node_modules/bar/dist/index.cjs",
            b"module.exports = 'bar'".to_vec(),
        )
        .ok();
        vfs.write_file(
            "/project/node_modules/bar/package.json",
            br#"{"name":"bar","exports":{".":{"require":"./dist/index.cjs","import":"./dist/index.mjs"}}}"#.to_vec(),
        )
        .ok();

        assert_eq!(
            resolve("bar", "/project", &vfs),
            ResolveResult::File("/project/node_modules/bar/dist/index.cjs".to_string())
        );
    }

    #[test]
    fn test_split_package_specifier() {
        assert_eq!(split_package_specifier("foo"), ("foo", ""));
        assert_eq!(split_package_specifier("foo/bar"), ("foo", "bar"));
        assert_eq!(split_package_specifier("@scope/pkg"), ("@scope/pkg", ""));
        assert_eq!(
            split_package_specifier("@scope/pkg/dist/index.js"),
            ("@scope/pkg", "dist/index.js")
        );
    }

    #[test]
    fn test_is_builtin() {
        assert!(is_builtin("fs"));
        assert!(is_builtin("node:path"));
        assert!(is_builtin("events"));
        assert!(!is_builtin("express"));
        assert!(!is_builtin("foo"));
    }
}
