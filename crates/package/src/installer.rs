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

/// Simple gzip decompressor (DEFLATE).
/// Handles the gzip header and uses a minimal inflate implementation.
fn decompress_gzip(data: &[u8]) -> Result<Vec<u8>, String> {
    if data.len() < 10 {
        return Err("Data too short for gzip".to_string());
    }
    if data[0] != 0x1f || data[1] != 0x8b {
        return Err("Not a gzip file".to_string());
    }
    if data[2] != 8 {
        return Err("Unsupported compression method".to_string());
    }

    let flags = data[3];
    let mut pos = 10;

    // Skip FEXTRA
    if flags & 0x04 != 0 {
        if pos + 2 > data.len() {
            return Err("Truncated gzip FEXTRA".to_string());
        }
        let xlen = data[pos] as usize | ((data[pos + 1] as usize) << 8);
        pos += 2 + xlen;
    }
    // Skip FNAME
    if flags & 0x08 != 0 {
        while pos < data.len() && data[pos] != 0 {
            pos += 1;
        }
        pos += 1; // skip null terminator
    }
    // Skip FCOMMENT
    if flags & 0x10 != 0 {
        while pos < data.len() && data[pos] != 0 {
            pos += 1;
        }
        pos += 1;
    }
    // Skip FHCRC
    if flags & 0x02 != 0 {
        pos += 2;
    }

    if pos >= data.len() {
        return Err("Truncated gzip data".to_string());
    }

    // The compressed data (DEFLATE) is from pos to len-8 (last 8 bytes are CRC32 + ISIZE)
    let compressed = &data[pos..data.len().saturating_sub(8)];

    // Read original size from the last 4 bytes
    let isize_bytes = &data[data.len() - 4..];
    let original_size = u32::from_le_bytes([
        isize_bytes[0],
        isize_bytes[1],
        isize_bytes[2],
        isize_bytes[3],
    ]) as usize;

    inflate_raw(compressed, original_size)
}

/// Minimal DEFLATE decompressor.
/// Handles stored blocks, fixed Huffman, and dynamic Huffman.
fn inflate_raw(data: &[u8], _size_hint: usize) -> Result<Vec<u8>, String> {
    let mut output = Vec::with_capacity(_size_hint);
    let mut reader = BitReader::new(data);

    loop {
        let bfinal = reader.read_bits(1)?;
        let btype = reader.read_bits(2)?;

        match btype {
            0 => {
                // Stored block
                reader.align_byte();
                let len = reader.read_u16_le()?;
                let _nlen = reader.read_u16_le()?;
                for _ in 0..len {
                    output.push(reader.read_byte()?);
                }
            }
            1 => {
                // Fixed Huffman codes
                inflate_block_fixed(&mut reader, &mut output)?;
            }
            2 => {
                // Dynamic Huffman codes
                inflate_block_dynamic(&mut reader, &mut output)?;
            }
            _ => return Err("Invalid DEFLATE block type".to_string()),
        }

        if bfinal != 0 {
            break;
        }
    }

    Ok(output)
}

fn inflate_block_fixed(reader: &mut BitReader, output: &mut Vec<u8>) -> Result<(), String> {
    // Build fixed Huffman trees
    let mut lit_lengths = vec![0u8; 288];
    for item in lit_lengths.iter_mut().take(144) {
        *item = 8;
    }
    for item in lit_lengths.iter_mut().take(256).skip(144) {
        *item = 9;
    }
    for item in lit_lengths.iter_mut().take(280).skip(256) {
        *item = 7;
    }
    for item in lit_lengths.iter_mut().take(288).skip(280) {
        *item = 8;
    }

    let dist_lengths = vec![5u8; 32];

    let lit_tree = HuffmanTree::from_lengths(&lit_lengths)?;
    let dist_tree = HuffmanTree::from_lengths(&dist_lengths)?;

    inflate_codes(reader, output, &lit_tree, &dist_tree)
}

