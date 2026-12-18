use crate::registry::PackageMetadata;
use crate::semver::{Range, Version};
use std::collections::{HashMap, VecDeque};

/// A resolved dependency in the flattened tree.
#[derive(Debug, Clone)]
pub struct ResolvedPackage {
    pub name: String,
    /// The package's name in the registry. Differs from `name` for an alias
    /// (`"wrap-ansi-cjs": "npm:wrap-ansi@^7"`), which is installed as `name`.
    pub registry_name: String,
    pub version: Version,
    pub tarball_url: String,
    pub integrity: Option<String>,
    pub dependencies: HashMap<String, String>,
    pub bin: Vec<(String, String)>,
    /// Install path relative to project root, e.g. "node_modules/react"
    /// or "node_modules/foo/node_modules/bar" for nested (conflicting) deps.
    pub install_path: String,
}

/// The full resolved dependency tree.
#[derive(Debug, Clone, Default)]
pub struct ResolvedTree {
    /// All packages to install, keyed by install_path.
    pub packages: HashMap<String, ResolvedPackage>,
}

/// Error during resolution.
#[derive(Debug, Clone)]
pub struct ResolveError {
    pub message: String,
}

impl std::fmt::Display for ResolveError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

/// Metadata provider trait — abstracts where package metadata comes from.
/// In WASM, the JS side fetches from registry and passes JSON to Rust.
pub trait MetadataProvider {
    fn get_metadata(&self, name: &str) -> Option<&PackageMetadata>;
}

/// Simple in-memory metadata store.
#[derive(Default)]
pub struct MetadataStore {
    packages: HashMap<String, PackageMetadata>,
}

impl MetadataStore {
    pub fn new() -> Self {
        Self {
            packages: HashMap::new(),
        }
    }

    pub fn insert(&mut self, metadata: PackageMetadata) {
        self.packages.insert(metadata.name.clone(), metadata);
    }

    pub fn from_json(json: &str) -> Result<Self, String> {
        let packages: Vec<PackageMetadata> =
            serde_json::from_str(json).map_err(|e| e.to_string())?;
        let mut store = Self::new();
        for pkg in packages {
            store.insert(pkg);
        }
        Ok(store)
    }
}

impl MetadataProvider for MetadataStore {
    fn get_metadata(&self, name: &str) -> Option<&PackageMetadata> {
        self.packages.get(name)
    }
}

/// Whether an optional dependency is one the container can run: a WASI
/// build, by the napi-rs naming convention (`@rolldown/binding-wasm32-wasi`,
/// `@tailwindcss/oxide-wasm32-wasi`). Native platform bindings are never
/// loadable in a browser, so they are not even considered. The package's
/// `cpu` field is checked as well once its metadata is known.
pub fn is_wasm_optional(name: &str) -> bool {
    name.contains("wasm32")
}

/// Whether an optional dependency's chosen version runs in the container: a
/// WASI build, or a package that asks for no CPU and no other platform.
/// A WASI build has to say so (`cpu: ["wasm32"]`), not just be named like one.
fn optional_runs_here(name: &str, info: &crate::registry::VersionInfo) -> bool {
    let os_ok = info
        .os
        .iter()
        .all(|os| os.starts_with('!') && os != "!linux");
    info.cpu.iter().any(|c| c == "wasm32")
        || (info.cpu.is_empty() && os_ok && !is_wasm_optional(name))
}

/// Resolve dependencies from a set of direct dependencies.
/// Uses npm v3+ hoisting: install at the highest possible level.
///
/// Packages are placed breadth first, in name order: the project's own
/// dependencies take the top level before anything they depend on, so
/// `require('x')` in the project finds the version the project asked for.
/// A dependency is satisfied by the copy Node would find from the dependent
/// package when that copy is in range; otherwise it gets its own copy in the
/// dependent's `node_modules`.
///
/// Peer dependencies not marked optional are installed when no copy is
/// visible to the package that declares them, as npm does since version 7.
///
/// The project's own `optional` dependencies are installed when they run in
/// the container (see [`optional_runs_here`]). A package's
/// `optionalDependencies` are followed only for WASI builds (see
/// [`is_wasm_optional`]) whose chosen version declares `cpu: ["wasm32"]`.
/// As in npm, an optional dependency that cannot be resolved is skipped
/// rather than failing the install.
pub fn resolve(
    dependencies: &HashMap<String, String>,
    provider: &dyn MetadataProvider,
) -> Result<ResolvedTree, ResolveError> {
    resolve_with_optional(dependencies, &HashMap::new(), provider)
}

