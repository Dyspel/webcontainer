use crate::ast::{Word, WordPart};
use std::collections::HashMap;
use webcontainer_vfs::Vfs;

/// POSIX `$(cmd)` command substitution, applied to raw shell input BEFORE
/// lexing. Recursive inner text is executed through the full shell pipeline
/// (`crate::executor::execute`) so nesting falls out of the recursion.
///
/// Rules:
/// - Single-quoted regions are copied verbatim (no expansion).
/// - Backslash escapes preserve the following character for the downstream
///   lexer.
/// - `$(...)` matches balanced parens, respecting single quotes inside.
/// - Trailing newlines on the substituted output are trimmed (POSIX).
pub fn substitute_commands(input: &str, ctx: &mut crate::executor::ShellContext) -> String {
    let chars: Vec<char> = input.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' && i + 1 < chars.len() {
            out.push(c);
            out.push(chars[i + 1]);
            i += 2;
        } else if c == '\'' {
            out.push(c);
            i += 1;
            while i < chars.len() && chars[i] != '\'' {
                out.push(chars[i]);
                i += 1;
            }
            if i < chars.len() {
                out.push(chars[i]);
                i += 1;
            }
        } else if c == '$' && chars.get(i + 1) == Some(&'(') {
            i += 2; // consume $(
            let mut depth = 1;
            let mut inner = String::new();
            while i < chars.len() && depth > 0 {
                let ch = chars[i];
                match ch {
                    '(' => {
                        depth += 1;
                        inner.push(ch);
                        i += 1;
                    }
                    ')' => {
                        depth -= 1;
                        if depth > 0 { inner.push(ch); }
                        i += 1;
                    }
                    '\'' => {
                        inner.push(ch);
                        i += 1;
                        while i < chars.len() && chars[i] != '\'' {
                            inner.push(chars[i]);
                            i += 1;
                        }
                        if i < chars.len() {
                            inner.push(chars[i]);
                            i += 1;
                        }
                    }
                    '\\' if i + 1 < chars.len() => {
                        inner.push(ch);
                        inner.push(chars[i + 1]);
                        i += 2;
                    }
                    _ => {
                        inner.push(ch);
                        i += 1;
                    }
                }
            }
            let (stdout, code) = crate::executor::execute(&inner, ctx);
            ctx.last_exit_code = code;
            out.push_str(stdout.trim_end_matches('\n'));
        } else {
            out.push(c);
            i += 1;
        }
    }
    out
}

/// Expand a Word into a concrete string, resolving variables.
pub fn expand_word(word: &Word, env: &HashMap<String, String>, vfs: &Vfs, cwd: &str) -> String {
    match word {
        Word::Literal(s) => {
            // Expand $VAR and ${VAR} inline in literals
            expand_variables(s, env)
        }
        Word::SingleQuoted(s) => {
            // Single-quoted strings: no expansion (POSIX behavior)
            s.clone()
        }
        Word::Quoted(parts) => {
            let mut result = String::new();
            for part in parts {
                match part {
                    WordPart::Text(s) => result.push_str(s),
                    WordPart::Variable(name) => {
                        if let Some(val) = env.get(name) {
                            result.push_str(val);
                        }
                    }
                }
            }
            result
        }
        Word::Variable(name) => env.get(name).cloned().unwrap_or_default(),
        Word::Glob(pattern) => {
            expand_glob(pattern, vfs, cwd)
        }
    }
}