fn inflate_block_dynamic(reader: &mut BitReader, output: &mut Vec<u8>) -> Result<(), String> {
    let hlit = reader.read_bits(5)? as usize + 257;
    let hdist = reader.read_bits(5)? as usize + 1;
    let hclen = reader.read_bits(4)? as usize + 4;

    // Code length code lengths
    let order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
    let mut cl_lengths = vec![0u8; 19];
    for i in 0..hclen {
        cl_lengths[order[i]] = reader.read_bits(3)? as u8;
    }

    let cl_tree = HuffmanTree::from_lengths(&cl_lengths)?;

    // Decode literal/length + distance code lengths
    let total = hlit + hdist;
    let mut lengths = Vec::with_capacity(total);
    while lengths.len() < total {
        let sym = cl_tree.decode(reader)?;
        match sym {
            0..=15 => lengths.push(sym as u8),
            16 => {
                let repeat = reader.read_bits(2)? as usize + 3;
                let last = *lengths.last().ok_or("Invalid repeat")?;
                for _ in 0..repeat {
                    lengths.push(last);
                }
            }
            17 => {
                let repeat = reader.read_bits(3)? as usize + 3;
                for _ in 0..repeat {
                    lengths.push(0);
                }
            }
            18 => {
                let repeat = reader.read_bits(7)? as usize + 11;
                for _ in 0..repeat {
                    lengths.push(0);
                }
            }
            _ => return Err("Invalid code length symbol".to_string()),
        }
    }

    let lit_tree = HuffmanTree::from_lengths(&lengths[..hlit])?;
    let dist_tree = HuffmanTree::from_lengths(&lengths[hlit..hlit + hdist])?;

    inflate_codes(reader, output, &lit_tree, &dist_tree)
}

fn inflate_codes(
    reader: &mut BitReader,
    output: &mut Vec<u8>,
    lit_tree: &HuffmanTree,
    dist_tree: &HuffmanTree,
) -> Result<(), String> {
    let len_base = [
        3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99,
        115, 131, 163, 195, 227, 258,
    ];
    let len_extra = [
        0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
    ];
    let dist_base = [
        1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025,
        1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
    ];
    let dist_extra = [
        0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12,
        12, 13, 13,
    ];

    loop {
        let sym = lit_tree.decode(reader)?;
        if sym == 256 {
            break; // end of block
        }
        if sym < 256 {
            output.push(sym as u8);
        } else {
            // Length/distance pair
            let len_idx = (sym - 257) as usize;
            if len_idx >= len_base.len() {
                return Err(format!("Invalid length code: {}", sym));
            }
            let length =
                len_base[len_idx] + reader.read_bits(len_extra[len_idx] as u32)? as usize;

            let dist_sym = dist_tree.decode(reader)?;
            let dist_idx = dist_sym as usize;
            if dist_idx >= dist_base.len() {
                return Err(format!("Invalid distance code: {}", dist_sym));
            }
            let distance =
                dist_base[dist_idx] + reader.read_bits(dist_extra[dist_idx] as u32)? as usize;

            if distance > output.len() {
                return Err("Distance too far back".to_string());
            }

            for i in 0..length {
                let pos = output.len() - distance;
                output.push(output[pos + (i % distance)]);
            }
        }
    }

    Ok(())
}

/// Minimal Huffman tree for DEFLATE decoding.
#[allow(dead_code)]
struct HuffmanTree {
    table: Vec<(u16, u16)>,
    max_bits: u32,
    // Fast lookup table for codes up to max_bits
    lookup: Vec<i32>, // -1 = invalid, else symbol
}

impl HuffmanTree {
    fn from_lengths(lengths: &[u8]) -> Result<Self, String> {
        let max_bits = *lengths.iter().max().unwrap_or(&0) as u32;
        if max_bits == 0 {
            return Ok(HuffmanTree {
                table: vec![],
                max_bits: 0,
                lookup: vec![],
            });
        }

        // Count codes per bit length
        let mut bl_count = vec![0u32; max_bits as usize + 1];
        for &len in lengths {
            if len > 0 {
                bl_count[len as usize] += 1;
            }
        }

        // Compute next_code
        let mut next_code = vec![0u32; max_bits as usize + 1];
        let mut code = 0u32;
        for bits in 1..=max_bits as usize {
            code = (code + bl_count[bits - 1]) << 1;
            next_code[bits] = code;
        }

        // Assign codes
        let mut table = Vec::new();
        let lookup_size = 1 << max_bits;
        let mut lookup = vec![-1i32; lookup_size];

        for (sym, &len) in lengths.iter().enumerate() {
            if len == 0 {
                continue;
            }
            let bits = len as u32;
            let code = next_code[len as usize];
            next_code[len as usize] += 1;

            table.push((code as u16, len as u16));

            // Fill lookup table — reverse the bits for matching
            let reversed = reverse_bits(code, bits);
            let fill = 1 << (max_bits - bits);
            for i in 0..fill {
                let idx = reversed | (i << bits);
                if (idx as usize) < lookup_size {
                    lookup[idx as usize] = sym as i32;
                }
            }
        }

        Ok(HuffmanTree {
            table,
            max_bits,
            lookup,
        })
    }

