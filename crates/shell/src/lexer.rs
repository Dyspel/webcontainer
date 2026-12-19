/// Shell lexer - tokenizes input into shell tokens.

#[derive(Debug, Clone, PartialEq)]
pub enum Token {
    Word(String),
    SingleQuoted(String), // content inside single quotes (no expansion)
    /// One word built from adjacent segments that differ in quoting, e.g.
    /// `pre$X'$lit'"q"`: each part is (expand variables?, text).
    Mixed(Vec<(bool, String)>),
    Pipe,           // |
    And,            // &&
    Or,             // ||
    Semi,           // ;
    Ampersand,      // &
    RedirectOut,    // >
    RedirectAppend, // >>
    RedirectIn,     // <
    RedirectErr,    // 2>
    /// `N>file` or `N>>file` for a descriptor other than plain `>` / `2>`.
    RedirectFd(u32, bool),
    /// `N>&M` (`>&M` is `1>&M`): N goes where M goes.
    DupFd(u32, u32),
    /// `&>file` / `&>>file`: stdout and stderr both.
    RedirectBoth(bool),
    Newline,
    Eof,
}

pub struct Lexer {
    input: Vec<char>,
    pos: usize,
}

impl Lexer {
    pub fn new(input: &str) -> Self {
        Self {
            input: input.chars().collect(),
            pos: 0,
        }
    }

    fn peek(&self) -> Option<char> {
        self.input.get(self.pos).copied()
    }

    fn advance(&mut self) -> Option<char> {
        let ch = self.input.get(self.pos).copied();
        if ch.is_some() {
            self.pos += 1;
        }
        ch
    }

    /// The rest of an output redirect for descriptor `fd`, its `>` consumed:
    /// `>` (append), `&M` (duplicate), or nothing.
    fn read_redirect(&mut self, fd: u32) -> Token {
        let append = self.peek() == Some('>');
        if append {
            self.advance();
        }
        if !append && self.peek() == Some('&') {
            if let Some(m) = self.input.get(self.pos + 1).and_then(|c| c.to_digit(10)) {
                self.advance(); // &
                self.advance(); // M
                return Token::DupFd(fd, m);
            }
        }
        match (fd, append) {
            (1, false) => Token::RedirectOut,
            (1, true) => Token::RedirectAppend,
            (2, false) => Token::RedirectErr,
            _ => Token::RedirectFd(fd, append),
        }
    }

    fn skip_whitespace(&mut self) {
        while let Some(ch) = self.peek() {
            if ch == ' ' || ch == '\t' {
                self.advance();
            } else {
                break;
            }
        }
    }

    pub fn tokenize(&mut self) -> Vec<Token> {
        let mut tokens = Vec::new();

        loop {
            self.skip_whitespace();

            match self.peek() {
                None => {
                    tokens.push(Token::Eof);
                    break;
                }
                Some('\n') => {
                    self.advance();
                    tokens.push(Token::Newline);
                }
                Some('#') => {
                    // Skip comment to end of line
                    while let Some(ch) = self.advance() {
                        if ch == '\n' {
                            break;
                        }
                    }
                }
                Some('|') => {
                    self.advance();
                    if self.peek() == Some('|') {
                        self.advance();
                        tokens.push(Token::Or);
                    } else {
                        tokens.push(Token::Pipe);
                    }
                }
                Some('&') if self.input.get(self.pos + 1) == Some(&'>') => {
                    self.advance(); // &
                    self.advance(); // >
                    let append = self.peek() == Some('>');
                    if append {
                        self.advance();
                    }
                    tokens.push(Token::RedirectBoth(append));
                }
                Some('&') => {
                    self.advance();
                    if self.peek() == Some('&') {
                        self.advance();
                        tokens.push(Token::And);
                    } else {
                        tokens.push(Token::Ampersand);
                    }
                }
                Some(';') => {
                    self.advance();
                    tokens.push(Token::Semi);
                }
                Some('>') => {
                    self.advance();
                    tokens.push(self.read_redirect(1));
                }
                Some('<') => {
                    self.advance();
                    tokens.push(Token::RedirectIn);
                }
                Some(d) if d.is_ascii_digit() && self.input.get(self.pos + 1) == Some(&'>') => {
                    self.advance(); // N
                    self.advance(); // >
                    tokens.push(self.read_redirect(d.to_digit(10).unwrap_or(1)));
                }
                Some(_) => {
                    tokens.push(self.read_word());
                }
            }
        }

        tokens
    }