/// Expand a glob pattern against the VFS, returning space-separated matches
/// or the literal pattern if nothing matches (bash behavior).
fn expand_glob(pattern: &str, vfs: &Vfs, cwd: &str) -> String {
    // Split the pattern into a directory part and a filename pattern.
    // For now, we handle patterns that match entries in a single directory
    // (e.g. "*.txt", "src/*.rs", "/tmp/?.log").
    let (dir_path, file_pattern) = match pattern.rfind('/') {
        Some(pos) => {
            let dir = &pattern[..pos];
            let pat = &pattern[pos + 1..];
            // If dir is empty (pattern like "/foo"), use "/"
            let dir = if dir.is_empty() { "/" } else { dir };
            (dir.to_string(), pat.to_string())
        }
        None => {
            // No directory separator — match against cwd
            (cwd.to_string(), pattern.to_string())
        }
    };

    // Resolve relative directory paths against cwd
    let resolved_dir = if dir_path.starts_with('/') {
        dir_path
    } else {
        webcontainer_vfs::path::join(cwd, &dir_path)
    };

    // Read directory entries
    let entries = match vfs.readdir(&resolved_dir) {
        Ok(entries) => entries,
        Err(_) => return pattern.to_string(),
    };

    // Match entries against the filename pattern
    let mut matches: Vec<String> = entries
        .into_iter()
        .filter(|entry| glob_match(&file_pattern, entry))
        .collect();

    if matches.is_empty() {
        // Bash behavior: return the literal pattern when nothing matches
        return pattern.to_string();
    }

    // Sort matches for deterministic output
    matches.sort();

    // Reconstruct full paths if the pattern contained a directory component
    if pattern.contains('/') {
        let prefix = match pattern.rfind('/') {
            Some(pos) => &pattern[..=pos],
            None => "",
        };
        matches = matches
            .into_iter()
            .map(|m| format!("{}{}", prefix, m))
            .collect();
    }

    matches.join(" ")
}

/// Match a filename against a glob pattern supporting `*` and `?`.
/// `*` matches zero or more characters, `?` matches exactly one character.
fn glob_match(pattern: &str, name: &str) -> bool {
    glob_match_inner(pattern.as_bytes(), name.as_bytes())
}

fn glob_match_inner(pattern: &[u8], name: &[u8]) -> bool {
    let mut pi = 0;
    let mut ni = 0;
    let mut star_pi = usize::MAX;
    let mut star_ni = 0;

    while ni < name.len() {
        if pi < pattern.len() && pattern[pi] == b'?' {
            // '?' matches exactly one character
            pi += 1;
            ni += 1;
        } else if pi < pattern.len() && pattern[pi] == b'*' {
            // '*' matches zero or more characters — record position for backtracking
            star_pi = pi;
            star_ni = ni;
            pi += 1;
        } else if pi < pattern.len() && pattern[pi] == name[ni] {
            // Exact character match
            pi += 1;
            ni += 1;
        } else if star_pi != usize::MAX {
            // Backtrack: let '*' consume one more character
            pi = star_pi + 1;
            star_ni += 1;
            ni = star_ni;
        } else {
            return false;
        }
    }

    // Consume any trailing '*' in the pattern
    while pi < pattern.len() && pattern[pi] == b'*' {
        pi += 1;
    }

    pi == pattern.len()
}

