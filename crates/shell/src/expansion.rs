use crate::ast::{Word, WordPart};
use std::collections::HashMap;

/// Expand a Word into a concrete string, resolving variables.
pub fn expand_word(word: &Word, env: &HashMap<String, String>) -> String {
    match word {
        Word::Literal(s) => {
            // Expand $VAR and ${VAR} inline in literals
            expand_variables(s, env)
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
            // TODO: glob expansion against VFS
            pattern.clone()
        }
    }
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
        let word = Word::Literal("val=$X".to_string());
        assert_eq!(expand_word(&word, &env), "val=42");
    }
}