/// [`resolve`], with the project's `optionalDependencies`. As in npm, a name
/// in both lists is optional.
pub fn resolve_with_optional(
    dependencies: &HashMap<String, String>,
    optional: &HashMap<String, String>,
    provider: &dyn MetadataProvider,
) -> Result<ResolvedTree, ResolveError> {
    let mut tree = ResolvedTree::default();

    // Queue: (package_name, version_range_str, parent_install_path, optional)
    let mut direct: Vec<(String, String, String, bool)> = dependencies
        .iter()
        .filter(|(name, _)| !optional.contains_key(*name))
        .map(|dep| (dep, false))
        .chain(optional.iter().map(|dep| (dep, true)))
        .map(|((name, range), optional)| {
            (
                name.clone(),
                range.clone(),
                "node_modules".to_string(),
                optional,
            )
        })
        .collect();
    direct.sort();
    let mut queue = VecDeque::from(direct);

    // Track visited to avoid infinite loops in circular deps
    let mut visited: HashMap<String, Vec<String>> = HashMap::new();

    // Peer dependencies of the packages placed so far. They are placed last,
    // so a peer never takes the top level from a version someone depends on.
    let mut peers: VecDeque<(String, String, String)> = VecDeque::new();

    loop {
        let (name, range_str, parent_path, optional) = match queue.pop_front() {
            Some(next) => next,
            None => {
                let Some((name, range, dependent)) = peers.pop_front() else {
                    break;
                };
                // A copy that is there stays, in range or not: two copies of
                // a peer (react, vite) break more than a version warning.
                if visible_copy(&tree, &dependent, &name).is_some() {
                    continue;
                }
                (name, range, dependent, false)
            }
        };
        // Check if we've already resolved this exact request
        let visit_key = format!("{}@{}", name, range_str);
        if let Some(paths) = visited.get(&visit_key) {
            if paths.contains(&parent_path) {
                continue;
            }
        }
        visited
            .entry(visit_key)
            .or_default()
            .push(parent_path.clone());

        // npm ALIAS specifiers: `"dep": "npm:other@range"` installs package
        // `other` under the key `dep`. Until P13c this was unhandled — the
        // range parse below received the whole "npm:other@range" string and
        // failed with "Invalid version range", aborting ANY install whose tree
        // contained an alias. `string-width-cjs` (via wrap-ansi/cliui) makes
        // that common enough that `npm install @rollup/wasm-node` could not
        // complete inside the framework fixtures at all.
        //
        // Split it: fetch metadata for the ALIASED name and resolve the
        // aliased range, but keep `name` as the install path, which is what
        // npm does.
        let (fetch_name, range_str) = match range_str.strip_prefix("npm:") {
            Some(rest) => {
                // `rest` is `pkg@range`, `@scope/pkg@range`, or a bare name.
                // rfind so a scope's leading '@' is not mistaken for the
                // separator; require i > 0 for the same reason.
                match rest.rfind('@').filter(|i| *i > 0) {
                    Some(i) => (rest[..i].to_string(), rest[i + 1..].to_string()),
                    None => (rest.to_string(), "*".to_string()),
                }
            }
            None => (name.clone(), range_str.clone()),
        };

        let metadata = match provider.get_metadata(&fetch_name) {
            Some(m) => m,
            None if optional => continue,
            None => {
                return Err(ResolveError {
                    message: format!("Package '{}' not found in registry", fetch_name),
                })
            }
        };

        // A spec that is not a valid semver range may be a DIST-TAG
        // (`latest`, `next`, `beta`, …): a key into the packument's
        // dist-tags map, resolved to the exact version it names. npm
        // forbids publishing tags that parse as versions, so trying the
        // range first and falling back to the tag map on failure is
        // npm's own decision order. Without this, `pkg@latest` — and any
        // TRANSITIVE tag-pinned dep (pm2 → @pm2/pm2-version-check@latest)
        // — aborted the whole install with "Invalid version part".
        let range: Range = match range_str.parse() {
            Ok(r) => r,
            Err(e) => {
                let e: String = e;
                match metadata.dist_tags.get(range_str.trim()) {
                    Some(tagged) => {
                        format!("={}", tagged)
                            .parse()
                            .map_err(|te: String| ResolveError {
                                message: format!(
                                    "dist-tag '{}' of '{}' names invalid version '{}': {}",
                                    range_str, name, tagged, te
                                ),
                            })?
                    }
                    None if optional => continue,
                    None => {
                        return Err(ResolveError {
                            message: format!(
                                "Invalid version range '{}' for '{}': {}",
                                range_str, name, e
                            ),
                        })
                    }
                }
            }
        };

        // Reuse the copy `require(name)` finds from the dependent package.
        let visible = visible_copy(&tree, &parent_path, &name);
        if let Some(found) = visible {
            if found.registry_name == fetch_name && range.matches(&found.version) {
                continue;
            }
        }

        // Parse all available versions and find the best match
        let mut available: Vec<Version> = metadata
            .versions
            .keys()
            .filter_map(|v| v.parse::<Version>().ok())
            .collect();
        available.sort();

        let resolved_version = match range.max_satisfying(&available) {
            Some(v) => v,
            None if optional => continue,
            None => {
                return Err(ResolveError {
                    message: format!("No version of '{}' satisfies range '{}'", name, range_str),
                })
            }
        };

        let version_str = resolved_version.to_string();
        let version_info = match metadata.versions.get(&version_str) {
            Some(v) => v,
            None if optional => continue,
            None => {
                return Err(ResolveError {
                    message: format!("Version info missing for {}@{}", name, version_str),
                })
            }
        };
        if optional && !optional_runs_here(&name, version_info) {
            continue;
        }

        // The top level when the name is free there, else the dependent's own
        // node_modules: `<parent_install_path>/node_modules/<name>`.
        let install_path = match visible {
            None => format!("node_modules/{}", name),
            Some(_) => format!("{}/node_modules/{}", parent_path, name),
        };

        if tree.packages.contains_key(&install_path) {
            continue;
        }

        let resolved = ResolvedPackage {
            name: name.clone(),
            registry_name: fetch_name,
            version: resolved_version.clone(),
            tarball_url: version_info.dist.tarball.clone(),
            integrity: version_info.dist.integrity.clone(),
            dependencies: version_info.dependencies.clone(),
            bin: version_info.bin.entries(&name),
            install_path: install_path.clone(),
        };

        tree.packages.insert(install_path.clone(), resolved);

        // Queue transitive dependencies
        let mut next: Vec<(String, String, String, bool)> = Vec::new();
        for (dep_name, dep_range) in &version_info.dependencies {
            next.push((
                dep_name.clone(),
                dep_range.clone(),
                install_path.clone(),
                false,
            ));
        }
        for (dep_name, dep_range) in &version_info.optional_dependencies {
            if is_wasm_optional(dep_name) && !version_info.dependencies.contains_key(dep_name) {
                next.push((
                    dep_name.clone(),
                    dep_range.clone(),
                    install_path.clone(),
                    true,
                ));
            }
        }
        next.sort();
        queue.extend(next);

        let mut wanted: Vec<(String, String, String)> = version_info
            .peer_dependencies
            .iter()
            .filter(|(peer, _)| {
                !version_info
                    .peer_dependencies_meta
                    .get(*peer)
                    .is_some_and(|meta| meta.optional)
            })
            .map(|(peer, range)| (peer.clone(), range.clone(), install_path.clone()))
            .collect();
        wanted.sort();
        peers.extend(wanted);
    }

    Ok(tree)
}