    /// One shell word: a run of unquoted text, '...', "..." and \x
    /// segments with no delimiter between them, joined as POSIX does
    /// (`--name="a b"`, `foo"bar"`, `'it'\''s'`). Single-quoted text and
    /// escaped characters are literal; the rest expands variables.
    fn read_word(&mut self) -> Token {
        let mut parts: Vec<(bool, String)> = Vec::new();
        fn push(parts: &mut Vec<(bool, String)>, expand: bool, text: &str) {
            if text.is_empty() {
                return;
            }
            if let Some(last) = parts.last_mut() {
                if last.0 == expand {
                    last.1.push_str(text);
                    return;
                }
            }
            parts.push((expand, text.to_string()));
        }
        while let Some(ch) = self.peek() {
            match ch {
                ' ' | '\t' | '\n' | '|' | '&' | ';' | '>' | '<' | '#' => break,
                '\'' => {
                    self.advance();
                    let mut text = String::new();
                    while let Some(c) = self.advance() {
                        if c == '\'' {
                            break;
                        }
                        text.push(c);
                    }
                    // An empty '' still makes the word exist.
                    if text.is_empty() && parts.is_empty() {
                        parts.push((false, String::new()));
                    } else {
                        push(&mut parts, false, &text);
                    }
                }
                '"' => {
                    self.advance();
                    let mut text = String::new();
                    let mut closed = false;
                    while let Some(c) = self.advance() {
                        match c {
                            '"' => {
                                closed = true;
                                break;
                            }
                            '\\' => match self.advance() {
                                // \$ and \` are literal; \" and \\ are the character.
                                Some(n @ ('$' | '`')) => {
                                    push(&mut parts, true, &text);
                                    text.clear();
                                    push(&mut parts, false, &n.to_string());
                                }
                                Some(n @ ('"' | '\\')) => text.push(n),
                                Some(n) => {
                                    text.push('\\');
                                    text.push(n);
                                }
                                None => text.push('\\'),
                            },
                            _ => text.push(c),
                        }
                    }
                    let _ = closed;
                    if text.is_empty() && parts.is_empty() {
                        parts.push((true, String::new()));
                    } else {
                        push(&mut parts, true, &text);
                    }
                }
                '\\' => {
                    self.advance();
                    if let Some(next) = self.advance() {
                        push(&mut parts, false, &next.to_string());
                    }
                }
                _ => {
                    self.advance();
                    push(&mut parts, true, &ch.to_string());
                }
            }
        }
        match parts.len() {
            0 => Token::Word(String::new()),
            1 => {
                let (expand, text) = parts.pop().expect("one part");
                if expand {
                    Token::Word(text)
                } else {
                    Token::SingleQuoted(text)
                }
            }
            _ => Token::Mixed(parts),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_adjacent_segments_make_one_word() {
        assert_eq!(
            Lexer::new("echo foo\"bar baz\"").tokenize()[1],
            Token::Word("foobar baz".into())
        );
        assert_eq!(
            Lexer::new("echo 'it'\\''s'").tokenize()[1],
            Token::SingleQuoted("it's".into())
        );
        assert_eq!(
            Lexer::new("X=\"a b\" cmd").tokenize()[0],
            Token::Word("X=a b".into())
        );
        assert_eq!(
            Lexer::new("echo a'$X'\"$Y\"").tokenize()[1],
            Token::Mixed(vec![
                (true, "a".into()),
                (false, "$X".into()),
                (true, "$Y".into())
            ])
        );
        assert_eq!(
            Lexer::new("echo \"\\$X\" ''").tokenize()[1..3],
            [
                Token::Mixed(vec![(false, "$".into()), (true, "X".into())]),
                Token::SingleQuoted(String::new())
            ]
        );
    }

    #[test]
    fn test_simple_command() {
        let tokens = Lexer::new("echo hello world").tokenize();
        assert_eq!(
            tokens,
            vec![
                Token::Word("echo".into()),
                Token::Word("hello".into()),
                Token::Word("world".into()),
                Token::Eof,
            ]
        );
    }

    #[test]
    fn test_pipeline() {
        let tokens = Lexer::new("ls | grep foo").tokenize();
        assert_eq!(
            tokens,
            vec![
                Token::Word("ls".into()),
                Token::Pipe,
                Token::Word("grep".into()),
                Token::Word("foo".into()),
                Token::Eof,
            ]
        );
    }

    #[test]
    fn test_and_or() {
        let tokens = Lexer::new("cmd1 && cmd2 || cmd3").tokenize();
        assert_eq!(
            tokens,
            vec![
                Token::Word("cmd1".into()),
                Token::And,
                Token::Word("cmd2".into()),
                Token::Or,
                Token::Word("cmd3".into()),
                Token::Eof,
            ]
        );
    }

    #[test]
    fn test_redirects() {
        let tokens = Lexer::new("echo hello > out.txt 2> err.txt").tokenize();
        assert_eq!(
            tokens,
            vec![
                Token::Word("echo".into()),
                Token::Word("hello".into()),
                Token::RedirectOut,
                Token::Word("out.txt".into()),
                Token::RedirectErr,
                Token::Word("err.txt".into()),
                Token::Eof,
            ]
        );
    }

    #[test]
    fn test_fd_redirects() {
        let tokens = Lexer::new("a >&2 2>&1 1>>x 2>>y &>z &>>w 3>v").tokenize();
        assert_eq!(
            tokens,
            vec![
                Token::Word("a".into()),
                Token::DupFd(1, 2),
                Token::DupFd(2, 1),
                Token::RedirectAppend,
                Token::Word("x".into()),
                Token::RedirectFd(2, true),
                Token::Word("y".into()),
                Token::RedirectBoth(false),
                Token::Word("z".into()),
                Token::RedirectBoth(true),
                Token::Word("w".into()),
                Token::RedirectFd(3, false),
                Token::Word("v".into()),
                Token::Eof,
            ]
        );
    }

    #[test]
    fn test_quoted_strings() {
        let tokens = Lexer::new("echo 'hello world' \"foo bar\"").tokenize();
        assert_eq!(
            tokens,
            vec![
                Token::Word("echo".into()),
                Token::SingleQuoted("hello world".into()),
                Token::Word("foo bar".into()),
                Token::Eof,
            ]
        );
    }

    #[test]
    fn test_single_quoted_preserves_dollar() {
        let tokens = Lexer::new("echo '$HOME'").tokenize();
        assert_eq!(
            tokens,
            vec![
                Token::Word("echo".into()),
                Token::SingleQuoted("$HOME".into()),
                Token::Eof,
            ]
        );
    }
}