    fn decode(&self, reader: &mut BitReader) -> Result<u16, String> {
        if self.max_bits == 0 {
            return Err("Empty Huffman tree".to_string());
        }

        let bits = reader.peek_bits(self.max_bits)?;
        let sym = self.lookup[bits as usize];
        if sym >= 0 {
            // Find the actual bit length for this symbol
            // by trying increasing lengths
            for len in 1..=self.max_bits {
                let masked = bits & ((1 << len) - 1);
                let idx = masked as usize;
                if idx < self.lookup.len() && self.lookup[idx] == sym {
                    reader.advance_bits(len);
                    return Ok(sym as u16);
                }
            }
            // Fallback: use max_bits
            reader.advance_bits(self.max_bits);
            return Ok(sym as u16);
        }

        Err("Invalid Huffman code".to_string())
    }
}

fn reverse_bits(mut val: u32, bits: u32) -> u32 {
    let mut result = 0u32;
    for _ in 0..bits {
        result = (result << 1) | (val & 1);
        val >>= 1;
    }
    result
}

/// Bitwise reader for DEFLATE streams.
#[allow(dead_code)]
struct BitReader<'a> {
    data: &'a [u8],
    pos: usize,
    bit_pos: u32,
    buffer: u64,
    bits_in_buffer: u32,
}

impl<'a> BitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        let mut reader = BitReader {
            data,
            pos: 0,
            bit_pos: 0,
            buffer: 0,
            bits_in_buffer: 0,
        };
        reader.fill_buffer();
        reader
    }

    fn fill_buffer(&mut self) {
        while self.bits_in_buffer <= 56 && self.pos < self.data.len() {
            self.buffer |= (self.data[self.pos] as u64) << self.bits_in_buffer;
            self.pos += 1;
            self.bits_in_buffer += 8;
        }
    }

    fn read_bits(&mut self, n: u32) -> Result<u32, String> {
        if n == 0 {
            return Ok(0);
        }
        self.fill_buffer();
        if self.bits_in_buffer < n {
            return Err("Unexpected end of data".to_string());
        }
        let mask = (1u64 << n) - 1;
        let val = (self.buffer & mask) as u32;
        self.buffer >>= n;
        self.bits_in_buffer -= n;
        Ok(val)
    }

    fn peek_bits(&mut self, n: u32) -> Result<u32, String> {
        self.fill_buffer();
        if self.bits_in_buffer < n {
            return Err("Unexpected end of data".to_string());
        }
        let mask = (1u64 << n) - 1;
        Ok((self.buffer & mask) as u32)
    }

    fn advance_bits(&mut self, n: u32) {
        self.buffer >>= n;
        self.bits_in_buffer -= n;
    }

    fn align_byte(&mut self) {
        let skip = self.bits_in_buffer % 8;
        if skip > 0 {
            self.buffer >>= skip;
            self.bits_in_buffer -= skip;
        }
    }

    fn read_byte(&mut self) -> Result<u8, String> {
        self.read_bits(8).map(|v| v as u8)
    }

    fn read_u16_le(&mut self) -> Result<u16, String> {
        let lo = self.read_byte()? as u16;
        let hi = self.read_byte()? as u16;
        Ok(lo | (hi << 8))
    }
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
        let is_directory = type_flag == b'5';

        // Read prefix (345..500) for long paths (UStar)
        let prefix = read_tar_string(&header[345..500]);
        let full_path = if prefix.is_empty() {
            name
        } else {
            format!("{}/{}", prefix, name)
        };

        pos += 512; // skip header

        // Read file data
        let file_data = if size > 0 && pos + size <= data.len() {
            data[pos..pos + size].to_vec()
        } else {
            Vec::new()
        };

        // Advance past data blocks (512-byte aligned)
        let data_blocks = (size + 511) / 512;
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
    fn test_parse_tar_string() {
        let mut bytes = [0u8; 100];
        bytes[..5].copy_from_slice(b"hello");
        assert_eq!(read_tar_string(&bytes), "hello");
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
