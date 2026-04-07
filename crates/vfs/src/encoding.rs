use crate::error::VfsError;

/// Decode bytes to string using the specified encoding.
pub fn decode(data: &[u8], encoding: &str) -> Result<String, VfsError> {
    match encoding {
        "utf8" | "utf-8" => String::from_utf8(data.to_vec())
            .map_err(|e| VfsError::Other(format!("UTF-8 decode error: {}", e))),
        "ascii" | "latin1" | "binary" => {
            Ok(data.iter().map(|&b| b as char).collect())
        }
        "base64" => {
            Ok(base64_encode(data))
        }
        "hex" => {
            Ok(data.iter().map(|b| format!("{:02x}", b)).collect())
        }
        other => Err(VfsError::Other(format!("Unsupported encoding: {}", other))),
    }
}

/// Encode a string to bytes using the specified encoding.
pub fn encode(data: &str, encoding: &str) -> Result<Vec<u8>, VfsError> {
    match encoding {
        "utf8" | "utf-8" => Ok(data.as_bytes().to_vec()),
        "ascii" | "latin1" | "binary" => {
            Ok(data.chars().map(|c| c as u8).collect())
        }
        "base64" => {
            base64_decode(data).map_err(|e| VfsError::Other(format!("Base64 decode error: {}", e)))
        }
        "hex" => {
            hex_decode(data).map_err(|e| VfsError::Other(format!("Hex decode error: {}", e)))
        }
        other => Err(VfsError::Other(format!("Unsupported encoding: {}", other))),
    }
}

fn base64_encode(data: &[u8]) -> String {
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut result = String::new();
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        result.push(CHARS[((triple >> 18) & 0x3F) as usize] as char);
        result.push(CHARS[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            result.push(CHARS[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            result.push('=');
        }
        if chunk.len() > 2 {
            result.push(CHARS[(triple & 0x3F) as usize] as char);
        } else {
            result.push('=');
        }
    }
    result
}

fn base64_decode(data: &str) -> Result<Vec<u8>, String> {
    const DECODE: [i8; 128] = {
        let mut table = [-1i8; 128];
        let chars = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut i = 0;
        while i < 64 {
            table[chars[i] as usize] = i as i8;
            i += 1;
        }
        table
    };

    let data = data.trim_end_matches('=');
    let mut result = Vec::new();
    let bytes: Vec<u8> = data.bytes().collect();

    for chunk in bytes.chunks(4) {
        let mut buf = [0u32; 4];
        for (i, &b) in chunk.iter().enumerate() {
            if b >= 128 || DECODE[b as usize] < 0 {
                return Err(format!("Invalid base64 character: {}", b as char));
            }
            buf[i] = DECODE[b as usize] as u32;
        }
        let triple = (buf[0] << 18) | (buf[1] << 12) | (buf[2] << 6) | buf[3];
        result.push((triple >> 16) as u8);
        if chunk.len() > 2 {
            result.push((triple >> 8) as u8);
        }
        if chunk.len() > 3 {
            result.push(triple as u8);
        }
    }
    Ok(result)
}

fn hex_decode(data: &str) -> Result<Vec<u8>, String> {
    if !data.len().is_multiple_of(2) {
        return Err("Hex string must have even length".to_string());
    }
    (0..data.len())
        .step_by(2)
        .map(|i| {
            u8::from_str_radix(&data[i..i + 2], 16)
                .map_err(|e| format!("Invalid hex: {}", e))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_utf8_roundtrip() {
        let text = "hello world";
        let encoded = encode(text, "utf8").unwrap();
        let decoded = decode(&encoded, "utf8").unwrap();
        assert_eq!(decoded, text);
    }

    #[test]
    fn test_base64_roundtrip() {
        let data = b"hello world";
        let encoded = base64_encode(data);
        assert_eq!(encoded, "aGVsbG8gd29ybGQ=");
        let decoded = base64_decode(&encoded).unwrap();
        assert_eq!(decoded, data);
    }

    #[test]
    fn test_hex_roundtrip() {
        let data = b"\xde\xad\xbe\xef";
        let encoded: String = data.iter().map(|b| format!("{:02x}", b)).collect();
        assert_eq!(encoded, "deadbeef");
        let decoded = hex_decode(&encoded).unwrap();
        assert_eq!(decoded, data);
    }
}
