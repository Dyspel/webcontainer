use crate::registry::PackageMetadata;
use crate::semver::{Range, Version};
use std::collections::HashMap;

/// A resolved dependency in the flattened tree.
#[derive(Debug, Clone)]
pub struct ResolvedPackage {
    pub name: String,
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

/// Resolve dependencies from a set of direct dependencies.
/// Uses npm v3+ hoisting: install at the highest possible level.
///
/// `optionalDependencies` are followed only for WASI builds (see
/// [`is_wasm_optional`]) whose chosen version declares `cpu: ["wasm32"]`.
/// As in npm, an optional dependency that cannot be resolved is skipped
/// rather than failing the install.
pub fn resolve(
    dependencies: &HashMap<String, String>,
    provider: &dyn MetadataProvider,
) -> Result<ResolvedTree, ResolveError> {
    let mut tree = ResolvedTree::default();
    let mut top_level: HashMap<String, Version> = HashMap::new();

    // Queue: (package_name, version_range_str, parent_install_path, optional)
    let mut queue: Vec<(String, String, String, bool)> = dependencies
        .iter()
        .map(|(name, range)| {
            (
                name.clone(),
                range.clone(),
                "node_modules".to_string(),
                false,
            )
        })
        .collect();

    // Track visited to avoid infinite loops in circular deps
    let mut visited: HashMap<String, Vec<String>> = HashMap::new();

    while let Some((name, range_str, parent_path, optional)) = queue.pop() {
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
        if optional && !version_info.cpu.iter().any(|c| c == "wasm32") {
            continue;
        }

        // Determine install path using npm v3+ hoisting
        let install_path = if let Some(existing) = top_level.get(&name) {
            if existing == resolved_version {
                // Same version already hoisted to top — skip
                continue;
            }
            // Version conflict — nest under parent package's
            // node_modules. Path shape is
            // `<parent_install_path>/node_modules/<name>` (npm v3+
            // nested-dedupe layout). The old format accidentally
            // duplicated the name segment, producing
            // `node_modules/parse5/entities/node_modules/entities`
            // so parse5's `require('entities/decode')` resolved to
            // the hoisted v4 at `node_modules/entities` instead of
            // its own nested v6, and the v4 lacked the `./decode`
            // subpath export.
            format!("{}/node_modules/{}", parent_path, name)
        } else {
            // Hoist to top level
            top_level.insert(name.clone(), resolved_version.clone());
            format!("node_modules/{}", name)
        };

        if tree.packages.contains_key(&install_path) {
            continue;
        }

        let resolved = ResolvedPackage {
            name: name.clone(),
            version: resolved_version.clone(),
            tarball_url: version_info.dist.tarball.clone(),
            integrity: version_info.dist.integrity.clone(),
            dependencies: version_info.dependencies.clone(),
            bin: version_info.bin.entries(&name),
            install_path: install_path.clone(),
        };

        tree.packages.insert(install_path.clone(), resolved);

        // Queue transitive dependencies
        for (dep_name, dep_range) in &version_info.dependencies {
            queue.push((
                dep_name.clone(),
                dep_range.clone(),
                install_path.clone(),
                false,
            ));
        }
        for (dep_name, dep_range) in &version_info.optional_dependencies {
            if is_wasm_optional(dep_name) && !version_info.dependencies.contains_key(dep_name) {
                queue.push((
                    dep_name.clone(),
                    dep_range.clone(),
                    install_path.clone(),
                    true,
                ));
            }
        }
    }

    Ok(tree)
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
            optional_dependencies: HashMap::new(),
            cpu: Vec::new(),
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
}
