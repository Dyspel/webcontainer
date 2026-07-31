use crate::resolver::ResolvedTree;
use webcontainer_vfs::Vfs;
use std::collections::HashMap;

/// Error during installation.
#[derive(Debug)]
pub enum InstallError {
    Vfs(String),
    Tar(String),
}

impl std::fmt::Display for InstallError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            InstallError::Vfs(e) => write!(f, "VFS error: {}", e),
            InstallError::Tar(e) => write!(f, "Tarball error: {}", e),
        }
    }
}

/// Install resolved packages into the VFS.
///
/// `tarballs` maps "name@version" to the raw tarball bytes (fetched by JS side).
/// The installer unpacks each tarball into the appropriate node_modules path.
pub fn install(
    vfs: &mut Vfs,
    project_root: &str,
    tree: &ResolvedTree,
    tarballs: &HashMap<String, Vec<u8>>,
) -> Result<InstallReport, InstallError> {
    let mut report = InstallReport::default();

    // Create the top-level node_modules
    let nm_path = format!("{}/node_modules", project_root);
    vfs.mkdir(&nm_path, true)
        .map_err(|e| InstallError::Vfs(e.to_string()))?;

    for (install_path, pkg) in &tree.packages {
        let full_path = format!("{}/{}", project_root, install_path);
        let tarball_key = format!("{}@{}", pkg.name, pkg.version);

        // If a DIFFERENT version of this package already occupies the install
        // path, remove it before unpacking. Unpacking over an existing tree
        // leaves stale files from the old version wherever the new one has no
        // file at the same path — a mixed-version package.
        //
        // MEASURED (P13c, 2026-07-31): the qwik fixture ships undici 7.25.0
        // pre-installed; resolving `undici@*` installed 8.9.0 over it, and the
        // build then died inside undici with
        //   TypeError: webidl.util.markAsUncloneable is not a function
        // — a 7.25.0 file (cachestorage.js, its call site matches the zip's
        // copy line-for-line) executing against 8.9.0's webidl. Same-version
        // installs are left in place: overwriting them is redundant work and
        // fixture-preinstalled trees stay valid.
        let existing_pkg_json = format!("{}/package.json", full_path);
        if let Ok(bytes) = vfs.read_file(&existing_pkg_json) {
            let same_version = serde_json::from_slice::<serde_json::Value>(&bytes)
                .ok()
                .and_then(|j| j.get("version").and_then(|v| v.as_str()).map(String::from))
                .map(|v| v == pkg.version.to_string())
                .unwrap_or(false);
            if !same_version {
                vfs.rm(&full_path, true)
                    .map_err(|e| InstallError::Vfs(e.to_string()))?;
            }
        }

        // Create directory structure
        vfs.mkdir(&full_path, true)
            .map_err(|e| InstallError::Vfs(e.to_string()))?;

        // Unpack tarball if available
        if let Some(data) = tarballs.get(&tarball_key) {
            unpack_tarball(vfs, &full_path, data)?;
            report.installed += 1;
        } else {
            // No tarball data — create a minimal package.json
            let pkg_json = serde_json::json!({
                "name": pkg.name,
                "version": pkg.version.to_string(),
                "main": "index.js",
            });
            let pkg_json_path = format!("{}/package.json", full_path);
            vfs.write_file(&pkg_json_path, pkg_json.to_string().into_bytes())
                .map_err(|e| InstallError::Vfs(e.to_string()))?;
            report.installed += 1;
        }

        // Set up bin links
        for (bin_name, bin_path) in &pkg.bin {
            let bin_link_dir = format!("{}/node_modules/.bin", project_root);
            vfs.mkdir(&bin_link_dir, true)
                .map_err(|e| InstallError::Vfs(e.to_string()))?;

            // Create a shell script that invokes the binary
            let target = format!("../{}/{}", pkg.name, bin_path);
            let bin_link_path = format!("{}/{}", bin_link_dir, bin_name);
            let shim_content = format!("#!/usr/bin/env node\nrequire('{}')\n", target);
            vfs.write_file(&bin_link_path, shim_content.into_bytes())
                .map_err(|e| InstallError::Vfs(e.to_string()))?;
        }
    }

    report.total = tree.packages.len();
    Ok(report)
}

