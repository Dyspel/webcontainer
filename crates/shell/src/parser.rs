use crate::ast::*;
use crate::lexer::Token;

/// Parse a list of tokens into a shell AST Command.
pub fn parse(tokens: &[Token]) -> Result<Command, String> {
    let mut parser = Parser::new(tokens);
    parser.parse_list()
}

struct Parser<'a> {
    tokens: &'a [Token],
    pos: usize,
}

impl<'a> Parser<'a> {
    fn new(tokens: &'a [Token]) -> Self {
        Self { tokens, pos: 0 }
    }

    fn peek(&self) -> &Token {
        self.tokens.get(self.pos).unwrap_or(&Token::Eof)
    }

    fn advance(&mut self) -> &Token {
        let tok = self.tokens.get(self.pos).unwrap_or(&Token::Eof);
        self.pos += 1;
        tok
    }

    fn parse_list(&mut self) -> Result<Command, String> {
        let first = self.parse_pipeline()?;
        let mut items: Vec<(Command, ListOp)> = Vec::new();

        loop {
            let op = match self.peek() {
                Token::And => ListOp::And,
                Token::Or => ListOp::Or,
                Token::Semi => ListOp::Semi,
                Token::Ampersand => ListOp::Background,
                _ => break,
            };
            self.advance();

            if matches!(self.peek(), Token::Eof | Token::Newline) {
                if items.is_empty() {
                    items.push((first.clone(), op));
                } else {
                    // Update the last item's trailing operator
                    items.last_mut().unwrap().1 = op;
                }
                return Ok(Command::List(items));
            }

            let next = self.parse_pipeline()?;
            if items.is_empty() {
                items.push((first.clone(), op));
            } else {
                // Update the previous item's trailing operator
                items.last_mut().unwrap().1 = op;
            }
            items.push((next, ListOp::Semi)); // placeholder for next operator
        }

        if items.is_empty() {
            Ok(first)
        } else {
            // Fix: properly chain the items
            Ok(Command::List(items))
        }
    }

    fn parse_pipeline(&mut self) -> Result<Command, String> {
        let first = self.parse_simple()?;
        let mut commands = vec![first];

        while matches!(self.peek(), Token::Pipe) {
            self.advance();
            let next = self.parse_simple()?;
            commands.push(next);
        }

        if commands.len() == 1 {
            Ok(commands.remove(0))
        } else {
            Ok(Command::Pipeline(commands))
        }
    }

    fn parse_simple(&mut self) -> Result<Command, String> {
        let mut program: Option<Word> = None;
        let mut args = Vec::new();
        let mut redirects = Vec::new();
        let mut env_assignments = Vec::new();

        loop {
            match self.peek() {
                Token::Word(w) => {
                    let w = w.clone();

                    // Check for environment assignment (before program name)
                    if program.is_none() && w.contains('=') && !w.starts_with('=') {
                        let (key, val) = w.split_once('=').expect("contains('=') was true");
                        env_assignments.push((key.to_string(), Word::Literal(val.to_string())));
                        self.advance();
                        continue;
                    }

                    self.advance();
                    if program.is_none() {
                        program = Some(Word::Literal(w));
                    } else {
                        args.push(Word::Literal(w));
                    }
                }
                Token::SingleQuoted(w) => {
                    let w = w.clone();
                    self.advance();
                    if program.is_none() {
                        program = Some(Word::SingleQuoted(w));
                    } else {
                        args.push(Word::SingleQuoted(w));
                    }
                }
                Token::RedirectOut => {
                    self.advance();
                    if let Token::Word(target) = self.peek() {
                        let target = target.clone();
                        self.advance();
                        redirects.push(Redirect {
                            fd: 1,
                            target: RedirectTarget::File(Word::Literal(target)),
                            mode: RedirectMode::Write,
                        });
                    } else {
                        return Err("Expected filename after '>'".to_string());
                    }
                }
                Token::RedirectAppend => {
                    self.advance();
                    if let Token::Word(target) = self.peek() {
                        let target = target.clone();
                        self.advance();
                        redirects.push(Redirect {
                            fd: 1,
                            target: RedirectTarget::File(Word::Literal(target)),
                            mode: RedirectMode::Append,
                        });
                    } else {
                        return Err("Expected filename after '>>'".to_string());
                    }
                }
                Token::RedirectIn => {
                    self.advance();
                    if let Token::Word(target) = self.peek() {
                        let target = target.clone();
                        self.advance();
                        redirects.push(Redirect {
                            fd: 0,
                            target: RedirectTarget::File(Word::Literal(target)),
                            mode: RedirectMode::Read,
                        });
                    } else {
                        return Err("Expected filename after '<'".to_string());
                    }
                }
                Token::RedirectErr => {
                    self.advance();
                    if let Token::Word(target) = self.peek() {
                        let target = target.clone();
                        self.advance();
                        redirects.push(Redirect {
                            fd: 2,
                            target: RedirectTarget::File(Word::Literal(target)),
                            mode: RedirectMode::Write,
                        });
                    } else {
                        return Err("Expected filename after '2>'".to_string());
                    }
                }
                _ => break,
            }
        }

        let program = program.unwrap_or(Word::Literal(String::new()));

        Ok(Command::Simple(SimpleCommand {
            program,
            args,
            redirects,
            env_assignments,
            background: false,
        }))
    }
}
