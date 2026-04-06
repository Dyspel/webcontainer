use std::collections::HashMap;

/// Tracks which ports are in use and which process owns them.
pub struct PortRegistry {
    ports: HashMap<u16, PortEntry>,
}

#[derive(Debug, Clone)]
pub struct PortEntry {
    pub port: u16,
    pub pid: u32,
    pub url: String,
}

impl PortRegistry {
    pub fn new() -> Self {
        Self {
            ports: HashMap::new(),
        }
    }

    pub fn register(&mut self, port: u16, pid: u32, url: String) -> bool {
        if self.ports.contains_key(&port) {
            return false;
        }
        self.ports.insert(port, PortEntry { port, pid, url });
        true
    }

    pub fn unregister(&mut self, port: u16) -> Option<PortEntry> {
        self.ports.remove(&port)
    }

    pub fn get(&self, port: u16) -> Option<&PortEntry> {
        self.ports.get(&port)
    }

    pub fn list(&self) -> Vec<&PortEntry> {
        self.ports.values().collect()
    }
}

impl Default for PortRegistry {
    fn default() -> Self {
        Self::new()
    }
}