/// Unpack a npm tarball (gzipped tar) into a directory in the VFS.
///
/// npm tarballs have a `package/` prefix on all entries, which we strip.
fn unpack_tarball(vfs: &mut Vfs, dest: &str, data: &[u8]) -> Result<(), InstallError> {
    // npm tarballs are gzip-compressed tar archives.
    // We decompress gzip first, then iterate tar entries.
    let decompressed = decompress_gzip(data).map_err(InstallError::Tar)?;
    let entries = parse_tar(&decompressed).map_err(InstallError::Tar)?;

    for entry in entries {
        // Strip the "package/" prefix that npm tarballs use
        let path = entry
            .path
            .strip_prefix("package/")
            .unwrap_or(&entry.path);

        if path.is_empty() || path == "." {
            continue;
        }

        let full_path = format!("{}/{}", dest, path);

        if entry.is_directory {
            vfs.mkdir(&full_path, true)
                .map_err(|e| InstallError::Vfs(e.to_string()))?;
        } else {
            // Ensure parent directory exists
            if let Some(parent_end) = full_path.rfind('/') {
                let parent = &full_path[..parent_end];
                vfs.mkdir(parent, true)
                    .map_err(|e| InstallError::Vfs(e.to_string()))?;
            }
            vfs.write_file(&full_path, entry.data)
                .map_err(|e| InstallError::Vfs(e.to_string()))?;
        }
    }

    Ok(())
}

/// Decompress gzip data using flate2.
fn decompress_gzip(data: &[u8]) -> Result<Vec<u8>, String> {
    use flate2::read::GzDecoder;
    use std::io::Read;

    let mut decoder = GzDecoder::new(data);
    let mut output = Vec::new();
    decoder
        .read_to_end(&mut output)
        .map_err(|e| format!("gzip decompression failed: {}", e))?;
    Ok(output)
}

/// Minimal tar archive parser.
struct TarEntry {
    path: String,
    data: Vec<u8>,
    is_directory: bool,
}

fn parse_tar(data: &[u8]) -> Result<Vec<TarEntry>, String> {
    let mut entries = Vec::new();
    let mut pos = 0;
    let mut gnu_long_name: Option<String> = None;

    while pos + 512 <= data.len() {
        let header = &data[pos..pos + 512];

        // Check for end-of-archive (two zero blocks)
        if header.iter().all(|&b| b == 0) {
            break;
        }

        // Read filename (0..100)
        let name = read_tar_string(&header[0..100]);

        // Read size (124..136) as octal
        let size_str = read_tar_string(&header[124..136]);
        let size = usize::from_str_radix(size_str.trim(), 8)
            .map_err(|_| format!("Invalid tar size: '{}'", size_str))?;

        // Read type flag (156)
        let type_flag = header[156];

        pos += 512; // skip header

        // Handle GNU long filename (type 'L')
        if type_flag == b'L' {
            if size > 0 && pos + size <= data.len() {
                let long_name = read_tar_string(&data[pos..pos + size]);
                gnu_long_name = Some(long_name);
            }
            let data_blocks = size.div_ceil(512);
            pos += data_blocks * 512;
            continue;
        }

        // Handle PAX extended headers (type 'x' or 'g') — skip data blocks
        if type_flag == b'x' || type_flag == b'g' {
            let data_blocks = size.div_ceil(512);
            pos += data_blocks * 512;
            continue;
        }

        let is_directory = type_flag == b'5';

        // Determine full path: GNU long name > UStar prefix/name > name
        let full_path = if let Some(long_name) = gnu_long_name.take() {
            long_name
        } else {
            // Read prefix (345..500) for long paths (UStar)
            let prefix = read_tar_string(&header[345..500]);
            if prefix.is_empty() {
                name
            } else {
                format!("{}/{}", prefix, name)
            }
        };

        // Read file data
        let file_data = if size > 0 && pos + size <= data.len() {
            data[pos..pos + size].to_vec()
        } else {
            Vec::new()
        };

        // Advance past data blocks (512-byte aligned)
        let data_blocks = size.div_ceil(512);
        pos += data_blocks * 512;

        if !full_path.is_empty() {
            entries.push(TarEntry {
                path: full_path,
                data: file_data,
                is_directory,
            });
        }
    }

    Ok(entries)
}

fn read_tar_string(bytes: &[u8]) -> String {
    let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
    String::from_utf8_lossy(&bytes[..end]).to_string()
}

/// Report of an installation operation.
#[derive(Debug, Default)]
pub struct InstallReport {
    pub total: usize,
    pub installed: usize,
}

impl std::fmt::Display for InstallReport {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "installed {} packages", self.installed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_decompress_gzip() {
        use flate2::write::GzEncoder;
        use flate2::Compression;
        use std::io::Write;

        let original = b"Hello, world! This is a test of gzip compression.";
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(original).unwrap();
        let compressed = encoder.finish().unwrap();

        let decompressed = decompress_gzip(&compressed).unwrap();
        assert_eq!(decompressed, original);
    }

    #[test]
    fn test_decompress_gzip_invalid() {
        let result = decompress_gzip(b"not gzip data");
        assert!(result.is_err());
    }

