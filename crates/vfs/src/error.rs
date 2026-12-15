use thiserror::Error;

/// Node.js-compatible errno codes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Errno {
    ENOENT = -2,
    EEXIST = -17,
    EISDIR = -21,
    ENOTDIR = -20,
    ENOTEMPTY = -39,
    ELOOP = -40,
    EACCES = -13,
    EINVAL = -22,
    EBADF = -9,
    EMFILE = -24,
    ENFILE = -23,
    ENOSPC = -28,
    ENOMEM = -12,
    EPERM = -1,
    EROFS = -30,
    EXDEV = -18,
    ENAMETOOLONG = -36,
}

impl Errno {
    pub fn code(&self) -> &'static str {
        match self {
            Errno::ENOENT => "ENOENT",
            Errno::EEXIST => "EEXIST",
            Errno::EISDIR => "EISDIR",
            Errno::ENOTDIR => "ENOTDIR",
            Errno::ENOTEMPTY => "ENOTEMPTY",
            Errno::ELOOP => "ELOOP",
            Errno::EACCES => "EACCES",
            Errno::EINVAL => "EINVAL",
            Errno::EBADF => "EBADF",
            Errno::EMFILE => "EMFILE",
            Errno::ENFILE => "ENFILE",
            Errno::ENOSPC => "ENOSPC",
            Errno::ENOMEM => "ENOMEM",
            Errno::EPERM => "EPERM",
            Errno::EROFS => "EROFS",
            Errno::EXDEV => "EXDEV",
            Errno::ENAMETOOLONG => "ENAMETOOLONG",
        }
    }

    pub fn number(&self) -> i32 {
        *self as i32
    }
}

#[derive(Error, Debug)]
pub enum VfsError {
    #[error("ENOENT: no such file or directory, {op} '{path}'")]
    NotFound { op: String, path: String },

    #[error("EEXIST: file already exists, {op} '{path}'")]
    AlreadyExists { op: String, path: String },

    #[error("EISDIR: illegal operation on a directory, {op} '{path}'")]
    IsDirectory { op: String, path: String },

    #[error("ENOTDIR: not a directory, {op} '{path}'")]
    NotDirectory { op: String, path: String },

    #[error("ENOTEMPTY: directory not empty, {op} '{path}'")]
    NotEmpty { op: String, path: String },

    #[error("ELOOP: too many levels of symbolic links, {op} '{path}'")]
    SymlinkLoop { op: String, path: String },

    #[error("EACCES: permission denied, {op} '{path}'")]
    PermissionDenied { op: String, path: String },

    #[error("EINVAL: invalid argument, {op} '{path}'")]
    InvalidArgument { op: String, path: String },

    #[error("EBADF: bad file descriptor")]
    BadFileDescriptor,

    #[error("EMFILE: too many open files")]
    TooManyOpenFiles,

    #[error("ENOSPC: no space left on device")]
    NoSpace,

    #[error("ENAMETOOLONG: name too long, {op} '{path}'")]
    NameTooLong { op: String, path: String },

    #[error("{0}")]
    Other(String),
}

impl VfsError {
    pub fn not_found(op: impl Into<String>, path: impl Into<String>) -> Self {
        Self::NotFound {
            op: op.into(),
            path: path.into(),
        }
    }

    pub fn already_exists(op: impl Into<String>, path: impl Into<String>) -> Self {
        Self::AlreadyExists {
            op: op.into(),
            path: path.into(),
        }
    }

    pub fn is_directory(op: impl Into<String>, path: impl Into<String>) -> Self {
        Self::IsDirectory {
            op: op.into(),
            path: path.into(),
        }
    }

    pub fn not_directory(op: impl Into<String>, path: impl Into<String>) -> Self {
        Self::NotDirectory {
            op: op.into(),
            path: path.into(),
        }
    }

    pub fn not_empty(op: impl Into<String>, path: impl Into<String>) -> Self {
        Self::NotEmpty {
            op: op.into(),
            path: path.into(),
        }
    }

    pub fn symlink_loop(op: impl Into<String>, path: impl Into<String>) -> Self {
        Self::SymlinkLoop {
            op: op.into(),
            path: path.into(),
        }
    }

    pub fn name_too_long(op: impl Into<String>, path: impl Into<String>) -> Self {
        Self::NameTooLong {
            op: op.into(),
            path: path.into(),
        }
    }

    pub fn invalid_argument(op: impl Into<String>, path: impl Into<String>) -> Self {
        Self::InvalidArgument {
            op: op.into(),
            path: path.into(),
        }
    }

    /// Get the Node.js errno code for this error.
    pub fn errno(&self) -> Errno {
        match self {
            Self::NotFound { .. } => Errno::ENOENT,
            Self::AlreadyExists { .. } => Errno::EEXIST,
            Self::IsDirectory { .. } => Errno::EISDIR,
            Self::NotDirectory { .. } => Errno::ENOTDIR,
            Self::NotEmpty { .. } => Errno::ENOTEMPTY,
            Self::SymlinkLoop { .. } => Errno::ELOOP,
            Self::PermissionDenied { .. } => Errno::EACCES,
            Self::InvalidArgument { .. } => Errno::EINVAL,
            Self::BadFileDescriptor => Errno::EBADF,
            Self::TooManyOpenFiles => Errno::EMFILE,
            Self::NoSpace => Errno::ENOSPC,
            Self::NameTooLong { .. } => Errno::ENAMETOOLONG,
            Self::Other(_) => Errno::EINVAL,
        }
    }

    /// Get the errno code string (e.g., "ENOENT").
    pub fn code(&self) -> &'static str {
        self.errno().code()
    }

    /// Get the numeric errno value.
    pub fn errno_number(&self) -> i32 {
        self.errno().number()
    }
}
