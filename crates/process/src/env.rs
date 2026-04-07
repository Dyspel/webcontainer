use std::collections::HashMap;

/// Process environment variables.
#[derive(Debug, Clone)]
pub struct Environment {
    vars: HashMap<String, String>,
}

impl Environment {
    pub fn new() -> Self {
        Self {
            vars: HashMap::new(),
        }
    }

    pub fn with_defaults() -> Self {
        let mut env = Self::new();
        env.set("PATH", "/usr/local/bin:/usr/bin:/bin");
        env.set("HOME", "/home/project");
        env.set("USER", "user");
        env.set("SHELL", "/bin/jsh");
        env.set("TERM", "xterm-256color");
        env.set("NODE_ENV", "development");
        env
    }

    pub fn get(&self, key: &str) -> Option<&str> {
        self.vars.get(key).map(|s| s.as_str())
    }

    pub fn set(&mut self, key: &str, value: &str) {
        self.vars.insert(key.to_string(), value.to_string());
    }

    pub fn remove(&mut self, key: &str) {
        self.vars.remove(key);
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &str)> {
        self.vars.iter().map(|(k, v)| (k.as_str(), v.as_str()))
    }

    pub fn to_map(&self) -> &HashMap<String, String> {
        &self.vars
    }

    pub fn merge(&mut self, other: &HashMap<String, String>) {
        for (k, v) in other {
            self.vars.insert(k.clone(), v.clone());
        }
    }
}

impl Default for Environment {
    fn default() -> Self {
        Self::with_defaults()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_get_set() {
        let mut env = Environment::new();
        assert!(env.get("FOO").is_none());
        env.set("FOO", "bar");
        assert_eq!(env.get("FOO"), Some("bar"));
    }

    #[test]
    fn test_remove() {
        let mut env = Environment::new();
        env.set("KEY", "val");
        env.remove("KEY");
        assert!(env.get("KEY").is_none());
    }

    #[test]
    fn test_with_defaults() {
        let env = Environment::with_defaults();
        assert!(env.get("PATH").is_some());
        assert!(env.get("HOME").is_some());
        assert_eq!(env.get("NODE_ENV"), Some("development"));
    }

    #[test]
    fn test_merge() {
        let mut env = Environment::new();
        env.set("A", "1");
        let mut other = HashMap::new();
        other.insert("B".to_string(), "2".to_string());
        other.insert("A".to_string(), "overwritten".to_string());
        env.merge(&other);
        assert_eq!(env.get("A"), Some("overwritten"));
        assert_eq!(env.get("B"), Some("2"));
    }

    #[test]
    fn test_iter() {
        let mut env = Environment::new();
        env.set("X", "1");
        env.set("Y", "2");
        let pairs: Vec<_> = env.iter().collect();
        assert_eq!(pairs.len(), 2);
    }

    #[test]
    fn test_overwrite() {
        let mut env = Environment::new();
        env.set("KEY", "first");
        env.set("KEY", "second");
        assert_eq!(env.get("KEY"), Some("second"));
    }
}
