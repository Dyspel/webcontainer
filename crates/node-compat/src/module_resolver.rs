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
            // Our runtime handles ESM via AST→CJS transform, so we
            // accept .mjs / ESM-only entries rather than routing
            // around them. An earlier version skipped ESM outputs to
            // force CJS fallbacks, but that meant packages shipping
            // ESM-only exports became unresolvable.
            if let Some(exports) = pkg.get("exports") {
                if let Some(resolved) = resolve_exports(exports, dir, ".", vfs) {
                    return Some(resolved);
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

/// Conditions this runtime satisfies when resolving `exports`.
///
/// Order matters only as a fallback — the spec says the first
/// matching key *in the package.json's declared order* wins, and
/// serde_json without `preserve_order` stores objects in an
/// unspecified order (BTreeMap, i.e. alphabetical). Real registries
/// almost always list conditions in an intuitive order anyway, and
/// we apply a priority list as a deterministic tiebreaker:
///
///   1. `node`  — we implement Node builtins; prefer Node-flavoured entries
///   2. `import`— our AST transform handles ESM, so prefer real ESM
///   3. `require`— CJS is the common fallback
///   4. `browser`— some packages ship a browser-only build
///   5. `development`— kept for dev tooling (vite, plugin-react)
///   6. `default`— universal fallback
///
/// `production` is intentionally omitted — dev servers we target
/// (Vite, Next.js, Astro) run in `development` mode at boot. Pushing
/// that behind an explicit knob is future work.
const ACTIVE_CONDITIONS: &[&str] = &[
    "node",
    "import",
    "require",
    "browser",
    "development",
    "default",
];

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
            // Exact subpath match — only valid when the outer map is
            // a subpath map (keys start with "."). Condition keys
            // like "import" at the outer level don't apply here.
            let is_subpath_map = map.keys().any(|k| k == "." || k.starts_with("./"));
            if is_subpath_map {
                if let Some(val) = map.get(subpath) {
                    return resolve_export_value(val, pkg_dir, vfs);
                }
                // Pattern subpath: try matching `./foo/*` entries
                if let Some(resolved) = resolve_subpath_pattern(map, subpath, pkg_dir, vfs) {
                    return Some(resolved);
                }
            } else if subpath == "." {
                // No subpath keys — the outer map IS the condition
                // map for the main export.
                return resolve_export_value(exports, pkg_dir, vfs);
            }
            None
        }
        _ => None,
    }
}

/// Resolve a subpath against pattern entries like `"./dist/*": "./dist/*.js"`.
fn resolve_subpath_pattern(
    map: &serde_json::Map<String, serde_json::Value>,
    subpath: &str,
    pkg_dir: &str,
    vfs: &Vfs,
) -> Option<String> {
    for (key, val) in map {
        if let Some(star_idx) = key.find('*') {
            let prefix = &key[..star_idx];
            let suffix = &key[star_idx + 1..];
            if subpath.starts_with(prefix) && subpath.ends_with(suffix) {
                let middle = &subpath[prefix.len()..subpath.len() - suffix.len()];
                let replaced = substitute_star(val, middle);
                if let Some(resolved) = resolve_export_value(&replaced, pkg_dir, vfs) {
                    return Some(resolved);
                }
            }
        }
    }
    None
}

/// Replace every `*` in string leaves of the value with `middle`.
fn substitute_star(val: &serde_json::Value, middle: &str) -> serde_json::Value {
    match val {
        serde_json::Value::String(s) => serde_json::Value::String(s.replace('*', middle)),
        serde_json::Value::Object(m) => serde_json::Value::Object(
            m.iter()
                .map(|(k, v)| (k.clone(), substitute_star(v, middle)))
                .collect(),
        ),
        serde_json::Value::Array(a) => {
            serde_json::Value::Array(a.iter().map(|v| substitute_star(v, middle)).collect())
        }
        _ => val.clone(),
    }
}

