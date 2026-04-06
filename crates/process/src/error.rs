use thiserror::Error;

#[derive(Error, Debug)]
pub enum ProcessError {
    #[error("Process not found: pid {0}")]
    NotFound(u32),

    #[error("Process already terminated: pid {0}")]
    AlreadyTerminated(u32),

    #[error("Invalid signal: {0}")]
    InvalidSignal(i32),

    #[error("{0}")]
    Other(String),
}