/// Expand $VAR and ${VAR} references in a string.
fn expand_variables(input: &str, env: &HashMap<String, String>) -> String {
    let mut result = String::new();
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;

    while i < chars.len() {
        if chars[i] == '$' && i + 1 < chars.len() {
            i += 1;
            if chars[i] == '{' {
                // ${VAR}
                i += 1;
                let start = i;
                while i < chars.len() && chars[i] != '}' {
                    i += 1;
                }
                let name: String = chars[start..i].iter().collect();
                if let Some(val) = env.get(&name) {
                    result.push_str(val);
                }
                if i < chars.len() {
                    i += 1; // skip '}'
                }
            } else if chars[i] == '?' {
                // $? - last exit code (handled by executor)
                result.push_str("$?");
                i += 1;
            } else if chars[i].is_alphanumeric() || chars[i] == '_' {
                // $VAR
                let start = i;
                while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_') {
                    i += 1;
                }
                let name: String = chars[start..i].iter().collect();
                if let Some(val) = env.get(&name) {
                    result.push_str(val);
                }
            } else {
                result.push('$');
                result.push(chars[i]);
                i += 1;
            }
        } else {
            result.push(chars[i]);
            i += 1;
        }
    }

    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_expand_simple_var() {
        let mut env = HashMap::new();
        env.insert("HOME".to_string(), "/home/user".to_string());
        assert_eq!(expand_variables("$HOME/bin", &env), "/home/user/bin");
    }

    #[test]
    fn test_expand_braced_var() {
        let mut env = HashMap::new();
        env.insert("NAME".to_string(), "world".to_string());
        assert_eq!(expand_variables("hello ${NAME}!", &env), "hello world!");
    }

    #[test]
    fn test_expand_missing_var() {
        let env = HashMap::new();
        assert_eq!(expand_variables("$MISSING", &env), "");
    }

    #[test]
    fn test_no_expansion() {
        let env = HashMap::new();
        assert_eq!(expand_variables("hello world", &env), "hello world");
    }

    #[test]
    fn test_expand_word_literal() {
        let mut env = HashMap::new();
        env.insert("X".to_string(), "42".to_string());
        let vfs = Vfs::new();
        let word = Word::Literal("val=$X".to_string());
        assert_eq!(expand_word(&word, &env, &vfs, "/"), "val=42");
    }

    #[test]
    fn test_single_quoted_no_expansion() {
        let mut env = HashMap::new();
        env.insert("HOME".to_string(), "/home/user".to_string());
        let vfs = Vfs::new();
        let word = Word::SingleQuoted("$HOME".to_string());
        assert_eq!(expand_word(&word, &env, &vfs, "/"), "$HOME");
    }

    #[test]
    fn test_single_quoted_preserves_braced_var() {
        let mut env = HashMap::new();
        env.insert("X".to_string(), "42".to_string());
        let vfs = Vfs::new();
        let word = Word::SingleQuoted("${X}".to_string());
        assert_eq!(expand_word(&word, &env, &vfs, "/"), "${X}");
    }

    #[test]
    fn test_glob_star() {
        let mut vfs = Vfs::new();
        vfs.mkdir("/dir", false).unwrap();
        vfs.write_file("/dir/a.txt", b"a".to_vec()).unwrap();
        vfs.write_file("/dir/b.rs", b"b".to_vec()).unwrap();

        let result = expand_glob("*.txt", &vfs, "/dir");
        assert_eq!(result, "a.txt");
    }

    #[test]
    fn test_glob_question() {
        let mut vfs = Vfs::new();
        vfs.mkdir("/dir", false).unwrap();
        vfs.write_file("/dir/a.txt", b"a".to_vec()).unwrap();
        vfs.write_file("/dir/ab.txt", b"ab".to_vec()).unwrap();

        let result = expand_glob("?.txt", &vfs, "/dir");
        assert_eq!(result, "a.txt");
    }

    #[test]
    fn test_glob_no_match() {
        let mut vfs = Vfs::new();
        vfs.mkdir("/dir", false).unwrap();
        vfs.write_file("/dir/a.txt", b"a".to_vec()).unwrap();

        let result = expand_glob("*.rs", &vfs, "/dir");
        // Bash behavior: return the literal pattern when nothing matches
        assert_eq!(result, "*.rs");
    }

    #[test]
    fn test_glob_match_basic() {
        assert!(glob_match("*.txt", "hello.txt"));
        assert!(glob_match("*.txt", ".txt"));
        assert!(!glob_match("*.txt", "hello.rs"));
        assert!(glob_match("?oo", "foo"));
        assert!(!glob_match("?oo", "food"));
        assert!(glob_match("*", "anything"));
        assert!(glob_match("a*b", "ab"));
        assert!(glob_match("a*b", "acb"));
        assert!(glob_match("a*b", "aXYZb"));
        assert!(!glob_match("a*b", "aXYZc"));
    }
}