/// The copy of `name` Node finds from a package installed at `from`: its own
/// `node_modules` first, then each enclosing one up to the top level.
fn visible_copy<'a>(tree: &'a ResolvedTree, from: &str, name: &str) -> Option<&'a ResolvedPackage> {
    let mut dir = from;
    loop {
        if dir != "node_modules" {
            if let Some(found) = tree.packages.get(&format!("{}/node_modules/{}", dir, name)) {
                return Some(found);
            }
        }
        match dir.rfind("/node_modules/") {
            Some(i) => dir = &dir[..i],
            None => return tree.packages.get(&format!("node_modules/{}", name)),
        }
    }
}

/// Get the list of packages that need to be fetched (unique tarball URLs).
pub fn get_fetch_list(tree: &ResolvedTree) -> Vec<FetchItem> {
    let mut seen = HashMap::new();
    let mut items = Vec::new();

    for pkg in tree.packages.values() {
        let key = format!("{}@{}", pkg.name, pkg.version);
        if seen.contains_key(&key) {
            continue;
        }
        seen.insert(key, true);
        items.push(FetchItem {
            name: pkg.name.clone(),
            version: pkg.version.to_string(),
            tarball_url: pkg.tarball_url.clone(),
            integrity: pkg.integrity.clone(),
        });
    }

    items
}

