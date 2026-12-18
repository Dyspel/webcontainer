use serde::{Deserialize, Deserializer, Serialize};
use std::collections::HashMap;

/// Deserialize a field that might be a string, boolean, number, or null
/// in the npm registry. Non-string values are coerced to None.
fn string_or_none<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: Deserializer<'de>,
{
    let v: serde_json::Value = Deserialize::deserialize(deserializer)?;
    match v {
        serde_json::Value::String(s) => Ok(Some(s)),
        serde_json::Value::Null => Ok(None),
        _ => Ok(None), // false, true, number → skip
    }
}

/// Deserialize a string field that might be boolean/null in some
/// registry entries. Non-strings become empty string.
fn lenient_string<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: Deserializer<'de>,
{
    let v: serde_json::Value = Deserialize::deserialize(deserializer)?;
    match v {
        serde_json::Value::String(s) => Ok(s),
        _ => Ok(String::new()),
    }
}

/// Deserialize a HashMap<String,String> that might have non-string values
/// (e.g., `"bundleDependencies": false` in some packages).
fn lenient_string_map<'de, D>(deserializer: D) -> Result<HashMap<String, String>, D::Error>
where
    D: Deserializer<'de>,
{
    let v: serde_json::Value = Deserialize::deserialize(deserializer)?;
    match v {
        serde_json::Value::Object(map) => {
            let mut result = HashMap::new();
            for (k, val) in map {
                if let serde_json::Value::String(s) = val {
                    result.insert(k, s);
                }
            }
            Ok(result)
        }
        _ => Ok(HashMap::new()),
    }
}

/// Deserialize a list of strings that might be missing, a single string, or
/// hold non-strings. Non-strings are dropped.
fn lenient_string_list<'de, D>(deserializer: D) -> Result<Vec<String>, D::Error>
where
    D: Deserializer<'de>,
{
    let v: serde_json::Value = Deserialize::deserialize(deserializer)?;
    match v {
        serde_json::Value::Array(items) => Ok(items
            .into_iter()
            .filter_map(|i| match i {
                serde_json::Value::String(s) => Some(s),
                _ => None,
            })
            .collect()),
        serde_json::Value::String(s) => Ok(vec![s]),
        _ => Ok(Vec::new()),
    }
}

/// Abbreviated npm registry metadata for a package.
/// Fetched from: https://registry.npmjs.org/{name}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PackageMetadata {
    #[serde(default, deserialize_with = "lenient_string")]
    pub name: String,
    #[serde(rename = "dist-tags", default)]
    pub dist_tags: HashMap<String, String>,
    #[serde(default)]
    pub versions: HashMap<String, VersionInfo>,
}

/// Information about a specific published version.
/// The npm registry is notorious for inconsistent types in its JSON
/// (e.g., `"module": false`, `"repository": true`), so we use lenient
/// deserializers for all optional/potentially-non-string fields.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VersionInfo {
    #[serde(default, deserialize_with = "lenient_string")]
    pub name: String,
    #[serde(default, deserialize_with = "lenient_string")]
    pub version: String,
    #[serde(default, deserialize_with = "lenient_string_map")]
    pub dependencies: HashMap<String, String>,
    #[serde(
        rename = "devDependencies",
        default,
        deserialize_with = "lenient_string_map"
    )]
    pub dev_dependencies: HashMap<String, String>,
    #[serde(
        rename = "peerDependencies",
        default,
        deserialize_with = "lenient_string_map"
    )]
    pub peer_dependencies: HashMap<String, String>,
    #[serde(
        rename = "peerDependenciesMeta",
        default,
        deserialize_with = "lenient_peer_meta"
    )]
    pub peer_dependencies_meta: HashMap<String, PeerMeta>,
    #[serde(
        rename = "optionalDependencies",
        default,
        deserialize_with = "lenient_string_map"
    )]
    pub optional_dependencies: HashMap<String, String>,
    /// The `cpu` field: architectures the package runs on (`["wasm32"]` for
    /// a napi-rs WASI binding). Empty when the package does not say.
    #[serde(default, deserialize_with = "lenient_string_list")]
    pub cpu: Vec<String>,
    /// The `os` field: platforms the package runs on, or `!name` for ones it
    /// does not. Empty when the package does not say.
    #[serde(default, deserialize_with = "lenient_string_list")]
    pub os: Vec<String>,
    #[serde(default)]
    pub bin: BinField,
    #[serde(default, deserialize_with = "lenient_string_map")]
    pub scripts: HashMap<String, String>,
    #[serde(default, deserialize_with = "string_or_none")]
    pub main: Option<String>,
    #[serde(default, deserialize_with = "string_or_none")]
    pub module: Option<String>,
    #[serde(default, deserialize_with = "string_or_none")]
    pub types: Option<String>,
    #[serde(default)]
    pub exports: Option<serde_json::Value>,
    #[serde(default)]
    pub dist: DistInfo,
}

/// What `peerDependenciesMeta` says about one peer dependency.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PeerMeta {
    #[serde(default)]
    pub optional: bool,
}

/// Entries that are not `{ "optional": bool }` are dropped, not an error.
fn lenient_peer_meta<'de, D>(deserializer: D) -> Result<HashMap<String, PeerMeta>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(value
        .as_object()
        .map(|map| {
            map.iter()
                .filter_map(|(k, v)| Some((k.clone(), serde_json::from_value(v.clone()).ok()?)))
                .collect()
        })
        .unwrap_or_default())
}

/// Package distribution info.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DistInfo {
    #[serde(default)]
    pub tarball: String,
    #[serde(default)]
    pub shasum: String,
    #[serde(default)]
    pub integrity: Option<String>,
}

/// The "bin" field can be a string or a map.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum BinField {
    Single(String),
    Map(HashMap<String, String>),
}

impl Default for BinField {
    fn default() -> Self {
        BinField::Map(HashMap::new())
    }
}

impl BinField {
    /// Get all binary entries as (name, path) pairs.
    pub fn entries(&self, package_name: &str) -> Vec<(String, String)> {
        match self {
            BinField::Single(path) => {
                // When "bin" is a string, the binary name is the package name
                let name = package_name.rsplit('/').next().unwrap_or(package_name);
                vec![(name.to_string(), path.clone())]
            }
            BinField::Map(map) => map.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
        }
    }
}

/// A local package.json file.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PackageJson {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub dependencies: HashMap<String, String>,
    #[serde(rename = "devDependencies", default)]
    pub dev_dependencies: HashMap<String, String>,
    #[serde(rename = "peerDependencies", default)]
    pub peer_dependencies: HashMap<String, String>,
    #[serde(rename = "optionalDependencies", default)]
    pub optional_dependencies: HashMap<String, String>,
    #[serde(default)]
    pub scripts: HashMap<String, String>,
    #[serde(default)]
    pub main: Option<String>,
    #[serde(default)]
    pub module: Option<String>,
    #[serde(default)]
    pub bin: BinField,
}
