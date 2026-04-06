/// Path resolution utilities for the virtual filesystem.

/// Normalize a path: resolve `.`, `..`, collapse multiple slashes, ensure leading `/`.
pub fn normalize(path: &str) -> String {
    let mut components: Vec<&str> = Vec::new();

    for component in path.split('/') {
        match component {
            "" | "." => {}
            ".." => {
                components.pop();
            }
            other => {
                components.push(other);
            }
        }
    }

    let result = format!("/{}", components.join("/"));
    result
}

/// Split a path into parent directory and basename.
/// Returns (parent, name). For "/" returns ("/", "").
pub fn split(path: &str) -> (&str, &str) {
    let normalized = path.trim_end_matches('/');
    if normalized.is_empty() {
        return ("/", "");
    }
    match normalized.rfind('/') {
        Some(0) => ("/", &normalized[1..]),
        Some(pos) => (&normalized[..pos], &normalized[pos + 1..]),
        None => (".", normalized),
    }
}

/// Join two path segments.
pub fn join(base: &str, child: &str) -> String {
    if child.starts_with('/') {
        return normalize(child);
    }
    let combined = if base.ends_with('/') {
        format!("{}{}", base, child)
    } else {
        format!("{}/{}", base, child)
    };
    normalize(&combined)
}

/// Check if a path is absolute.
pub fn is_absolute(path: &str) -> bool {
    path.starts_with('/')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_normalize() {
        assert_eq!(normalize("/"), "/");
        assert_eq!(normalize("/foo/bar"), "/foo/bar");
        assert_eq!(normalize("/foo/../bar"), "/bar");
        assert_eq!(normalize("/foo/./bar"), "/foo/bar");
        assert_eq!(normalize("//foo///bar//"), "/foo/bar");
        assert_eq!(normalize("/foo/bar/.."), "/foo");
        assert_eq!(normalize("/.."), "/");
    }

    #[test]
    fn test_split() {
        assert_eq!(split("/foo/bar"), ("/foo", "bar"));
        assert_eq!(split("/foo"), ("/", "foo"));
        assert_eq!(split("/"), ("/", ""));
    }

    #[test]
    fn test_join() {
        assert_eq!(join("/foo", "bar"), "/foo/bar");
        assert_eq!(join("/foo", "/bar"), "/bar");
        assert_eq!(join("/foo/", "bar"), "/foo/bar");
    }
}
