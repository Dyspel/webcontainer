use wasm_bindgen::prelude::*;
use webcontainer_network::{HttpRouter, PortRegistry, TcpStack};
use webcontainer_node_compat::module_resolver;
use webcontainer_package::registry::PackageJson;
use webcontainer_package::resolver::{self as pkg_resolver, MetadataStore};
use webcontainer_process::Environment;
use webcontainer_process::ProcessTable;
use webcontainer_shell::executor::{self, ShellContext};
use webcontainer_vfs::tree_export;
use webcontainer_vfs::tree_import;
use webcontainer_vfs::Vfs;
use webcontainer_vfs::{SnapshotStore, VfsDiff};

mod boot;

/// Resource limits for the kernel.
#[derive(Clone)]
pub struct ResourceLimits {
    pub max_processes: u32,
    pub max_files: u64,
    pub max_file_size: u64,
    pub max_total_size: u64,
    pub max_path_length: usize,
    pub max_open_ports: u16,
}

impl Default for ResourceLimits {
    fn default() -> Self {
        Self {
            max_processes: 64,
            max_files: 100_000,
            // Per-file cap. Production fixtures legitimately ship large
            // prebuilt binaries — biome CLI is ~56 MB, sharp's libvips
            // is ~80 MB, swc/esbuild platform binaries 10-50 MB,
            // electron prebuilds 200 MB+. The kernel must accept these
            // verbatim into the VFS or `node_modules` mounts fail with
            // truncation rather than a useful error. 512 MB covers the
            // realistic worst case while leaving headroom inside the
            // wasm32 4 GB linear-memory ceiling.
            max_file_size: 512 * 1024 * 1024,
            // Total VFS cap. Not currently enforced by the VFS layer —
            // tracked for stats only. wasm32 caps linear memory at 4 GB,
            // so 3 GB leaves room for kernel/process state.
            max_total_size: 3 * 1024 * 1024 * 1024,
            max_path_length: 4096,
            max_open_ports: 100,
        }
    }
}

/// The main kernel instance, holding all subsystem state.
#[wasm_bindgen]
pub struct Kernel {
    vfs: Vfs,
    process_table: ProcessTable,
    port_registry: PortRegistry,
    tcp_stack: TcpStack,
    http_router: HttpRouter,
    workdir: String,
    limits: ResourceLimits,
    /// Copy-on-write filesystem snapshots (see webcontainer_vfs::snapshot).
    snapshots: SnapshotStore,
}

fn diff_json(diff: &VfsDiff) -> String {
    serde_json::json!({
        "added": diff.added,
        "modified": diff.modified,
        "deleted": diff.deleted,
    })
    .to_string()
}

fn now_ms() -> f64 {
    #[cfg(target_arch = "wasm32")]
    {
        js_sys::Date::now()
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        0.0
    }
}

#[wasm_bindgen]
impl Kernel {
    /// Initialize a new kernel instance.
    #[wasm_bindgen(constructor)]
    pub fn new(workdir_name: Option<String>) -> Result<Kernel, JsValue> {
        // Set up panic hook for better error messages
        console_error_panic_hook::set_once();

        let workdir_name = workdir_name.unwrap_or_else(|| "project".to_string());
        let workdir = format!("/home/{}", workdir_name);

        let mut vfs = Vfs::new();

        // Create default directory structure
        vfs.mkdir("/home", false)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        vfs.mkdir(&workdir, false)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        vfs.mkdir("/tmp", false)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        vfs.mkdir("/usr", false)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        vfs.mkdir("/usr/local", false)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        vfs.mkdir("/usr/local/bin", false)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;

        Ok(Kernel {
            vfs,
            process_table: ProcessTable::new(),
            port_registry: PortRegistry::new(),
            tcp_stack: TcpStack::new(),
            http_router: HttpRouter::new(),
            workdir,
            limits: ResourceLimits::default(),
            snapshots: SnapshotStore::new(),
        })
    }

    /// Get the working directory path.
    #[wasm_bindgen(getter)]
    pub fn workdir(&self) -> String {
        self.workdir.clone()
    }

    // -- Filesystem operations --

