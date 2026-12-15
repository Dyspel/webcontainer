/// Shell lexer - tokenizes input into shell tokens.

#[derive(Debug, Clone, PartialEq)]
pub enum Token {
    Word(String),
    SingleQuoted(String), // content inside single quotes (no expansion)
    Pipe,                 // |
    And,                  // &&
    Or,                   // ||
    Semi,                 // ;
    Ampersand,            // &
    RedirectOut,          // >
    RedirectAppend,       // >>
    RedirectIn,           // <
    RedirectErr,          // 2>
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
                    if self.peek() == Some('>') {
                        self.advance();
                        tokens.push(Token::RedirectAppend);
                    } else {
                        tokens.push(Token::RedirectOut);
                    }
                }
                Some('<') => {
                    self.advance();
                    tokens.push(Token::RedirectIn);
                }
                Some('2') if self.input.get(self.pos + 1) == Some(&'>') => {
                    self.advance(); // 2
                    self.advance(); // >
                    tokens.push(Token::RedirectErr);
                }
                Some('\'') => {
                    tokens.push(self.read_single_quoted());
                }
                Some('"') => {
                    tokens.push(self.read_double_quoted());
                }
                Some(_) => {
                    tokens.push(self.read_word());
                }
            }
        }

        tokens
    }

    fn read_word(&mut self) -> Token {
        let mut word = String::new();
        while let Some(ch) = self.peek() {
            match ch {
                ' ' | '\t' | '\n' | '|' | '&' | ';' | '>' | '<' | '#' => break,
                '\\' => {
                    self.advance();
                    if let Some(next) = self.advance() {
                        word.push(next);
                    }
                }
                _ => {
                    word.push(ch);
                    self.advance();
                }
            }
        }
        Token::Word(word)
    }

    fn read_single_quoted(&mut self) -> Token {
        self.advance(); // opening '
        let mut word = String::new();
        while let Some(ch) = self.advance() {
            if ch == '\'' {
                break;
            }
            word.push(ch);
        }
        Token::SingleQuoted(word)
    }

    fn read_double_quoted(&mut self) -> Token {
        self.advance(); // opening "
        let mut word = String::new();
        while let Some(ch) = self.advance() {
            match ch {
                '"' => break,
                '\\' => {
                    if let Some(next) = self.advance() {
                        match next {
                            '"' | '\\' | '$' | '`' => word.push(next),
                            _ => {
                                word.push('\\');
                                word.push(next);
                            }
                        }
                    }
                }
                _ => word.push(ch),
            }
        }
        Token::Word(word)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