/// An item that needs to be fetched from the registry.
#[derive(Debug, Clone, serde::Serialize)]
pub struct FetchItem {
    pub name: String,
    pub version: String,
    pub tarball_url: String,
    pub integrity: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::*;

    fn make_version_info(
        name: &str,
        version: &str,
        deps: &[(&str, &str)],
        tarball: &str,
    ) -> VersionInfo {
        VersionInfo {
            name: name.to_string(),
            version: version.to_string(),
            dependencies: deps
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            dev_dependencies: HashMap::new(),
            peer_dependencies: HashMap::new(),
            peer_dependencies_meta: HashMap::new(),
            optional_dependencies: HashMap::new(),
            cpu: Vec::new(),
            os: Vec::new(),
            bin: BinField::default(),
            scripts: HashMap::new(),
            main: None,
            module: None,
            types: None,
            exports: None,
            dist: DistInfo {
                tarball: tarball.to_string(),
                shasum: String::new(),
                integrity: None,
            },
        }
    }

    fn make_metadata(name: &str, versions: Vec<VersionInfo>, latest: &str) -> PackageMetadata {
        let mut version_map = HashMap::new();
        for v in versions {
            version_map.insert(v.version.clone(), v);
        }
        PackageMetadata {
            name: name.to_string(),
            dist_tags: [("latest".to_string(), latest.to_string())]
                .into_iter()
                .collect(),
            versions: version_map,
        }
    }

    #[test]
    fn test_resolve_single_package() {
        let mut store = MetadataStore::new();
        store.insert(make_metadata(
            "foo",
            vec![
                make_version_info("foo", "1.0.0", &[], "https://r.npm/foo-1.0.0.tgz"),
                make_version_info("foo", "1.1.0", &[], "https://r.npm/foo-1.1.0.tgz"),
                make_version_info("foo", "2.0.0", &[], "https://r.npm/foo-2.0.0.tgz"),
            ],
            "2.0.0",
        ));

        let deps: HashMap<String, String> = [("foo".to_string(), "^1.0.0".to_string())]
            .into_iter()
            .collect();

        let tree = resolve(&deps, &store).unwrap();
        assert_eq!(tree.packages.len(), 1);
        let foo = tree.packages.get("node_modules/foo").unwrap();
        assert_eq!(foo.version.to_string(), "1.1.0");
    }

    /// P13c: npm ALIAS specifiers — `"dep": "npm:other@range"`.
    ///
    /// Before this, the range parse received the whole "npm:other@range"
    /// string and failed with "Invalid version range", which aborted ANY
    /// install whose tree contained an alias. `string-width-cjs` (via
    /// wrap-ansi/cliui) made that common enough that
    /// `npm install @rollup/wasm-node` could not complete inside the framework
    /// fixtures, which is why four framework builds were never testable.
    #[test]
    fn test_resolve_npm_alias_specifier() {
        let mut store = MetadataStore::new();
        store.insert(make_metadata(
            "string-width",
            vec![
                make_version_info("string-width", "4.2.0", &[], "https://r.npm/sw-4.2.0.tgz"),
                make_version_info("string-width", "5.0.0", &[], "https://r.npm/sw-5.0.0.tgz"),
            ],
            "5.0.0",
        ));

        let deps: HashMap<String, String> = [(
            "string-width-cjs".to_string(),
            "npm:string-width@^4.2.0".to_string(),
        )]
        .into_iter()
        .collect();

        let tree = resolve(&deps, &store).expect("alias spec must resolve");

        // Installed under the ALIAS key, not the aliased package's name —
        // that is what makes `require('string-width-cjs')` work.
        let pkg = tree
            .packages
            .get("node_modules/string-width-cjs")
            .expect("alias must install under its own key");
        // Resolved against the aliased package's versions and range.
        assert_eq!(pkg.version.to_string(), "4.2.0");
        assert!(
            tree.packages.get("node_modules/string-width").is_none(),
            "alias must not additionally install under the aliased name"
        );
    }

