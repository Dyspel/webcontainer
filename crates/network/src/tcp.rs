use std::collections::{HashMap, VecDeque};

/// Maximum buffer size per connection (16 MB).
const MAX_RECV_BUFFER: usize = 16 * 1024 * 1024;
const MAX_SEND_BUFFER: usize = 16 * 1024 * 1024;

/// A virtual TCP listener bound to a port.
#[derive(Debug)]
pub struct TcpListener {
    pub port: u16,
    pub pid: u32,
    pending_connections: VecDeque<ConnectionId>,
}

impl TcpListener {
    pub fn new(port: u16, pid: u32) -> Self {
        Self {
            port,
            pid,
            pending_connections: VecDeque::new(),
        }
    }

    pub fn push_connection(&mut self, conn_id: ConnectionId) {
        self.pending_connections.push_back(conn_id);
    }

    pub fn accept(&mut self) -> Option<ConnectionId> {
        self.pending_connections.pop_front()
    }

    pub fn pending_count(&self) -> usize {
        self.pending_connections.len()
    }
}

/// Unique identifier for a TCP connection.
pub type ConnectionId = u64;

/// A virtual TCP connection between two endpoints.
#[derive(Debug)]
pub struct TcpConnection {
    pub id: ConnectionId,
    pub local_port: u16,
    pub remote_port: u16,
    pub state: TcpState,
    /// Data buffered for reading by the local side.
    pub recv_buffer: VecDeque<u8>,
    /// Data buffered for reading by the remote side.
    pub send_buffer: VecDeque<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum TcpState {
    Connecting,
    Established,
    Closed,
}

impl TcpConnection {
    pub fn new(id: ConnectionId, local_port: u16, remote_port: u16) -> Self {
        Self {
            id,
            local_port,
            remote_port,
            state: TcpState::Connecting,
            recv_buffer: VecDeque::new(),
            send_buffer: VecDeque::new(),
        }
    }

    pub fn write(&mut self, data: &[u8]) -> Result<usize, String> {
        if self.send_buffer.len() + data.len() > MAX_SEND_BUFFER {
            return Err(format!(
                "ENOBUFS: send buffer would exceed {} bytes",
                MAX_SEND_BUFFER
            ));
        }
        self.send_buffer.extend(data);
        Ok(data.len())
    }

    pub fn read(&mut self, buf: &mut [u8]) -> usize {
        let n = buf.len().min(self.recv_buffer.len());
        for byte in buf.iter_mut().take(n) {
            *byte = self
                .recv_buffer
                .pop_front()
                .expect("recv_buffer length checked by min()");
        }
        n
    }

    pub fn read_all(&mut self) -> Vec<u8> {
        self.recv_buffer.drain(..).collect()
    }

    pub fn close(&mut self) {
        self.state = TcpState::Closed;
    }
}

/// Manages all virtual TCP listeners and connections.
pub struct TcpStack {
    listeners: HashMap<u16, TcpListener>,
    connections: HashMap<ConnectionId, TcpConnection>,
    next_conn_id: ConnectionId,
}

impl TcpStack {
    pub fn new() -> Self {
        Self {
            listeners: HashMap::new(),
            connections: HashMap::new(),
            next_conn_id: 1,
        }
    }

    /// Bind a listener to a port.
    pub fn listen(&mut self, port: u16, pid: u32) -> Result<(), String> {
        if self.listeners.contains_key(&port) {
            return Err(format!("EADDRINUSE: port {} already in use", port));
        }
        self.listeners.insert(port, TcpListener::new(port, pid));
        Ok(())
    }

    /// Stop listening on a port.
    pub fn unlisten(&mut self, port: u16) -> bool {
        self.listeners.remove(&port).is_some()
    }

    /// Check if a port has a listener.
    pub fn has_listener(&self, port: u16) -> bool {
        self.listeners.contains_key(&port)
    }

    /// Create a connection to a listening port.
    pub fn connect(&mut self, remote_port: u16) -> Result<ConnectionId, String> {
        if !self.listeners.contains_key(&remote_port) {
            return Err(format!("ECONNREFUSED: port {} not listening", remote_port));
        }

        let conn_id = self.next_conn_id;
        self.next_conn_id += 1;

        let conn = TcpConnection::new(conn_id, 0, remote_port);
        self.connections.insert(conn_id, conn);

        // Notify the listener
        if let Some(listener) = self.listeners.get_mut(&remote_port) {
            listener.push_connection(conn_id);
        }

        Ok(conn_id)
    }

    /// Accept a pending connection on a listening port.
    pub fn accept(&mut self, port: u16) -> Option<ConnectionId> {
        let listener = self.listeners.get_mut(&port)?;
        let conn_id = listener.accept()?;
        if let Some(conn) = self.connections.get_mut(&conn_id) {
            conn.state = TcpState::Established;
        }
        Some(conn_id)
    }