fn resolve_export_value(val: &serde_json::Value, pkg_dir: &str, vfs: &Vfs) -> Option<String> {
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
            for key in ACTIVE_CONDITIONS {
                if let Some(v) = map.get(*key) {
                    if let Some(resolved) = resolve_export_value(v, pkg_dir, vfs) {
                        return Some(resolved);
                    }
                }
            }
            None
        }
        serde_json::Value::Array(arr) => {
            // Array values mean "try each in order" — used in a few
            // packages to express fallback paths.
            for v in arr {
                if let Some(resolved) = resolve_export_value(v, pkg_dir, vfs) {
                    return Some(resolved);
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

    // Before walking node_modules, see if a workspace sibling satisfies
    // the request. In a pnpm/yarn/npm workspaces layout, the root
    // package.json's `workspaces` field lists glob patterns pointing to
    // sibling package directories. If any of those siblings declares
    // this package name, we resolve against it directly — matching
    // what `workspace:*` dependencies do at install time in the real
    // tooling.
    if let Some(resolved) = resolve_via_workspace(pkg_name, subpath, from_dir, vfs) {
        return ResolveResult::File(resolved);
    }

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
                            if let Some(resolved) =
                                resolve_exports(exports, &nm_path, &exp_subpath, vfs)
                            {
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
/// Walk up from `from_dir` looking for a package.json with a
/// `workspaces` field. If found, expand its glob entries into
/// concrete sibling directories and check each for a package.json
/// whose `name` matches `pkg_name`. Returns the resolved file path on
/// match. Supports npm-style `["packages/*"]`, pnpm-style `pnpm-
/// workspace.yaml` isn't parsed yet — most real projects we care
/// about use the package.json form.
fn resolve_via_workspace(
    pkg_name: &str,
    subpath: &str,
    from_dir: &str,
    vfs: &Vfs,
) -> Option<String> {
    let mut dir = from_dir.to_string();
    loop {
        let pkg_json = format!("{}/package.json", dir);
        if let Ok(data) = vfs.read_file(&pkg_json) {
            if let Ok(pkg) = serde_json::from_slice::<serde_json::Value>(&data) {
                let patterns = extract_workspace_patterns(&pkg);
                if !patterns.is_empty() {
                    for dir_candidate in expand_workspace_patterns(&dir, &patterns, vfs) {
                        let sibling_pkg_json = format!("{}/package.json", dir_candidate);
                        if let Ok(sdata) = vfs.read_file(&sibling_pkg_json) {
                            if let Ok(spkg) = serde_json::from_slice::<serde_json::Value>(&sdata) {
                                if spkg.get("name").and_then(|v| v.as_str()) == Some(pkg_name) {
                                    // Route through the same directory
                                    // resolver the node_modules walk
                                    // uses so `exports`/`main`/`index`
                                    // paths all work.
                                    if subpath.is_empty() {
                                        if let Some(r) = resolve_directory(&dir_candidate, vfs) {
                                            return Some(r);
                                        }
                                    } else {
                                        if let Some(exports) = spkg.get("exports") {
                                            let exp = format!("./{}", subpath);
                                            if let Some(r) =
                                                resolve_exports(exports, &dir_candidate, &exp, vfs)
                                            {
                                                return Some(r);
                                            }
                                        }
                                        let full = format!("{}/{}", dir_candidate, subpath);
                                        if let ResolveResult::File(p) =
                                            resolve_file_or_dir(&full, vfs)
                                        {
                                            return Some(p);
                                        }
                                    }
                                    return None;
                                }
                            }
                        }
                    }
                }
            }
        }
        if let Some(parent_end) = dir.rfind('/') {
            if parent_end == 0 {
                break;
            }
            dir = dir[..parent_end].to_string();
        } else {
            break;
        }
    }
    None
}

/// Extract workspace glob patterns from a package.json.
/// Accepts both `"workspaces": ["a", "b"]` and `"workspaces": { "packages": [...] }`.
fn extract_workspace_patterns(pkg: &serde_json::Value) -> Vec<String> {
    let ws = match pkg.get("workspaces") {
        Some(v) => v,
        None => return vec![],
    };
    if let Some(arr) = ws.as_array() {
        return arr
            .iter()
            .filter_map(|v| v.as_str().map(String::from))
            .collect();
    }
    if let Some(obj) = ws.as_object() {
        if let Some(packages) = obj.get("packages").and_then(|v| v.as_array()) {
            return packages
                .iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect();
        }
    }
    vec![]
}

/// Expand patterns like "packages/*" or "apps/web" into concrete
/// directory paths under `root`. We handle:
///  - literal path: returned as-is if it exists
///  - trailing `/*`: every immediate child directory
///  - nested `/**/*`: treated like `/*` (real npm collapses these)
fn expand_workspace_patterns(root: &str, patterns: &[String], vfs: &Vfs) -> Vec<String> {
    let mut out = vec![];
    for p in patterns {
        if let Some(prefix) = p.strip_suffix("/*") {
            let base = format!("{}/{}", root, prefix.trim_start_matches("./"));
            if let Ok(entries) = vfs.readdir(&base) {
                for entry in entries {
                    let full = format!("{}/{}", base, entry);
                    if vfs.exists(&full) {
                        out.push(full);
                    }
                }
            }
        } else {
            // Literal path (may or may not end in /**/*, which we
            // normalize to just the base for simplicity).
            let base = p
                .trim_start_matches("./")
                .trim_end_matches("/**/*")
                .trim_end_matches("/**");
            let full = format!("{}/{}", root, base);
            if vfs.exists(&full) {
                out.push(full);
            }
        }
    }
    out
}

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
        vfs.write_file("/project/lib/index.js", b"module.exports = {}".to_vec())
            .ok();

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

    #[test]
    fn test_resolve_exports_prefers_import_when_both_exist() {
        // Both import (ESM) and require (CJS) point at existing files.
        // Our runtime handles ESM, so import wins over require.
        let mut vfs = Vfs::new();
        vfs.mkdir("/p/node_modules/baz/dist", true).ok();
        vfs.write_file(
            "/p/node_modules/baz/dist/index.mjs",
            b"export const x=1".to_vec(),
        )
        .ok();
        vfs.write_file(
            "/p/node_modules/baz/dist/index.cjs",
            b"module.exports={x:1}".to_vec(),
        )
        .ok();
        vfs.write_file(
            "/p/node_modules/baz/package.json",
            br#"{"name":"baz","exports":{".":{"require":"./dist/index.cjs","import":"./dist/index.mjs"}}}"#.to_vec(),
        ).ok();
        assert_eq!(
            resolve("baz", "/p", &vfs),
            ResolveResult::File("/p/node_modules/baz/dist/index.mjs".to_string())
        );
    }

    #[test]
    fn test_resolve_exports_browser_condition() {
        // A package that ships a browser-specific entry should be
        // picked when the browser condition is active.
        let mut vfs = Vfs::new();
        vfs.mkdir("/p/node_modules/pkg", true).ok();
        vfs.write_file(
            "/p/node_modules/pkg/browser.js",
            b"module.exports={w:'b'}".to_vec(),
        )
        .ok();
        vfs.write_file(
            "/p/node_modules/pkg/node.js",
            b"module.exports={w:'n'}".to_vec(),
        )
        .ok();
        vfs.write_file(
            "/p/node_modules/pkg/package.json",
            br#"{"name":"pkg","exports":{".":{"browser":"./browser.js","node":"./node.js"}}}"#
                .to_vec(),
        )
        .ok();
        // `node` is first in ACTIVE_CONDITIONS; it wins since the file
        // exists. If only the browser entry existed, the browser path
        // would be taken.
        assert_eq!(
            resolve("pkg", "/p", &vfs),
            ResolveResult::File("/p/node_modules/pkg/node.js".to_string())
        );

        let mut vfs2 = Vfs::new();
        vfs2.mkdir("/p/node_modules/pkg", true).ok();
        vfs2.write_file(
            "/p/node_modules/pkg/browser.js",
            b"module.exports={}".to_vec(),
        )
        .ok();
        vfs2.write_file(
            "/p/node_modules/pkg/package.json",
            br#"{"name":"pkg","exports":{".":{"browser":"./browser.js"}}}"#.to_vec(),
        )
        .ok();
        assert_eq!(
            resolve("pkg", "/p", &vfs2),
            ResolveResult::File("/p/node_modules/pkg/browser.js".to_string())
        );
    }

    #[test]
    fn test_resolve_exports_pattern_match() {
        // `"./dist/*": "./dist/*.js"` — a subpath like `./dist/foo`
        // resolves to `./dist/foo.js`.
        let mut vfs = Vfs::new();
        vfs.mkdir("/p/node_modules/pat/dist", true).ok();
        vfs.write_file(
            "/p/node_modules/pat/dist/foo.js",
            b"module.exports={}".to_vec(),
        )
        .ok();
        vfs.write_file(
            "/p/node_modules/pat/package.json",
            br#"{"name":"pat","exports":{"./dist/*":"./dist/*.js"}}"#.to_vec(),
        )
        .ok();
        assert_eq!(
            resolve("pat/dist/foo", "/p", &vfs),
            ResolveResult::File("/p/node_modules/pat/dist/foo.js".to_string())
        );
    }

    #[test]
    fn test_resolve_exports_development_condition() {
        // Vite-style: expose a dev build behind the `development`
        // condition. Our resolver treats `development` as active.
        let mut vfs = Vfs::new();
        vfs.mkdir("/p/node_modules/vp/dev", true).ok();
        vfs.write_file(
            "/p/node_modules/vp/dev/index.js",
            b"module.exports={}".to_vec(),
        )
        .ok();
        vfs.write_file(
            "/p/node_modules/vp/package.json",
            br#"{"name":"vp","exports":{".":{"development":"./dev/index.js"}}}"#.to_vec(),
        )
        .ok();
        assert_eq!(
            resolve("vp", "/p", &vfs),
            ResolveResult::File("/p/node_modules/vp/dev/index.js".to_string())
        );
    }

    #[test]
    fn test_resolve_via_workspaces_array() {
        // Monorepo root with `"workspaces": ["packages/*"]`. A sibling
        // package `@acme/core` should resolve without a node_modules
        // entry.
        let mut vfs = Vfs::new();
        vfs.mkdir("/mono/packages/core", true).ok();
        vfs.mkdir("/mono/packages/app", true).ok();
        vfs.write_file(
            "/mono/package.json",
            br#"{"name":"mono","private":true,"workspaces":["packages/*"]}"#.to_vec(),
        )
        .ok();
        vfs.write_file(
            "/mono/packages/core/package.json",
            br#"{"name":"@acme/core","main":"index.js"}"#.to_vec(),
        )
        .ok();
        vfs.write_file(
            "/mono/packages/core/index.js",
            b"module.exports='core'".to_vec(),
        )
        .ok();
        vfs.write_file(
            "/mono/packages/app/package.json",
            br#"{"name":"app"}"#.to_vec(),
        )
        .ok();

        assert_eq!(
            resolve("@acme/core", "/mono/packages/app", &vfs),
            ResolveResult::File("/mono/packages/core/index.js".to_string())
        );
    }

    #[test]
    fn test_resolve_via_workspaces_object_form() {
        // `"workspaces": { "packages": [...] }` — yarn classic style.
        let mut vfs = Vfs::new();
        vfs.mkdir("/m/libs/shared/dist", true).ok();
        vfs.mkdir("/m/apps/web", true).ok();
        vfs.write_file(
            "/m/package.json",
            br#"{"name":"m","workspaces":{"packages":["libs/*","apps/*"]}}"#.to_vec(),
        )
        .ok();
        vfs.write_file(
            "/m/libs/shared/package.json",
            br#"{"name":"shared","main":"./dist/index.js"}"#.to_vec(),
        )
        .ok();
        vfs.write_file(
            "/m/libs/shared/dist/index.js",
            b"module.exports={}".to_vec(),
        )
        .ok();
        vfs.write_file("/m/apps/web/package.json", br#"{"name":"web"}"#.to_vec())
            .ok();

        assert_eq!(
            resolve("shared", "/m/apps/web", &vfs),
            ResolveResult::File("/m/libs/shared/dist/index.js".to_string())
        );
    }

    #[test]
    fn test_resolve_via_workspaces_subpath_exports() {
        // A workspace sibling that exposes a subpath through exports.
        let mut vfs = Vfs::new();
        vfs.mkdir("/r/packages/util/src", true).ok();
        vfs.write_file(
            "/r/package.json",
            br#"{"name":"r","workspaces":["packages/*"]}"#.to_vec(),
        )
        .ok();
        vfs.write_file(
            "/r/packages/util/package.json",
            br#"{"name":"util","exports":{"./fast":"./src/fast.js"}}"#.to_vec(),
        )
        .ok();
        vfs.write_file("/r/packages/util/src/fast.js", b"module.exports=1".to_vec())
            .ok();

        assert_eq!(
            resolve("util/fast", "/r", &vfs),
            ResolveResult::File("/r/packages/util/src/fast.js".to_string())
        );
    }

    #[test]
    fn test_resolve_exports_array_fallback() {
        // When a condition's value is an array, try each entry in
        // order until one resolves to a real file.
        let mut vfs = Vfs::new();
        vfs.mkdir("/p/node_modules/arr/dist", true).ok();
        vfs.write_file(
            "/p/node_modules/arr/dist/b.js",
            b"module.exports={}".to_vec(),
        )
        .ok();
        vfs.write_file(
            "/p/node_modules/arr/package.json",
            br#"{"name":"arr","exports":{".":["./does-not-exist.js","./dist/b.js"]}}"#.to_vec(),
        )
        .ok();
        assert_eq!(
            resolve("arr", "/p", &vfs),
            ResolveResult::File("/p/node_modules/arr/dist/b.js".to_string())
        );
    }
}