    /// A scoped alias target: the '@' that starts the scope must not be
    /// mistaken for the name/range separator.
    #[test]
    fn test_resolve_npm_alias_scoped_target() {
        let mut store = MetadataStore::new();
        store.insert(make_metadata(
            "@scope/real",
            vec![make_version_info(
                "@scope/real",
                "2.3.4",
                &[],
                "https://r.npm/real.tgz",
            )],
            "2.3.4",
        ));

        let deps: HashMap<String, String> = [(
            "alias-key".to_string(),
            "npm:@scope/real@^2.0.0".to_string(),
        )]
        .into_iter()
        .collect();

        let tree = resolve(&deps, &store).expect("scoped alias must resolve");
        let pkg = tree
            .packages
            .get("node_modules/alias-key")
            .expect("scoped alias must install under its own key");
        assert_eq!(pkg.version.to_string(), "2.3.4");
    }

    #[test]
    fn test_resolve_with_transitive() {
        let mut store = MetadataStore::new();
        store.insert(make_metadata(
            "a",
            vec![make_version_info(
                "a",
                "1.0.0",
                &[("b", "^1.0.0")],
                "https://r.npm/a-1.0.0.tgz",
            )],
            "1.0.0",
        ));
        store.insert(make_metadata(
            "b",
            vec![make_version_info(
                "b",
                "1.2.0",
                &[],
                "https://r.npm/b-1.2.0.tgz",
            )],
            "1.2.0",
        ));

        let deps: HashMap<String, String> = [("a".to_string(), "^1.0.0".to_string())]
            .into_iter()
            .collect();

        let tree = resolve(&deps, &store).unwrap();
        assert_eq!(tree.packages.len(), 2);
        assert!(tree.packages.contains_key("node_modules/a"));
        assert!(tree.packages.contains_key("node_modules/b"));
    }

    #[test]
    fn test_resolve_hoisting_conflict() {
        let mut store = MetadataStore::new();
        // a depends on c@^1.0.0
        store.insert(make_metadata(
            "a",
            vec![make_version_info(
                "a",
                "1.0.0",
                &[("c", "^1.0.0")],
                "https://r.npm/a-1.0.0.tgz",
            )],
            "1.0.0",
        ));
        // b depends on c@^2.0.0
        store.insert(make_metadata(
            "b",
            vec![make_version_info(
                "b",
                "1.0.0",
                &[("c", "^2.0.0")],
                "https://r.npm/b-1.0.0.tgz",
            )],
            "1.0.0",
        ));
        store.insert(make_metadata(
            "c",
            vec![
                make_version_info("c", "1.5.0", &[], "https://r.npm/c-1.5.0.tgz"),
                make_version_info("c", "2.0.0", &[], "https://r.npm/c-2.0.0.tgz"),
            ],
            "2.0.0",
        ));

        let deps: HashMap<String, String> = [
            ("a".to_string(), "^1.0.0".to_string()),
            ("b".to_string(), "^1.0.0".to_string()),
        ]
        .into_iter()
        .collect();

        let tree = resolve(&deps, &store).unwrap();
        // a, b, c should be installed. c has a conflict.
        assert!(tree.packages.len() >= 3);
        assert!(tree.packages.contains_key("node_modules/a"));
        assert!(tree.packages.contains_key("node_modules/b"));
    }

    #[test]
    fn test_fetch_list() {
        let mut store = MetadataStore::new();
        store.insert(make_metadata(
            "foo",
            vec![make_version_info(
                "foo",
                "1.0.0",
                &[],
                "https://r.npm/foo-1.0.0.tgz",
            )],
            "1.0.0",
        ));

        let deps: HashMap<String, String> = [("foo".to_string(), "^1.0.0".to_string())]
            .into_iter()
            .collect();

        let tree = resolve(&deps, &store).unwrap();
        let fetch_list = get_fetch_list(&tree);
        assert_eq!(fetch_list.len(), 1);
        assert_eq!(fetch_list[0].tarball_url, "https://r.npm/foo-1.0.0.tgz");
    }

    /// P32 gap 2: `npm install pkg@latest` — and any TRANSITIVE dep pinned to
    /// a dist-tag (pm2 → @pm2/pm2-version-check@latest) — failed the whole
    /// install with "Invalid version part: 'latest'". A dist-tag is not a
    /// semver range; it is a key into the packument's dist-tags map, which
    /// this resolver already parses and never consulted. npm forbids tags
    /// that parse as versions, so "not a valid range → try dist-tags" is
    /// npm's own decision order.
    #[test]
    fn test_resolve_dist_tag_latest() {
        let mut store = MetadataStore::new();
        store.insert(make_metadata(
            "tagged",
            vec![
                make_version_info("tagged", "1.0.0", &[], "https://r.npm/tagged-1.0.0.tgz"),
                make_version_info("tagged", "2.0.0", &[], "https://r.npm/tagged-2.0.0.tgz"),
            ],
            "2.0.0",
        ));
        let deps: HashMap<String, String> = [("tagged".to_string(), "latest".to_string())]
            .into_iter()
            .collect();
        let tree = resolve(&deps, &store).unwrap();
        assert_eq!(
            tree.packages
                .get("node_modules/tagged")
                .unwrap()
                .version
                .to_string(),
            "2.0.0"
        );
    }

