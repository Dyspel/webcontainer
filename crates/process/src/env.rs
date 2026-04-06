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
