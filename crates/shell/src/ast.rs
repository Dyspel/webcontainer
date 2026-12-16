/// Shell AST node types.

#[derive(Debug, Clone)]
pub enum Command {
    Simple(SimpleCommand),
    Pipeline(Vec<Command>),
    List(Vec<(Command, ListOp)>),
}

#[derive(Debug, Clone)]
pub struct SimpleCommand {
    pub program: Word,
    pub args: Vec<Word>,
    pub redirects: Vec<Redirect>,
    pub env_assignments: Vec<(String, Word)>,
    pub background: bool,
}

#[derive(Debug, Clone)]
pub enum Word {
    Literal(String),
    SingleQuoted(String), // No variable expansion
    Quoted(Vec<WordPart>),
    Variable(String),
    Glob(String),
}

impl Word {
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Word::Literal(s) | Word::SingleQuoted(s) => Some(s),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
pub enum WordPart {
    Text(String),
    Variable(String),
    /// Text whose $VAR / ${VAR} references expand (an unquoted or
    /// double-quoted segment of a word that also has literal segments).
    Expand(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListOp {
    And,
    Or,
    Semi,
    Background,
}

#[derive(Debug, Clone)]
pub struct Redirect {
    pub fd: u32,
    pub target: RedirectTarget,
    pub mode: RedirectMode,
}

#[derive(Debug, Clone)]
pub enum RedirectTarget {
    File(Word),
    Fd(u32),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RedirectMode {
    Write,
    Append,
    Read,
}