    #[test]
    fn test_resolve_dist_tag_custom_and_transitive() {
        let mut store = MetadataStore::new();
        let mut meta = make_metadata(
            "channeled",
            vec![
                make_version_info("channeled", "1.0.0", &[], "https://r.npm/c-1.tgz"),
                make_version_info("channeled", "2.0.0-beta.3", &[], "https://r.npm/c-2b3.tgz"),
            ],
            "1.0.0",
        );
        meta.dist_tags
            .insert("beta".to_string(), "2.0.0-beta.3".to_string());
        store.insert(meta);
        // The pm2 shape: a NORMAL parent whose dependency range is a tag.
        store.insert(make_metadata(
            "parent",
            vec![make_version_info(
                "parent",
                "1.0.0",
                &[("channeled", "beta")],
                "https://r.npm/p-1.tgz",
            )],
            "1.0.0",
        ));
        let deps: HashMap<String, String> = [("parent".to_string(), "^1.0.0".to_string())]
            .into_iter()
            .collect();
        let tree = resolve(&deps, &store).unwrap();
        assert_eq!(
            tree.packages
                .get("node_modules/channeled")
                .unwrap()
                .version
                .to_string(),
            "2.0.0-beta.3"
        );
    }

    #[test]
    fn test_resolve_unknown_tag_still_errors() {
        let mut store = MetadataStore::new();
        store.insert(make_metadata(
            "tagged",
            vec![make_version_info(
                "tagged",
                "1.0.0",
                &[],
                "https://r.npm/t-1.tgz",
            )],
            "1.0.0",
        ));
        let deps: HashMap<String, String> = [("tagged".to_string(), "nightly".to_string())]
            .into_iter()
            .collect();
        let err = resolve(&deps, &store).unwrap_err();
        assert!(
            err.message.contains("nightly"),
            "error must name the spec: {}",
            err.message
        );
    }

    /// rolldown's shape: its platform bindings are optionalDependencies,
    /// and only the WASI one (`cpu: ["wasm32"]`) can run in the container.
    #[test]
    fn test_resolve_installs_wasm_optional_only() {
        let mut store = MetadataStore::new();
        let mut rolldown = make_version_info("rolldown", "1.5.1", &[], "https://r.npm/rd.tgz");
        for (n, v) in [
            ("@rolldown/binding-wasm32-wasi", "1.5.1"),
            ("@rolldown/binding-linux-x64-gnu", "1.5.1"),
            ("@rolldown/binding-absent-wasm32-wasi", "1.5.1"),
            ("@rolldown/binding-nocpu-wasm32-wasi", "1.5.1"),
        ] {
            rolldown
                .optional_dependencies
                .insert(n.to_string(), v.to_string());
        }
        store.insert(make_metadata("rolldown", vec![rolldown], "1.5.1"));

        let mut wasi = make_version_info(
            "@rolldown/binding-wasm32-wasi",
            "1.5.1",
            &[("@napi-rs/wasm-runtime", "^1.0.0")],
            "https://r.npm/wasi.tgz",
        );
        wasi.cpu = vec!["wasm32".to_string()];
        store.insert(make_metadata(
            "@rolldown/binding-wasm32-wasi",
            vec![wasi],
            "1.5.1",
        ));
        store.insert(make_metadata(
            "@napi-rs/wasm-runtime",
            vec![make_version_info(
                "@napi-rs/wasm-runtime",
                "1.2.7",
                &[],
                "https://r.npm/rt.tgz",
            )],
            "1.2.7",
        ));
        let mut native = make_version_info(
            "@rolldown/binding-linux-x64-gnu",
            "1.5.1",
            &[],
            "https://r.npm/native.tgz",
        );
        native.cpu = vec!["x64".to_string()];
        store.insert(make_metadata(
            "@rolldown/binding-linux-x64-gnu",
            vec![native],
            "1.5.1",
        ));
        // Named like a WASI build but declares no cpu: not installed.
        store.insert(make_metadata(
            "@rolldown/binding-nocpu-wasm32-wasi",
            vec![make_version_info(
                "@rolldown/binding-nocpu-wasm32-wasi",
                "1.5.1",
                &[],
                "https://r.npm/nocpu.tgz",
            )],
            "1.5.1",
        ));
        // @rolldown/binding-absent-wasm32-wasi has no metadata: skipped, not an error.

        let deps: HashMap<String, String> = [("rolldown".to_string(), "^1.0.0".to_string())]
            .into_iter()
            .collect();
        let tree = resolve(&deps, &store).unwrap();
        let mut paths: Vec<&str> = tree.packages.keys().map(|k| k.as_str()).collect();
        paths.sort();
        assert_eq!(
            paths,
            vec![
                "node_modules/@napi-rs/wasm-runtime",
                "node_modules/@rolldown/binding-wasm32-wasi",
                "node_modules/rolldown",
            ]
        );
    }

