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
        let process = self
            .processes
            .get_mut(&pid)
            .ok_or(ProcessError::NotFound(pid))?;

        if process.state == ProcessState::Terminated {
            return Err(ProcessError::AlreadyTerminated(pid));
        }

        process.state = ProcessState::Terminated;
        process.exit_code = Some(-1); // killed by signal
        Ok(())
    }

    pub fn set_exit(&mut self, pid: Pid, code: i32) -> Result<(), ProcessError> {
        let process = self
            .processes
            .get_mut(&pid)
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

    /// `kill`, then drop the entry. The kernel's callers never read a
    /// process after it ends, and an entry left behind counted against the
    /// process limit for the life of the container.
    pub fn kill_and_reap(&mut self, pid: Pid) -> Result<(), ProcessError> {
        let r = self.kill(pid);
        self.processes.remove(&pid);
        r
    }

    /// `set_exit`, then drop the entry (see `kill_and_reap`).
    pub fn exit_and_reap(&mut self, pid: Pid, code: i32) -> Result<(), ProcessError> {
        let r = self.set_exit(pid, code);
        self.processes.remove(&pid);
        r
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

#[cfg(test)]
mod tests {
    use super::*;

    fn make_env() -> Environment {
        Environment::new()
    }

    #[test]
    fn test_spawn_assigns_incrementing_pids() {
        let mut table = ProcessTable::new();
        let p1 = table.spawn("echo".into(), vec![], "/".into(), make_env(), 0);
        let p2 = table.spawn("ls".into(), vec![], "/".into(), make_env(), 0);
        assert_eq!(p1, 1);
        assert_eq!(p2, 2);
        assert_eq!(table.count(), 2);
    }

    #[test]
    fn test_spawn_sets_running_state() {
        let mut table = ProcessTable::new();
        let pid = table.spawn(
            "echo".into(),
            vec!["hello".into()],
            "/tmp".into(),
            make_env(),
            0,
        );
        let entry = table.get(pid).unwrap();
        assert_eq!(entry.state, ProcessState::Running);
        assert_eq!(entry.command, "echo");
        assert_eq!(entry.args, vec!["hello"]);
        assert_eq!(entry.cwd, "/tmp");
        assert!(entry.exit_code.is_none());
    }

    #[test]
    fn test_kill_terminates_process() {
        let mut table = ProcessTable::new();
        let pid = table.spawn("sleep".into(), vec![], "/".into(), make_env(), 0);
        table.kill(pid).unwrap();
        let entry = table.get(pid).unwrap();
        assert_eq!(entry.state, ProcessState::Terminated);
        assert_eq!(entry.exit_code, Some(-1));
    }

    #[test]
    fn test_ended_processes_are_reaped() {
        let mut table = ProcessTable::new();
        for i in 0..200 {
            let pid = table.spawn("node".into(), vec![], "/".into(), make_env(), 0);
            if i % 2 == 0 {
                table.exit_and_reap(pid, 0).unwrap();
            } else {
                table.kill_and_reap(pid).unwrap();
            }
        }
        assert_eq!(table.count(), 0);
        // A second end (kill after exit) reports NotFound and changes nothing.
        let pid = table.spawn("node".into(), vec![], "/".into(), make_env(), 0);
        table.exit_and_reap(pid, 0).unwrap();
        assert!(table.kill_and_reap(pid).is_err());
        assert_eq!(table.count(), 0);
    }

    #[test]
    fn test_kill_nonexistent_returns_error() {
        let mut table = ProcessTable::new();
        assert!(table.kill(999).is_err());
    }

    #[test]
    fn test_kill_already_terminated_returns_error() {
        let mut table = ProcessTable::new();
        let pid = table.spawn("cmd".into(), vec![], "/".into(), make_env(), 0);
        table.kill(pid).unwrap();
        assert!(table.kill(pid).is_err());
    }

    #[test]
    fn test_set_exit_code() {
        let mut table = ProcessTable::new();
        let pid = table.spawn("cmd".into(), vec![], "/".into(), make_env(), 0);
        table.set_exit(pid, 42).unwrap();
        let entry = table.get(pid).unwrap();
        assert_eq!(entry.state, ProcessState::Terminated);
        assert_eq!(entry.exit_code, Some(42));
    }

    #[test]
    fn test_set_exit_nonexistent() {
        let mut table = ProcessTable::new();
        assert!(table.set_exit(999, 0).is_err());
    }

    #[test]
    fn test_remove_process() {
        let mut table = ProcessTable::new();
        let pid = table.spawn("cmd".into(), vec![], "/".into(), make_env(), 0);
        assert_eq!(table.count(), 1);
        let removed = table.remove(pid);
        assert!(removed.is_some());
        assert_eq!(table.count(), 0);
        assert!(table.get(pid).is_none());
    }

    #[test]
    fn test_list_processes() {
        let mut table = ProcessTable::new();
        table.spawn("a".into(), vec![], "/".into(), make_env(), 0);
        table.spawn("b".into(), vec![], "/".into(), make_env(), 0);
        table.spawn("c".into(), vec![], "/".into(), make_env(), 0);
        let list = table.list();
        assert_eq!(list.len(), 3);
    }

    #[test]
    fn test_ppid_tracking() {
        let mut table = ProcessTable::new();
        let parent = table.spawn("bash".into(), vec![], "/".into(), make_env(), 0);
        let child = table.spawn("ls".into(), vec![], "/".into(), make_env(), parent);
        let entry = table.get(child).unwrap();
        assert_eq!(entry.ppid, parent);
    }
}