    #[test]
    fn test_parse_tar_string() {
        let mut bytes = [0u8; 100];
        bytes[..5].copy_from_slice(b"hello");
        assert_eq!(read_tar_string(&bytes), "hello");
    }

    #[test]
    fn test_parse_tar_gnu_long_name() {
        // Build a minimal tar with a GNU long name (type 'L') entry
        let long_name = "very/long/path/that/exceeds/normal/tar/header/limits/and/needs/gnu/extension/support/for/the/filename.txt";
        let long_name_bytes = long_name.as_bytes();

        let mut tar_data = Vec::new();

        // GNU long name header (type 'L')
        let mut header = [0u8; 512];
        header[..13].copy_from_slice(b"././@LongLink");
        // Size in octal
        let size_oct = format!("{:011o}", long_name_bytes.len());
        header[124..124 + size_oct.len()].copy_from_slice(size_oct.as_bytes());
        header[156] = b'L'; // type flag
        tar_data.extend_from_slice(&header);

        // Long name data block (512-byte aligned)
        let mut name_block = vec![0u8; 512];
        name_block[..long_name_bytes.len()].copy_from_slice(long_name_bytes);
        tar_data.extend_from_slice(&name_block);

        // Actual file header (normal type '0')
        let mut file_header = [0u8; 512];
        // Short name (will be overridden by GNU long name)
        file_header[..8].copy_from_slice(b"short.tx");
        let file_content = b"hello";
        let size_oct = format!("{:011o}", file_content.len());
        file_header[124..124 + size_oct.len()].copy_from_slice(size_oct.as_bytes());
        file_header[156] = b'0';
        tar_data.extend_from_slice(&file_header);

        // File data block
        let mut data_block = [0u8; 512];
        data_block[..file_content.len()].copy_from_slice(file_content);
        tar_data.extend_from_slice(&data_block);

        // End-of-archive
        tar_data.extend_from_slice(&[0u8; 1024]);

        let entries = parse_tar(&tar_data).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, long_name);
        assert_eq!(entries[0].data, b"hello");
    }

    #[test]
    fn test_parse_tar_pax_headers_skipped() {
        // Build a tar with a PAX extended header (type 'x') followed by a normal file
        let mut tar_data = Vec::new();

        // PAX header entry
        let mut pax_header = [0u8; 512];
        pax_header[..11].copy_from_slice(b"PaxHeader/0");
        let pax_data = b"20 path=myfile.txt\n";
        let size_oct = format!("{:011o}", pax_data.len());
        pax_header[124..124 + size_oct.len()].copy_from_slice(size_oct.as_bytes());
        pax_header[156] = b'x'; // PAX type
        tar_data.extend_from_slice(&pax_header);

        // PAX data block
        let mut pax_block = [0u8; 512];
        pax_block[..pax_data.len()].copy_from_slice(pax_data);
        tar_data.extend_from_slice(&pax_block);

        // Actual file
        let mut file_header = [0u8; 512];
        file_header[..10].copy_from_slice(b"myfile.txt");
        let content = b"content";
        let size_oct = format!("{:011o}", content.len());
        file_header[124..124 + size_oct.len()].copy_from_slice(size_oct.as_bytes());
        file_header[156] = b'0';
        tar_data.extend_from_slice(&file_header);

        let mut data_block = [0u8; 512];
        data_block[..content.len()].copy_from_slice(content);
        tar_data.extend_from_slice(&data_block);

        // End-of-archive
        tar_data.extend_from_slice(&[0u8; 1024]);

        let entries = parse_tar(&tar_data).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, "myfile.txt");
        assert_eq!(entries[0].data, b"content");
    }

    #[test]
    fn test_install_without_tarballs() {
        let mut vfs = Vfs::new();
        vfs.mkdir("/project", false).unwrap();

        let mut tree = ResolvedTree::default();
        tree.packages.insert(
            "node_modules/foo".to_string(),
            crate::resolver::ResolvedPackage {
                name: "foo".to_string(),
                version: "1.0.0".parse().unwrap(),
                tarball_url: String::new(),
                integrity: None,
                dependencies: HashMap::new(),
                bin: vec![],
                install_path: "node_modules/foo".to_string(),
            },
        );

        let tarballs = HashMap::new();
        let report = install(&mut vfs, "/project", &tree, &tarballs).unwrap();
        assert_eq!(report.installed, 1);

        // package.json should be created
        let data = vfs
            .read_file("/project/node_modules/foo/package.json")
            .unwrap();
        let json: serde_json::Value =
            serde_json::from_slice(&data).unwrap();
        assert_eq!(json["name"], "foo");
        assert_eq!(json["version"], "1.0.0");
    }
}
