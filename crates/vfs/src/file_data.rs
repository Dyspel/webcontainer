/// Utility functions for file content handling.

/// Truncate or extend file contents to the specified length.
pub fn resize_contents(contents: &mut Vec<u8>, new_len: usize) {
    contents.resize(new_len, 0);
}
