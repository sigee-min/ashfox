//! GLB 2 framing for metadata readers and client normalization. BIN stays borrowed.
use serde_json::Value;

pub const MAX_INPUT_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_JSON_BYTES: usize = 32 * 1024 * 1024;
pub const GLB_MAGIC: u32 = 0x4654_6C67;
pub const GLB_VERSION: u32 = 2;
pub const CHUNK_JSON: u32 = 0x4E4F_534A;
pub const CHUNK_BIN: u32 = 0x004E_4942;

#[derive(Debug, thiserror::Error)]
pub enum ContainerError {
    #[error("{0}")]
    Invalid(String),
    #[error("{0}")]
    Limit(String),
}

/// Read exactly one JSON chunk and at most one complete BIN chunk.
pub fn parse_glb(
    bytes: &[u8],
    input_limit: usize,
    json_limit: usize,
) -> Result<(Value, &[u8]), ContainerError> {
    use ContainerError::{Invalid, Limit};
    if bytes.len() > input_limit {
        return Err(Limit(format!(
            "input size {} exceeds limit {input_limit}",
            bytes.len()
        )));
    }
    let Some((header, body)) = bytes.split_at_checked(20) else {
        return Err(Invalid(
            "GLB smaller than 20-byte header + JSON chunk".into(),
        ));
    };
    let word = |chunk: &[u8], i: usize| u32::from_le_bytes(chunk[i..i + 4].try_into().unwrap());
    if word(header, 0) != GLB_MAGIC {
        return Err(Invalid("invalid GLB magic".into()));
    }
    let version = word(header, 4);
    if version != GLB_VERSION {
        return Err(Invalid(format!(
            "unsupported GLB version {version} (expected 2)"
        )));
    }
    let length = word(header, 8) as usize;
    if length != bytes.len() {
        return Err(Invalid(format!(
            "declared GLB length {length} does not match byte length {}",
            bytes.len()
        )));
    }
    if word(header, 16) != CHUNK_JSON {
        return Err(Invalid("first GLB chunk is not JSON".into()));
    }
    let json_len = word(header, 12) as usize;
    if !json_len.is_multiple_of(4) || json_len > json_limit {
        return Err(Limit(format!(
            "JSON chunk length {json_len} invalid or exceeds limit {json_limit}"
        )));
    }
    let (json, rest) = body
        .split_at_checked(json_len)
        .ok_or_else(|| Invalid("truncated JSON chunk".into()))?;
    let bin = if rest.is_empty() {
        rest
    } else {
        let (header, bin) = rest
            .split_at_checked(8)
            .ok_or_else(|| Invalid("truncated BIN chunk header".into()))?;
        if word(header, 4) != CHUNK_BIN {
            return Err(Invalid("second GLB chunk is not BIN".into()));
        }
        let size = word(header, 0) as usize;
        if !size.is_multiple_of(4) {
            return Err(Invalid("BIN chunk length not 4-byte aligned".into()));
        }
        if size != bin.len() {
            return Err(Invalid(
                "BIN chunk length does not match remaining bytes".into(),
            ));
        }
        bin
    };
    let doc: Value =
        serde_json::from_slice(json).map_err(|e| Invalid(format!("invalid JSON chunk: {e}")))?;
    if !doc.is_object() {
        return Err(Invalid("JSON root must be an object".into()));
    }
    Ok((doc, bin))
}