    /// Read a file and return its contents as bytes.
    pub fn fs_read_file(&self, path: &str) -> Result<Vec<u8>, JsValue> {
        let abs_path = self.resolve_workdir_path(path);
        self.vfs
            .read_file(&abs_path)
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Read a file and return its contents as a UTF-8 string.
    pub fn fs_read_file_utf8(&self, path: &str) -> Result<String, JsValue> {
        let bytes = self.fs_read_file(path)?;
        String::from_utf8(bytes)
            .map_err(|e| JsValue::from_str(&format!("UTF-8 decode error: {}", e)))
    }

    /// Write data to a file.
    pub fn fs_write_file(&mut self, path: &str, data: &[u8]) -> Result<(), JsValue> {
        // Check file size limit
        if data.len() as u64 > self.limits.max_file_size {
            return Err(JsValue::from_str(&format!(
                "EFBIG: file too large ({} bytes, max {})",
                data.len(),
                self.limits.max_file_size
            )));
        }
        // Check path length limit
        if path.len() > self.limits.max_path_length {
            return Err(JsValue::from_str(&format!(
                "ENAMETOOLONG: path too long ({} chars, max {})",
                path.len(),
                self.limits.max_path_length
            )));
        }
        let abs_path = self.resolve_workdir_path(path);
        self.vfs
            .write_file(&abs_path, data.to_vec())
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Write a string to a file.
    pub fn fs_write_file_str(&mut self, path: &str, data: &str) -> Result<(), JsValue> {
        self.fs_write_file(path, data.as_bytes())
    }

    /// Read directory entries as a JSON array of names.
    pub fn fs_readdir(&self, path: &str) -> Result<String, JsValue> {
        let abs_path = self.resolve_workdir_path(path);
        let entries = self
            .vfs
            .readdir(&abs_path)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        serde_json::to_string(&entries).map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Read directory entries with types as JSON.
    pub fn fs_readdir_with_types(&self, path: &str) -> Result<String, JsValue> {
        let abs_path = self.resolve_workdir_path(path);
        let entries = self
            .vfs
            .readdir_with_types(&abs_path)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;

        let json_entries: Vec<serde_json::Value> = entries
            .iter()
            .map(|e| {
                serde_json::json!({
                    "name": e.name,
                    "isFile": e.is_file,
                    "isDirectory": e.is_directory,
                    "isSymlink": e.is_symlink,
                })
            })
            .collect();

        serde_json::to_string(&json_entries).map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Create a directory.
    pub fn fs_mkdir(&mut self, path: &str, recursive: bool) -> Result<(), JsValue> {
        let abs_path = self.resolve_workdir_path(path);
        self.vfs
            .mkdir(&abs_path, recursive)
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Remove a file or directory.
    pub fn fs_rm(&mut self, path: &str, recursive: bool) -> Result<(), JsValue> {
        let abs_path = self.resolve_workdir_path(path);
        self.vfs
            .rm(&abs_path, recursive)
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Rename a file or directory.
    pub fn fs_rename(&mut self, old_path: &str, new_path: &str) -> Result<(), JsValue> {
        let old_abs = self.resolve_workdir_path(old_path);
        let new_abs = self.resolve_workdir_path(new_path);
        self.vfs
            .rename(&old_abs, &new_abs)
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Check if a path exists.
    pub fn fs_exists(&self, path: &str) -> bool {
        let abs_path = self.resolve_workdir_path(path);
        self.vfs.exists(&abs_path)
    }

    /// Create a symlink from `link_path` pointing to `target`.
    pub fn fs_symlink(&mut self, target: &str, link_path: &str) -> Result<(), JsValue> {
        let abs_link = self.resolve_workdir_path(link_path);
        self.vfs
            .symlink(target, &abs_link)
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Read the target of a symlink without following it.
    pub fn fs_readlink(&self, path: &str) -> Result<String, JsValue> {
        let abs = self.resolve_workdir_path(path);
        self.vfs
            .readlink(&abs)
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Set an extended attribute on the file at `path`. Value is
    /// the UTF-8 encoding of the supplied string. Callers that
    /// need raw bytes can pre-encode with TextDecoder('latin1') or
    /// equivalent for round-trip-safe transport across the JS↔WASM
    /// boundary.
    pub fn fs_setxattr(&mut self, path: &str, name: &str, value: &str) -> Result<(), JsValue> {
        let abs = self.resolve_workdir_path(path);
        self.vfs
            .setxattr(&abs, name, value.as_bytes().to_vec())
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Get an extended attribute. Returns Some(string) when set,
    /// None when the key isn't present. Empty value round-trips
    /// as Some("").
    pub fn fs_getxattr(&self, path: &str, name: &str) -> Result<Option<String>, JsValue> {
        let abs = self.resolve_workdir_path(path);
        match self.vfs.getxattr(&abs, name) {
            Ok(Some(bytes)) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
            Ok(None) => Ok(None),
            Err(e) => Err(JsValue::from_str(&e.to_string())),
        }
    }

    /// List xattr names on the inode at `path`. JSON array string.
    pub fn fs_listxattr(&self, path: &str) -> Result<String, JsValue> {
        let abs = self.resolve_workdir_path(path);
        let names = self
            .vfs
            .listxattr(&abs)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        serde_json::to_string(&names).map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Remove an xattr. Returns true when a value was removed.
    pub fn fs_removexattr(&mut self, path: &str, name: &str) -> Result<bool, JsValue> {
        let abs = self.resolve_workdir_path(path);
        self.vfs
            .removexattr(&abs, name)
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    // -- Mount/Export --

    /// Mount a FileSystemTree JSON into the filesystem.
    pub fn mount(&mut self, tree_json: &str, mount_point: Option<String>) -> Result<(), JsValue> {
        let mount = mount_point.unwrap_or_else(|| self.workdir.clone());
        tree_import::import_tree(&mut self.vfs, tree_json, &mount)
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Export a subtree as FileSystemTree JSON.
    pub fn export(&self, path: Option<String>) -> Result<String, JsValue> {
        let export_path = path.unwrap_or_else(|| self.workdir.clone());
        tree_export::export_tree(&self.vfs, &export_path)
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    // -- Snapshots and forks --

    /// Snapshot the whole filesystem. O(1): the snapshot shares every
    /// inode and every file's bytes with the live tree until either side
    /// writes. Returns the snapshot's id.
    pub fn fs_snapshot(&mut self, label: Option<String>) -> u32 {
        self.snapshots.take(&self.vfs, label, now_ms())
    }

    /// Roll the filesystem back to snapshot `id`, which stays available.
    /// Returns the paths the restore changed as JSON
    /// `{added, modified, deleted}`, seen from the tree before the call.
    pub fn fs_snapshot_restore(&mut self, id: u32) -> Result<String, JsValue> {
        let snapshot = self
            .snapshots
            .get(id)
            .map(|entry| entry.snapshot.clone())
            .ok_or_else(|| JsValue::from_str(&format!("ENOENT: no snapshot {}", id)))?;
        Ok(diff_json(&self.vfs.restore(&snapshot)))
    }

    /// Paths changed since snapshot `id` as JSON `{added, modified,
    /// deleted}`, optionally only those at or under `path`.
    pub fn fs_snapshot_diff(&self, id: u32, path: Option<String>) -> Result<String, JsValue> {
        let entry = self
            .snapshots
            .get(id)
            .ok_or_else(|| JsValue::from_str(&format!("ENOENT: no snapshot {}", id)))?;
        let mut diff = self.vfs.diff_since(&entry.snapshot);
        if let Some(path) = path {
            diff.retain_under(&webcontainer_vfs::path::normalize(
                &self.resolve_workdir_path(&path),
            ));
        }
        Ok(diff_json(&diff))
    }

    /// Forget snapshot `id`, releasing what only it referenced.
    pub fn fs_snapshot_delete(&mut self, id: u32) -> bool {
        self.snapshots.delete(id)
    }

    /// All snapshots, oldest first, as JSON
    /// `[{id, label, createdAt, inodes}]`.
    pub fn fs_snapshot_list(&self) -> String {
        let list: Vec<serde_json::Value> = self
            .snapshots
            .list()
            .map(|entry| {
                serde_json::json!({
                    "id": entry.id,
                    "label": entry.label,
                    "createdAt": entry.created_at,
                    "inodes": entry.snapshot.inode_count(),
                })
            })
            .collect();
        serde_json::Value::Array(list).to_string()
    }

    /// A new kernel whose filesystem starts as this one's (or as snapshot
    /// `snapshot_id`'s). O(1): the two share the tree copy-on-write. Only
    /// the filesystem is copied: the new kernel has no processes, ports or
    /// snapshots of its own yet. It keeps this kernel's workdir and limits.
    pub fn fork(&self, snapshot_id: Option<u32>) -> Result<Kernel, JsValue> {
        let vfs = match snapshot_id {
            Some(id) => {
                let entry = self
                    .snapshots
                    .get(id)
                    .ok_or_else(|| JsValue::from_str(&format!("ENOENT: no snapshot {}", id)))?;
                Vfs::from_snapshot(&entry.snapshot)
            }
            None => self.vfs.fork(),
        };
        Ok(Kernel {
            vfs,
            process_table: ProcessTable::new(),
            port_registry: PortRegistry::new(),
            tcp_stack: TcpStack::new(),
            http_router: HttpRouter::new(),
            workdir: self.workdir.clone(),
            limits: self.limits.clone(),
            snapshots: SnapshotStore::new(),
        })
    }

    /// Bytes of WASM linear memory in use by this module instance (all
    /// kernels in the realm share it). Linear memory only grows; freed
    /// blocks are reused by later allocations.
    pub fn memory_bytes(&self) -> f64 {
        #[cfg(target_arch = "wasm32")]
        {
            (core::arch::wasm32::memory_size(0) * 65536) as f64
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            0.0
        }
    }

    // -- Process management --

    /// Spawn a new process, returning its PID.
    pub fn process_spawn(
        &mut self,
        command: &str,
        args_json: &str,
        cwd: Option<String>,
        env_json: Option<String>,
    ) -> Result<u32, JsValue> {
        let args: Vec<String> =
            serde_json::from_str(args_json).map_err(|e| JsValue::from_str(&e.to_string()))?;

        let cwd = cwd.unwrap_or_else(|| self.workdir.clone());

        let mut env = Environment::with_defaults();
        if let Some(env_str) = env_json {
            let extra: std::collections::HashMap<String, String> =
                serde_json::from_str(&env_str).map_err(|e| JsValue::from_str(&e.to_string()))?;
            env.merge(&extra);
        }

        // Check process limit
        if self.process_table.count() >= self.limits.max_processes as usize {
            return Err(JsValue::from_str("EAGAIN: too many processes"));
        }

        let pid = self.process_table.spawn(
            command.to_string(),
            args,
            cwd,
            env,
            0, // ppid 0 = spawned from host
        );

        Ok(pid)
    }

    /// Kill a process. Its entry is reaped: nothing reads the state of a
    /// process after it ends, and a terminated entry counted against
    /// `max_processes` forever, so a container could start only 64 node
    /// or npm processes in its whole life (the 65th got EAGAIN).
    pub fn process_kill(&mut self, pid: u32) -> Result<(), JsValue> {
        self.process_table
            .kill_and_reap(pid)
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Set a process's exit code, and reap its entry (see `process_kill`).
    pub fn process_set_exit(&mut self, pid: u32, code: i32) -> Result<(), JsValue> {
        self.process_table
            .exit_and_reap(pid, code)
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    // -- Shell execution --

    /// Execute a shell command string and return JSON: {"stdout": "...", "exitCode": N}
    pub fn shell_execute(
        &mut self,
        input: &str,
        cwd: Option<String>,
        env_json: Option<String>,
    ) -> Result<String, JsValue> {
        let cwd = cwd.unwrap_or_else(|| self.workdir.clone());

        let mut env = std::collections::HashMap::new();
        let defaults = Environment::with_defaults();
        for (k, v) in defaults.iter() {
            env.insert(k.to_string(), v.to_string());
        }
        env.insert("HOME".to_string(), self.workdir.clone());
        env.insert("PWD".to_string(), cwd.clone());

        if let Some(env_str) = env_json {
            let extra: std::collections::HashMap<String, String> =
                serde_json::from_str(&env_str).map_err(|e| JsValue::from_str(&e.to_string()))?;
            env.extend(extra);
        }

        let mut ctx = ShellContext::new(env, cwd, &mut self.vfs);
        let output = executor::execute_split(input, &mut ctx);

        serde_json::to_string(&serde_json::json!({
            "stdout": output.stdout,
            "stderr": output.stderr,
            "exitCode": output.code,
        }))
        .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    // -- Package management --

    /// Resolve dependencies from a package.json string and registry metadata.
    /// Returns JSON with the fetch list (packages that need downloading).
    ///
    /// `package_json_str`: the project's package.json content
    /// `metadata_json`: JSON array of registry metadata for all referenced packages
    ///
    /// Returns: JSON `{ "packages": [...], "fetchList": [...] }`
    pub fn npm_resolve(
        &self,
        package_json_str: &str,
        metadata_json: &str,
    ) -> Result<String, JsValue> {
        let pkg_json: PackageJson = serde_json::from_str(package_json_str)
            .map_err(|e| JsValue::from_str(&format!("Invalid package.json: {}", e)))?;

        let store = MetadataStore::from_json(metadata_json)
            .map_err(|e| JsValue::from_str(&format!("Invalid metadata: {}", e)))?;

        // Combine dependencies and devDependencies
        let mut all_deps = pkg_json.dependencies.clone();
        all_deps.extend(pkg_json.dev_dependencies.clone());

        let tree =
            pkg_resolver::resolve_with_optional(&all_deps, &pkg_json.optional_dependencies, &store)
                .map_err(|e| JsValue::from_str(&e.to_string()))?;

        let fetch_list = pkg_resolver::get_fetch_list(&tree);

        // Build package list for the resolved tree. `bin` is included so
        // npm_install can write node_modules/.bin shims; without it,
        // `npm run <script>` can't find locally-installed CLI tools
        // (vite, tsc, jest, …).
        let packages: Vec<serde_json::Value> = tree
            .packages
            .values()
            .map(|p| {
                let bin: Vec<serde_json::Value> = p
                    .bin
                    .iter()
                    .map(|(name, path)| serde_json::json!([name, path]))
                    .collect();
                serde_json::json!({
                    "name": p.name,
                    "registryName": p.registry_name,
                    "version": p.version.to_string(),
                    "installPath": p.install_path,
                    "tarballUrl": p.tarball_url,
                    "bin": bin,
                })
            })
            .collect();

        serde_json::to_string(&serde_json::json!({
            "packages": packages,
            "fetchList": fetch_list,
        }))
        .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Install packages into the VFS.
    ///
    /// `resolve_result_json`: the output from npm_resolve
    /// `tarballs_json`: JSON object mapping "name@version" to base64-encoded tarball data
    ///
    /// Returns: JSON with install report
    pub fn npm_install(
        &mut self,
        resolve_result_json: &str,
        tarballs_b64_json: &str,
        project_root: Option<String>,
    ) -> Result<String, JsValue> {
        // Parse resolve result to rebuild the tree
        let resolve_result: serde_json::Value = serde_json::from_str(resolve_result_json)
            .map_err(|e| JsValue::from_str(&format!("Invalid resolve result: {}", e)))?;

        let packages = resolve_result["packages"]
            .as_array()
            .ok_or_else(|| JsValue::from_str("Missing packages array"))?;

        let mut tree = pkg_resolver::ResolvedTree::default();
        for pkg in packages {
            let name = pkg["name"].as_str().unwrap_or("").to_string();
            let version_str = pkg["version"].as_str().unwrap_or("0.0.0");
            let install_path = pkg["installPath"].as_str().unwrap_or("").to_string();
            let tarball_url = pkg["tarballUrl"].as_str().unwrap_or("").to_string();

            let version = version_str
                .parse()
                .map_err(|e: String| JsValue::from_str(&e))?;

            // Preserve the bin entries so node_modules/.bin shims are
            // written during install. Without this, `npm run <script>`
            // can't find locally-installed CLI tools.
            let bin: Vec<(String, String)> = pkg["bin"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|entry| {
                            let pair = entry.as_array()?;
                            let name = pair.first()?.as_str()?.to_string();
                            let path = pair.get(1)?.as_str()?.to_string();
                            Some((name, path))
                        })
                        .collect()
                })
                .unwrap_or_default();

            tree.packages.insert(
                install_path.clone(),
                pkg_resolver::ResolvedPackage {
                    registry_name: name.clone(),
                    name,
                    version,
                    tarball_url,
                    integrity: None,
                    dependencies: std::collections::HashMap::new(),
                    bin,
                    install_path,
                },
            );
        }

        // Parse base64-encoded tarballs
        let tarballs_map: std::collections::HashMap<String, String> =
            serde_json::from_str(tarballs_b64_json)
                .map_err(|e| JsValue::from_str(&format!("Invalid tarballs JSON: {}", e)))?;

        let mut tarballs = std::collections::HashMap::new();
        for (key, b64) in &tarballs_map {
            let data = base64_decode(b64).map_err(|e| {
                JsValue::from_str(&format!("Base64 decode error for {}: {}", key, e))
            })?;
            tarballs.insert(key.clone(), data);
        }

        // Honor the caller's project_root when provided so `npm install`
        // inside a sub-project directory lands its `node_modules` where
        // the caller's cwd points. Without this every install pooled
        // into the kernel's hardcoded workdir and cross-project Vite /
        // Next boots couldn't find their deps.
        let root = project_root.as_deref().unwrap_or(&self.workdir);
        let report =
            webcontainer_package::installer::install(&mut self.vfs, root, &tree, &tarballs)
                .map_err(|e| JsValue::from_str(&e.to_string()))?;

        Ok(serde_json::json!({
            "total": report.total,
            "installed": report.installed,
            "message": format!("added {} packages", report.installed),
        })
        .to_string())
    }

    // -- Port management --

    /// Register a port as in use.
    pub fn port_register(&mut self, port: u16, pid: u32, url: &str) -> bool {
        self.port_registry.register(port, pid, url.to_string())
    }

    /// Unregister a port.
    pub fn port_unregister(&mut self, port: u16) -> bool {
        self.port_registry.unregister(port).is_some()
    }

    // -- Node.js module resolution --

    /// Resolve a module specifier using the Node.js module resolution algorithm.
    /// Returns JSON: {"type": "builtin"|"file"|"notFound", "path": "..."}
    pub fn node_resolve(&self, specifier: &str, from_dir: &str) -> String {
        let result = module_resolver::resolve(specifier, from_dir, &self.vfs);
        match result {
            module_resolver::ResolveResult::Builtin(name) => {
                serde_json::json!({"type": "builtin", "path": name}).to_string()
            }
            module_resolver::ResolveResult::File(path) => {
                serde_json::json!({"type": "file", "path": path}).to_string()
            }
            module_resolver::ResolveResult::NotFound(msg) => {
                serde_json::json!({"type": "notFound", "path": "", "error": msg}).to_string()
            }
        }
    }

    /// Check if a specifier refers to a Node.js built-in module.
    pub fn node_is_builtin(&self, specifier: &str) -> bool {
        module_resolver::is_builtin(specifier)
    }

    // -- Network / HTTP routing --

    /// Start a TCP listener on a port (called by in-container servers).
    pub fn net_listen(&mut self, port: u16, pid: u32) -> Result<(), JsValue> {
        self.tcp_stack
            .listen(port, pid)
            .map_err(|e| JsValue::from_str(&e))?;
        // Also register in port registry
        let url = format!("http://localhost:{}", port);
        self.port_registry.register(port, pid, url);
        Ok(())
    }

    /// Stop listening on a port.
    pub fn net_unlisten(&mut self, port: u16) -> bool {
        self.tcp_stack.unlisten(port);
        self.port_registry.unregister(port).is_some()
    }

    /// Route an HTTP request to an in-container server.
    /// Returns a request ID that the Service Worker uses to match the response.
    ///
    /// `request_json`: JSON with {method, url, path, headers, body, port}
    pub fn net_route_request(&mut self, request_json: &str) -> Result<String, JsValue> {
        let val: serde_json::Value =
            serde_json::from_str(request_json).map_err(|e| JsValue::from_str(&e.to_string()))?;

        let port = val["port"].as_u64().unwrap_or(0) as u16;

        if !self.tcp_stack.has_listener(port) {
            let resp = webcontainer_network::http::HttpResponse::bad_gateway(0);
            return serde_json::to_string(&serde_json::json!({
                "requestId": 0,
                "status": resp.status,
                "headers": resp.headers,
                "body": String::from_utf8_lossy(&resp.body),
                "immediate": true,
            }))
            .map_err(|e| JsValue::from_str(&e.to_string()));
        }

        let request = webcontainer_network::http::HttpRequest {
            id: 0,
            method: val["method"].as_str().unwrap_or("GET").to_string(),
            url: val["url"].as_str().unwrap_or("").to_string(),
            path: val["path"].as_str().unwrap_or("/").to_string(),
            headers: {
                let mut h = std::collections::HashMap::new();
                if let Some(obj) = val["headers"].as_object() {
                    for (k, v) in obj {
                        if let Some(s) = v.as_str() {
                            h.insert(k.clone(), s.to_string());
                        }
                    }
                }
                h
            },
            body: Vec::new(),
            port,
        };

        let request_id = self.http_router.route_request(request);

        serde_json::to_string(&serde_json::json!({
            "requestId": request_id,
            "immediate": false,
        }))
        .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Get a pending HTTP request for a server process to handle.
    /// Returns JSON with request details, or null if none pending.
    pub fn net_get_request(&self, port: u16) -> Result<String, JsValue> {
        let requests = self.http_router.pending_for_port(port);
        if let Some(req) = requests.first() {
            serde_json::to_string(&serde_json::json!({
                "id": req.id,
                "method": req.method,
                "url": req.url,
                "path": req.path,
                "headers": req.headers,
                "port": req.port,
            }))
            .map_err(|e| JsValue::from_str(&e.to_string()))
        } else {
            Ok("null".to_string())
        }
    }

    /// Submit an HTTP response for a pending request.
    pub fn net_respond(&mut self, request_id: u64, response_json: &str) -> Result<(), JsValue> {
        // Remove the pending request
        self.http_router.take_request(request_id);
        // The actual response delivery happens on the JS side
        // via the Service Worker message channel
        let _ = response_json;
        Ok(())
    }

    /// List all active ports as JSON.
    pub fn net_list_ports(&self) -> Result<String, JsValue> {
        let ports: Vec<serde_json::Value> = self
            .port_registry
            .list()
            .iter()
            .map(|e| {
                serde_json::json!({
                    "port": e.port,
                    "pid": e.pid,
                    "url": e.url,
                })
            })
            .collect();
        serde_json::to_string(&ports).map_err(|e| JsValue::from_str(&e.to_string()))
    }

    // -- Resource limits --

    /// Get current resource limits as JSON.
    pub fn get_limits(&self) -> String {
        serde_json::json!({
            "maxProcesses": self.limits.max_processes,
            "maxFiles": self.limits.max_files,
            "maxFileSize": self.limits.max_file_size,
            "maxTotalSize": self.limits.max_total_size,
            "maxPathLength": self.limits.max_path_length,
            "maxOpenPorts": self.limits.max_open_ports,
        })
        .to_string()
    }

    /// Set resource limits from JSON.
    pub fn set_limits(&mut self, limits_json: &str) -> Result<(), JsValue> {
        let val: serde_json::Value =
            serde_json::from_str(limits_json).map_err(|e| JsValue::from_str(&e.to_string()))?;

        if let Some(v) = val["maxProcesses"].as_u64() {
            self.limits.max_processes = v as u32;
        }
        if let Some(v) = val["maxFiles"].as_u64() {
            self.limits.max_files = v;
        }
        if let Some(v) = val["maxFileSize"].as_u64() {
            self.limits.max_file_size = v;
        }
        if let Some(v) = val["maxTotalSize"].as_u64() {
            self.limits.max_total_size = v;
        }
        if let Some(v) = val["maxPathLength"].as_u64() {
            self.limits.max_path_length = v as usize;
        }
        if let Some(v) = val["maxOpenPorts"].as_u64() {
            self.limits.max_open_ports = v as u16;
        }

        Ok(())
    }

    /// Get VFS statistics as JSON.
    pub fn get_stats(&self) -> String {
        let stats = self.vfs.stats();
        serde_json::json!({
            "totalFiles": stats.total_files,
            "totalDirs": stats.total_dirs,
            "totalSize": stats.total_size,
            "totalInodes": stats.total_inodes,
        })
        .to_string()
    }

    // -- Internal helpers --

    fn resolve_workdir_path(&self, path: &str) -> String {
        if path.starts_with('/') {
            path.to_string()
        } else {
            format!("{}/{}", self.workdir, path)
        }
    }
}

/// Decode a base64 string to bytes.
fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    let input = input.trim();
    let mut output = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0u32;

    for c in input.chars() {
        if c == '=' {
            break;
        }
        let val = match c {
            'A'..='Z' => (c as u32) - ('A' as u32),
            'a'..='z' => (c as u32) - ('a' as u32) + 26,
            '0'..='9' => (c as u32) - ('0' as u32) + 52,
            '+' => 62,
            '/' => 63,
            '\n' | '\r' | ' ' | '\t' => continue,
            _ => return Err(format!("Invalid base64 character: '{}'", c)),
        };
        buf = (buf << 6) | val;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            output.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }

    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_base64_decode_simple() {
        let decoded = base64_decode("SGVsbG8=").unwrap();
        assert_eq!(decoded, b"Hello");
    }

    #[test]
    fn test_base64_decode_no_padding() {
        let decoded = base64_decode("YWJj").unwrap();
        assert_eq!(decoded, b"abc");
    }

    #[test]
    fn test_base64_decode_single_pad() {
        let decoded = base64_decode("YWI=").unwrap();
        assert_eq!(decoded, b"ab");
    }

    #[test]
    fn test_base64_decode_double_pad() {
        let decoded = base64_decode("YQ==").unwrap();
        assert_eq!(decoded, b"a");
    }

    #[test]
    fn test_base64_decode_empty() {
        let decoded = base64_decode("").unwrap();
        assert!(decoded.is_empty());
    }

    #[test]
    fn test_base64_decode_invalid_char() {
        assert!(base64_decode("!!!").is_err());
    }

    #[test]
    fn test_base64_decode_with_whitespace() {
        let decoded = base64_decode("SGVs\nbG8=").unwrap();
        assert_eq!(decoded, b"Hello");
    }

    #[test]
    fn test_resource_limits_defaults() {
        let limits = ResourceLimits::default();
        assert_eq!(limits.max_processes, 64);
        assert!(limits.max_file_size > 0);
        assert!(limits.max_total_size > limits.max_file_size);
        assert!(limits.max_files > 0);
        assert!(limits.max_open_ports > 0);
    }

    // -- fs_write_file stress: large binary blobs + non-ASCII paths
    //
    // These cover the failure modes we hit while populating the
    // npm-mega-matrix fixtures: real production tarballs ship 50-200 MB
    // platform binaries (biome ELF, sharp libvips, swc native bindings)
    // and the VFS must accept them without panicking. They also pin
    // the contract that path encoding is real Unicode (we store
    // Rust `String`s — UTF-16 input from JS arrives as well-formed
    // UTF-8 here).
}

// Re-export for the panic hook
mod panic_hook {
    use wasm_bindgen::prelude::*;

    #[wasm_bindgen]
    extern "C" {
        #[wasm_bindgen(js_namespace = console)]
        fn error(msg: &str);
    }
}

/// Set up console_error_panic_hook.
mod console_error_panic_hook {
    use std::sync::Once;
    static SET_HOOK: Once = Once::new();

    pub fn set_once() {
        SET_HOOK.call_once(|| {
            std::panic::set_hook(Box::new(|info| {
                let msg = info.to_string();
                web_sys::console::error_1(&msg.into());
            }));
        });
    }
}