    /// A required dependency that is missing still fails the install.
    #[test]
    fn test_resolve_missing_required_still_errors() {
        let store = MetadataStore::new();
        let deps: HashMap<String, String> = [("ghost".to_string(), "^1.0.0".to_string())]
            .into_iter()
            .collect();
        assert!(resolve(&deps, &store).is_err());
    }

    #[test]
    fn test_cpu_field_deserializes_leniently() {
        let v: VersionInfo =
            serde_json::from_str(r#"{"name":"a","version":"1.0.0","cpu":["wasm32",7]}"#).unwrap();
        assert_eq!(v.cpu, vec!["wasm32".to_string()]);
        let v: VersionInfo =
            serde_json::from_str(r#"{"name":"a","version":"1.0.0","cpu":"x64"}"#).unwrap();
        assert_eq!(v.cpu, vec!["x64".to_string()]);
        let v: VersionInfo = serde_json::from_str(r#"{"name":"a","version":"1.0.0"}"#).unwrap();
        assert!(v.cpu.is_empty());
    }

    /// The project's own dependency owns the top-level slot, whatever its
    /// dependencies want: otherwise `require('ms')` in the project gets the
    /// version some package asked for.
    #[test]
    fn test_root_dependency_takes_the_top_level() {
        for i in 0..40 {
            let mut store = MetadataStore::new();
            let consumer = format!("pkg-{i}");
            store.insert(make_metadata(
                &consumer,
                vec![make_version_info(
                    &consumer,
                    "1.0.0",
                    &[("ms", "^1.0.0")],
                    "c",
                )],
                "1.0.0",
            ));
            store.insert(make_metadata(
                "ms",
                vec![
                    make_version_info("ms", "1.0.0", &[], "m1"),
                    make_version_info("ms", "2.0.0", &[], "m2"),
                ],
                "2.0.0",
            ));
            let deps = HashMap::from([
                (consumer.clone(), "^1.0.0".to_string()),
                ("ms".to_string(), "^2.0.0".to_string()),
            ]);
            let tree = resolve(&deps, &store).unwrap();
            let mut paths: Vec<_> = tree
                .packages
                .values()
                .map(|p| format!("{}@{}", p.install_path, p.version))
                .collect();
            paths.sort();
            assert_eq!(
                paths,
                vec![
                    "node_modules/ms@2.0.0".to_string(),
                    format!("node_modules/{consumer}/node_modules/ms@1.0.0"),
                    format!("node_modules/{consumer}@1.0.0"),
                ]
            );
        }
    }

    /// A compatible copy is shared, as npm does, rather than installed twice:
    /// two copies of react in one tree break hooks.
    #[test]
    fn test_compatible_copy_is_reused() {
        let mut store = MetadataStore::new();
        store.insert(make_metadata(
            "ui",
            vec![make_version_info(
                "ui",
                "1.0.0",
                &[("react", "^18.0.0")],
                "u",
            )],
            "1.0.0",
        ));
        store.insert(make_metadata(
            "react",
            vec![
                make_version_info("react", "18.2.0", &[], "r2"),
                make_version_info("react", "18.3.0", &[], "r3"),
            ],
            "18.3.0",
        ));
        let deps = HashMap::from([
            ("ui".to_string(), "^1.0.0".to_string()),
            ("react".to_string(), "18.2.0".to_string()),
        ]);
        let tree = resolve(&deps, &store).unwrap();
        assert_eq!(tree.packages.len(), 2);
        assert_eq!(
            tree.packages["node_modules/react"].version.to_string(),
            "18.2.0"
        );
    }

    /// A nested copy hides the top-level one from its siblings, so a sibling
    /// that needs the top-level version gets a copy of its own.
    #[test]
    fn test_nested_copy_does_not_hide_the_wanted_version() {
        let mut store = MetadataStore::new();
        let mut add = |name: &str, versions: &[(&str, &[(&str, &str)])]| {
            let infos = versions
                .iter()
                .map(|(v, d)| make_version_info(name, v, d, &format!("{name}-{v}")))
                .collect();
            store.insert(make_metadata(name, infos, versions.last().unwrap().0));
        };
        add("ms", &[("1.0.0", &[]), ("2.0.0", &[])]);
        add("b", &[("1.0.0", &[("ms", "^2.0.0")]), ("2.0.0", &[])]);
        add("a", &[("1.0.0", &[("b", "^1.0.0"), ("ms", "^1.0.0")])]);
        let deps = HashMap::from([
            ("a".to_string(), "^1.0.0".to_string()),
            ("b".to_string(), "^2.0.0".to_string()),
            ("ms".to_string(), "^2.0.0".to_string()),
        ]);
        let tree = resolve(&deps, &store).unwrap();
        let at = |p: &str| tree.packages[p].version.to_string();
        assert_eq!(at("node_modules/a/node_modules/ms"), "1.0.0");
        assert_eq!(at("node_modules/a/node_modules/b"), "1.0.0");
        let seen = visible_copy(&tree, "node_modules/a/node_modules/b", "ms").unwrap();
        assert_eq!(seen.version.to_string(), "2.0.0");
    }

    #[test]
    fn test_project_optional_dependencies() {
        let mut store = MetadataStore::new();
        for (name, cpu, os) in [
            ("plain", vec![], vec![]),
            ("not-windows", vec![], vec!["!win32"]),
            ("fsevents", vec![], vec!["darwin"]),
            ("native", vec!["x64"], vec!["linux"]),
        ] {
            let mut info = make_version_info(name, "1.0.0", &[], name);
            info.cpu = cpu.iter().map(|s: &&str| s.to_string()).collect();
            info.os = os.iter().map(|s: &&str| s.to_string()).collect();
            store.insert(make_metadata(name, vec![info], "1.0.0"));
        }
        let optional: HashMap<String, String> =
            ["plain", "not-windows", "fsevents", "native", "unpublished"]
                .iter()
                .map(|n| (n.to_string(), "^1.0.0".to_string()))
                .collect();
        let also_listed = HashMap::from([("fsevents".to_string(), "^1.0.0".to_string())]);
        let tree = resolve_with_optional(&also_listed, &optional, &store).unwrap();
        let mut paths: Vec<_> = tree.packages.keys().cloned().collect();
        paths.sort();
        assert_eq!(
            paths,
            vec!["node_modules/not-windows", "node_modules/plain"]
        );
    }

    #[test]
    fn test_peer_dependencies() {
        let mut store = MetadataStore::new();
        let mut plugin = make_version_info("plugin", "1.0.0", &[], "p");
        plugin.peer_dependencies = [("host", "^1.0.0"), ("extra", "*"), ("types", "*")]
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .into();
        plugin
            .peer_dependencies_meta
            .insert("types".to_string(), PeerMeta { optional: true });
        store.insert(make_metadata("plugin", vec![plugin], "1.0.0"));
        store.insert(make_metadata(
            "host",
            vec![
                make_version_info("host", "1.0.0", &[], "h1"),
                make_version_info("host", "2.0.0", &[], "h2"),
            ],
            "2.0.0",
        ));
        store.insert(make_metadata(
            "extra",
            vec![make_version_info("extra", "1.0.0", &[], "e")],
            "1.0.0",
        ));
        // `types` is optional and not even in the store.
        let deps = HashMap::from([
            ("plugin".to_string(), "*".to_string()),
            ("host".to_string(), "^2.0.0".to_string()),
        ]);
        let tree = resolve(&deps, &store).unwrap();
        let mut paths: Vec<_> = tree
            .packages
            .values()
            .map(|p| format!("{}@{}", p.install_path, p.version))
            .collect();
        paths.sort();
        assert_eq!(
            paths,
            vec![
                "node_modules/extra@1.0.0",
                "node_modules/host@2.0.0",
                "node_modules/plugin@1.0.0"
            ]
        );
    }
}
