use std::collections::HashMap;

/// An HTTP request routed through the virtual network.
#[derive(Debug, Clone)]
pub struct HttpRequest {
    pub id: u64,
    pub method: String,
    pub url: String,
    pub path: String,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
    pub port: u16,
}

/// An HTTP response from an in-container server.
#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub request_id: u64,
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn not_found(request_id: u64) -> Self {
        Self {
            request_id,
            status: 404,
            headers: [("content-type".to_string(), "text/plain".to_string())]
                .into_iter()
                .collect(),
            body: b"Not Found".to_vec(),
        }
    }

    pub fn bad_gateway(request_id: u64) -> Self {
        Self {
            request_id,
            status: 502,
            headers: [("content-type".to_string(), "text/plain".to_string())]
                .into_iter()
                .collect(),
            body: b"Bad Gateway: no server listening on this port".to_vec(),
        }
    }
}

/// Routes HTTP requests to in-container servers based on port.
pub struct HttpRouter {
    /// Pending requests waiting for a response, keyed by request ID.
    pending: HashMap<u64, HttpRequest>,
    next_request_id: u64,
}

impl HttpRouter {
    pub fn new() -> Self {
        Self {
            pending: HashMap::new(),
            next_request_id: 1,
        }
    }

    /// Register an incoming HTTP request. Returns the request ID.
    pub fn route_request(&mut self, mut request: HttpRequest) -> u64 {
        let id = self.next_request_id;
        self.next_request_id += 1;
        request.id = id;
        self.pending.insert(id, request);
        id
    }

    /// Get a pending request by ID (for the process to read).
    pub fn get_request(&self, id: u64) -> Option<&HttpRequest> {
        self.pending.get(&id)
    }

    /// Take a pending request (removes it from pending).
    pub fn take_request(&mut self, id: u64) -> Option<HttpRequest> {
        self.pending.remove(&id)
    }

    /// Get all pending requests for a specific port.
    pub fn pending_for_port(&self, port: u16) -> Vec<&HttpRequest> {
        self.pending
            .values()
            .filter(|r| r.port == port)
            .collect()
    }

    /// Count of pending requests.
    pub fn pending_count(&self) -> usize {
        self.pending.len()
    }
}

impl Default for HttpRouter {
    fn default() -> Self {
        Self::new()
    }
}

/// Parse a raw HTTP request string into an HttpRequest.
pub fn parse_request(raw: &str, port: u16) -> Result<HttpRequest, String> {
    // Split headers and body at the double-newline boundary
    let (header_section, body_section) = if let Some(pos) = raw.find("\r\n\r\n") {
        (&raw[..pos], &raw[pos + 4..])
    } else if let Some(pos) = raw.find("\n\n") {
        (&raw[..pos], &raw[pos + 2..])
    } else {
        (raw, "")
    };

    let mut lines = header_section.lines();

    let request_line = lines.next().ok_or("Empty request")?;
    let parts: Vec<&str> = request_line.splitn(3, ' ').collect();
    if parts.len() < 2 {
        return Err("Invalid request line".to_string());
    }

    let method = parts[0].to_string();
    let path = parts[1].to_string();
    let url = format!("http://localhost:{}{}", port, path);

    let mut headers = HashMap::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((key, val)) = line.split_once(':') {
            headers.insert(
                key.trim().to_lowercase(),
                val.trim().to_string(),
            );
        }
    }

    // Parse body using Content-Length if present, otherwise take all remaining data
    let body = if !body_section.is_empty() {
        if let Some(len_str) = headers.get("content-length") {
            let len: usize = len_str
                .parse()
                .map_err(|_| format!("Invalid Content-Length: {}", len_str))?;
            body_section.as_bytes()[..len.min(body_section.len())].to_vec()
        } else {
            body_section.as_bytes().to_vec()
        }
    } else {
        Vec::new()
    };

    Ok(HttpRequest {
        id: 0,
        method,
        url,
        path,
        headers,
        body,
        port,
    })
}

/// Serialize an HTTP response to a raw HTTP response string.
pub fn serialize_response(response: &HttpResponse) -> Vec<u8> {
    let status_text = match response.status {
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        301 => "Moved Permanently",
        302 => "Found",
        304 => "Not Modified",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "Unknown",
    };

    let mut result = format!("HTTP/1.1 {} {}\r\n", response.status, status_text);

    for (key, val) in &response.headers {
        result.push_str(&format!("{}: {}\r\n", key, val));
    }

    if !response.headers.contains_key("content-length") {
        result.push_str(&format!("content-length: {}\r\n", response.body.len()));
    }

    result.push_str("\r\n");

    let mut bytes = result.into_bytes();
    bytes.extend_from_slice(&response.body);
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_request() {
        let raw = "GET /api/hello HTTP/1.1\r\nHost: localhost:3000\r\nAccept: */*\r\n\r\n";
        let req = parse_request(raw, 3000).unwrap();
        assert_eq!(req.method, "GET");
        assert_eq!(req.path, "/api/hello");
        assert_eq!(req.port, 3000);
        assert_eq!(req.headers.get("host").unwrap(), "localhost:3000");
        assert!(req.body.is_empty());
    }

    #[test]
    fn test_parse_request_with_body() {
        let raw = "POST /api/data HTTP/1.1\r\nHost: localhost:3000\r\nContent-Type: application/json\r\nContent-Length: 13\r\n\r\n{\"key\":\"val\"}";
        let req = parse_request(raw, 3000).unwrap();
        assert_eq!(req.method, "POST");
        assert_eq!(req.path, "/api/data");
        assert_eq!(req.body, b"{\"key\":\"val\"}");
    }

    #[test]
    fn test_parse_request_body_without_content_length() {
        let raw = "PUT /api/update HTTP/1.1\r\nHost: localhost\r\n\r\nhello body";
        let req = parse_request(raw, 8080).unwrap();
        assert_eq!(req.method, "PUT");
        assert_eq!(req.body, b"hello body");
    }

    #[test]
    fn test_serialize_response() {
        let resp = HttpResponse {
            request_id: 1,
            status: 200,
            headers: [("content-type".to_string(), "text/html".to_string())]
                .into_iter()
                .collect(),
            body: b"<h1>Hello</h1>".to_vec(),
        };
        let raw = serialize_response(&resp);
        let text = String::from_utf8_lossy(&raw);
        assert!(text.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(text.contains("content-type: text/html"));
        assert!(text.contains("<h1>Hello</h1>"));
    }

    #[test]
    fn test_router() {
        let mut router = HttpRouter::new();
        let req = HttpRequest {
            id: 0,
            method: "GET".into(),
            url: "http://localhost:3000/".into(),
            path: "/".into(),
            headers: HashMap::new(),
            body: vec![],
            port: 3000,
        };
        let id = router.route_request(req);
        assert_eq!(id, 1);
        assert_eq!(router.pending_count(), 1);
        assert_eq!(router.pending_for_port(3000).len(), 1);

        let taken = router.take_request(id);
        assert!(taken.is_some());
        assert_eq!(router.pending_count(), 0);
    }
}
