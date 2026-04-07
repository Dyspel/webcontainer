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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_write_and_read() {
        let mut pipe = Pipe::new();
        assert_eq!(pipe.write(b"hello"), 5);
        assert_eq!(pipe.available(), 5);

        let mut buf = [0u8; 10];
        let n = pipe.read(&mut buf);
        assert_eq!(n, 5);
        assert_eq!(&buf[..5], b"hello");
        assert_eq!(pipe.available(), 0);
    }

    #[test]
    fn test_read_partial() {
        let mut pipe = Pipe::new();
        pipe.write(b"hello world");

        let mut buf = [0u8; 5];
        let n = pipe.read(&mut buf);
        assert_eq!(n, 5);
        assert_eq!(&buf, b"hello");
        assert_eq!(pipe.available(), 6); // " world" remains
    }

    #[test]
    fn test_read_all() {
        let mut pipe = Pipe::new();
        pipe.write(b"abc");
        pipe.write(b"def");
        let all = pipe.read_all();
        assert_eq!(all, b"abcdef");
        assert_eq!(pipe.available(), 0);
    }

    #[test]
    fn test_close_prevents_write() {
        let mut pipe = Pipe::new();
        pipe.write(b"before");
        pipe.close();
        assert!(pipe.is_closed());
        assert_eq!(pipe.write(b"after"), 0);
        // Data written before close is still readable
        assert_eq!(pipe.available(), 6);
    }

    #[test]
    fn test_read_empty_pipe() {
        let mut pipe = Pipe::new();
        let mut buf = [0u8; 10];
        let n = pipe.read(&mut buf);
        assert_eq!(n, 0);
    }

    #[test]
    fn test_multiple_writes_then_read() {
        let mut pipe = Pipe::new();
        pipe.write(b"a");
        pipe.write(b"b");
        pipe.write(b"c");
        let all = pipe.read_all();
        assert_eq!(all, b"abc");
    }
}