    /// Write data to a connection.
    pub fn write(&mut self, conn_id: ConnectionId, data: &[u8]) -> Result<usize, String> {
        let conn = self
            .connections
            .get_mut(&conn_id)
            .ok_or_else(|| "Connection not found".to_string())?;
        if conn.state == TcpState::Closed {
            return Err("Connection closed".to_string());
        }
        conn.write(data)
    }

    /// Read data from a connection's receive buffer.
    pub fn read(&mut self, conn_id: ConnectionId) -> Result<Vec<u8>, String> {
        let conn = self
            .connections
            .get_mut(&conn_id)
            .ok_or_else(|| "Connection not found".to_string())?;
        Ok(conn.read_all())
    }

    /// Push data into a connection's receive buffer (from the remote side).
    pub fn push_data(&mut self, conn_id: ConnectionId, data: &[u8]) -> Result<(), String> {
        let conn = self
            .connections
            .get_mut(&conn_id)
            .ok_or_else(|| "Connection not found".to_string())?;
        if conn.recv_buffer.len() + data.len() > MAX_RECV_BUFFER {
            return Err(format!(
                "ENOBUFS: receive buffer would exceed {} bytes",
                MAX_RECV_BUFFER
            ));
        }
        conn.recv_buffer.extend(data);
        Ok(())
    }

    /// Close a connection.
    pub fn close(&mut self, conn_id: ConnectionId) {
        if let Some(conn) = self.connections.get_mut(&conn_id) {
            conn.close();
        }
    }

    /// Remove a closed connection.
    pub fn remove(&mut self, conn_id: ConnectionId) {
        self.connections.remove(&conn_id);
    }

    /// Get connection info.
    pub fn get_connection(&self, conn_id: ConnectionId) -> Option<&TcpConnection> {
        self.connections.get(&conn_id)
    }

    /// List all active listeners.
    pub fn list_listeners(&self) -> Vec<(u16, u32)> {
        self.listeners.values().map(|l| (l.port, l.pid)).collect()
    }
}

impl Default for TcpStack {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_listen_and_connect() {
        let mut stack = TcpStack::new();
        stack.listen(3000, 1).unwrap();
        assert!(stack.has_listener(3000));

        let conn_id = stack.connect(3000).unwrap();
        assert_eq!(conn_id, 1);

        let accepted = stack.accept(3000).unwrap();
        assert_eq!(accepted, conn_id);

        let conn = stack.get_connection(conn_id).unwrap();
        assert_eq!(conn.state, TcpState::Established);
    }

    #[test]
    fn test_read_write() {
        let mut stack = TcpStack::new();
        stack.listen(8080, 1).unwrap();
        let conn_id = stack.connect(8080).unwrap();
        stack.accept(8080).unwrap();

        stack.write(conn_id, b"hello").unwrap();
        stack.push_data(conn_id, b"world").unwrap();

        let data = stack.read(conn_id).unwrap();
        assert_eq!(data, b"world");
    }

    #[test]
    fn test_connect_refused() {
        let mut stack = TcpStack::new();
        let result = stack.connect(9999);
        assert!(result.is_err());
    }

    #[test]
    fn test_port_already_in_use() {
        let mut stack = TcpStack::new();
        stack.listen(3000, 1).unwrap();
        let result = stack.listen(3000, 2);
        assert!(result.is_err());
    }

    #[test]
    fn test_buffer_overflow_rejected() {
        let mut stack = TcpStack::new();
        stack.listen(3000, 1).unwrap();
        let conn_id = stack.connect(3000).unwrap();
        stack.accept(3000).unwrap();

        // Push data up to almost the limit
        let chunk = vec![0u8; 1024 * 1024]; // 1MB
        for _ in 0..16 {
            stack.push_data(conn_id, &chunk).unwrap();
        }
        // Now the buffer is at 16MB (the limit), next push should fail
        let result = stack.push_data(conn_id, &[1]);
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("ENOBUFS"));
    }

    #[test]
    fn test_send_buffer_overflow_rejected() {
        let mut stack = TcpStack::new();
        stack.listen(3000, 1).unwrap();
        let conn_id = stack.connect(3000).unwrap();
        stack.accept(3000).unwrap();

        let chunk = vec![0u8; 1024 * 1024]; // 1MB
        for _ in 0..16 {
            stack.write(conn_id, &chunk).unwrap();
        }
        // Buffer is at 16MB limit, next write should fail
        let result = stack.write(conn_id, &[1]);
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("ENOBUFS"));
    }

    #[test]
    fn test_close_connection() {
        let mut stack = TcpStack::new();
        stack.listen(3000, 1).unwrap();
        let conn_id = stack.connect(3000).unwrap();
        stack.accept(3000).unwrap();

        stack.close(conn_id);
        let conn = stack.get_connection(conn_id).unwrap();
        assert_eq!(conn.state, TcpState::Closed);
    }
}
