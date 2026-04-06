use std::collections::VecDeque;

/// A simple in-memory pipe buffer for stdin/stdout/stderr.
pub struct Pipe {
    buffer: VecDeque<u8>,
    closed: bool,
}

impl Pipe {
    pub fn new() -> Self {
        Self {
            buffer: VecDeque::new(),
            closed: false,
        }
    }

    pub fn write(&mut self, data: &[u8]) -> usize {
        if self.closed {
            return 0;
        }
        self.buffer.extend(data);
        data.len()
    }

    pub fn read(&mut self, buf: &mut [u8]) -> usize {
        let mut read = 0;
        while read < buf.len() {
            if let Some(byte) = self.buffer.pop_front() {
                buf[read] = byte;
                read += 1;
            } else {
                break;
            }
        }
        read
    }

    pub fn read_all(&mut self) -> Vec<u8> {
        self.buffer.drain(..).collect()
    }

    pub fn close(&mut self) {
        self.closed = true;
    }

    pub fn is_closed(&self) -> bool {
        self.closed
    }

    pub fn available(&self) -> usize {
        self.buffer.len()
    }
}

impl Default for Pipe {
    fn default() -> Self {
        Self::new()
    }
}
