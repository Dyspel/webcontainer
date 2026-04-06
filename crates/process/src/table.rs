use crate::env::Environment;
use crate::error::ProcessError;
use std::collections::HashMap;

pub type Pid = u32;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProcessState {
    Running,
    Stopped,
    Zombie,
    Terminated,
}

#[derive(Debug, Clone)]
pub struct ProcessEntry {
    pub pid: Pid,
    pub ppid: Pid,
    pub command: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub env: Environment,
    pub state: ProcessState,
    pub exit_code: Option<i32>,
}

pub struct ProcessTable {
    processes: HashMap<Pid, ProcessEntry>,
    next_pid: Pid,
}

impl ProcessTable {
    pub fn new() -> Self {
        Self {
            processes: HashMap::new(),
            next_pid: 1,
        }
    }

    pub fn spawn(
        &mut self,
        command: String,
        args: Vec<String>,
        cwd: String,
        env: Environment,
        ppid: Pid,
    ) -> Pid {
        let pid = self.next_pid;
        self.next_pid += 1;

        let entry = ProcessEntry {
            pid,
            ppid,
            command,
            args,
            cwd,
            env,
            state: ProcessState::Running,
            exit_code: None,
        };

        self.processes.insert(pid, entry);
        pid
    }

    pub fn kill(&mut self, pid: Pid) -> Result<(), ProcessError> {
        let process = self.processes.get_mut(&pid)
            .ok_or(ProcessError::NotFound(pid))?;

        if process.state == ProcessState::Terminated {
            return Err(ProcessError::AlreadyTerminated(pid));
        }

        process.state = ProcessState::Terminated;
        process.exit_code = Some(-1); // killed by signal
        Ok(())
    }

    pub fn set_exit(&mut self, pid: Pid, code: i32) -> Result<(), ProcessError> {
        let process = self.processes.get_mut(&pid)
            .ok_or(ProcessError::NotFound(pid))?;

        process.state = ProcessState::Terminated;
        process.exit_code = Some(code);
        Ok(())
    }

    pub fn get(&self, pid: Pid) -> Option<&ProcessEntry> {
        self.processes.get(&pid)
    }

    pub fn get_mut(&mut self, pid: Pid) -> Option<&mut ProcessEntry> {
        self.processes.get_mut(&pid)
    }

    pub fn list(&self) -> Vec<&ProcessEntry> {
        self.processes.values().collect()
    }

    pub fn remove(&mut self, pid: Pid) -> Option<ProcessEntry> {
        self.processes.remove(&pid)
    }

    pub fn count(&self) -> usize {
        self.processes.len()
    }
}

impl Default for ProcessTable {
    fn default() -> Self {
        Self::new()
    }
}
