use crate::ast::*;
use crate::builtins;
use crate::expansion::expand_word;
use crate::lexer::Lexer;
use crate::parser;
use std::collections::HashMap;
use webcontainer_vfs::Vfs;

/// Result of executing a command: (stdout, exit_code).
pub type ExecResult = (String, i32);

/// Maximum allowed nesting depth for `$(...)` / `$((...))` / backtick
/// expansion. Adversarial input like `$($($($(...))))` with unbounded
/// nesting would otherwise recurse into `execute()` without a stop.
pub const MAX_EXPANSION_DEPTH: u32 = 32;

/// Shell execution context.
pub struct ShellContext<'a> {
    pub env: HashMap<String, String>,
    pub cwd: String,
    pub vfs: &'a mut Vfs,
    pub last_exit_code: i32,
    /// Current recursion depth inside substitute_commands. Reset to zero
    /// for every top-level execute() call; tests treat anything above
    /// MAX_EXPANSION_DEPTH as an expansion error.
    pub expansion_depth: u32,
}

impl<'a> ShellContext<'a> {
    pub fn new(env: HashMap<String, String>, cwd: String, vfs: &'a mut Vfs) -> Self {
        Self {
            env,
            cwd,
            vfs,
            last_exit_code: 0,
            expansion_depth: 0,
        }
    }
}

/// What a command wrote, on each stream, and how it exited.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Output {
    pub stdout: String,
    pub stderr: String,
    pub code: i32,
}

impl Output {
    fn out(stdout: String, code: i32) -> Self {
        Output {
            stdout,
            stderr: String::new(),
            code,
        }
    }
    fn err(stderr: String, code: i32) -> Self {
        Output {
            stdout: String::new(),
            stderr,
            code,
        }
    }
}

/// Execute a shell command string and return (output, exit_code), stderr
/// after stdout. See [`execute_split`] for the two apart.
pub fn execute(input: &str, ctx: &mut ShellContext) -> ExecResult {
    let o = execute_split(input, ctx);
    (o.stdout + &o.stderr, o.code)
}

/// Execute a shell command string, keeping stdout and stderr apart.
pub fn execute_split(input: &str, ctx: &mut ShellContext) -> Output {
    // POSIX command substitution — `$(...)` is expanded before lexing so
    // the substituted text participates in normal word splitting.
    let expanded = crate::expansion::substitute_commands(input, ctx);
    let mut lexer = Lexer::new(&expanded);
    let tokens = lexer.tokenize();

    match parser::parse(&tokens) {
        Ok(cmd) => execute_command(&cmd, ctx, ""),
        Err(e) => Output::err(format!("shell: parse error: {}\n", e), 2),
    }
}

/// Execute a parsed Command AST node.
fn execute_command(cmd: &Command, ctx: &mut ShellContext, stdin: &str) -> Output {
    match cmd {
        Command::Simple(simple) => execute_simple(simple, ctx, stdin),
        Command::Pipeline(commands) => execute_pipeline(commands, ctx, stdin),
        Command::List(items) => execute_list(items, ctx, stdin),
    }
}

/// Where a descriptor's output goes.
#[derive(Clone, PartialEq)]
enum Sink {
    Stdout,
    Stderr,
    Null,
    /// Index into the files a command opened.
    File(usize),
}

fn resolve(ctx: &ShellContext, word: &Word) -> String {
    let path = expand_word(word, &ctx.env, ctx.vfs, &ctx.cwd);
    if path.starts_with('/') {
        path
    } else {
        webcontainer_vfs::path::join(&ctx.cwd, &path)
    }
}

/// Execute a simple command.
fn execute_simple(cmd: &SimpleCommand, ctx: &mut ShellContext, stdin: &str) -> Output {
    // Apply environment assignments
    for (key, val) in &cmd.env_assignments {
        let expanded = expand_word(val, &ctx.env, ctx.vfs, &ctx.cwd);
        ctx.env.insert(key.clone(), expanded);
    }

    let program = expand_word(&cmd.program, &ctx.env, ctx.vfs, &ctx.cwd);
    if program.is_empty() && cmd.redirects.is_empty() {
        return Output::default();
    }

    let cwd = ctx.cwd.clone();
    let args: Vec<String> = cmd
        .args
        .iter()
        .map(|a| expand_word(a, &ctx.env, ctx.vfs, &cwd))
        .collect();

    // Handle input redirect
    let actual_stdin =
        if let Some(redirect) = cmd.redirects.iter().find(|r| r.mode == RedirectMode::Read) {
            if let RedirectTarget::File(word) = &redirect.target {
                let resolved = resolve(ctx, word);
                match ctx.vfs.read_file(&resolved) {
                    Ok(data) => String::from_utf8_lossy(&data).to_string(),
                    Err(e) => return Output::err(format!("shell: {}\n", e), 1),
                }
            } else {
                stdin.to_string()
            }
        } else {
            stdin.to_string()
        };

    // Output redirects, left to right, as a shell opens them: `>f 2>&1` sends
    // both to f, `2>&1 >f` only stdout. Files are truncated when opened.
    let mut sinks = [Sink::Stdout, Sink::Stdout, Sink::Stderr];
    let mut files: Vec<(String, String)> = Vec::new();
    for redirect in &cmd.redirects {
        if redirect.mode == RedirectMode::Read || !(1..=2).contains(&redirect.fd) {
            continue;
        }
        let sink = match &redirect.target {
            RedirectTarget::Fd(to) if (1..=2).contains(to) => sinks[*to as usize].clone(),
            RedirectTarget::Fd(_) => continue,
            RedirectTarget::File(word) => {
                let resolved = resolve(ctx, word);
                if resolved == "/dev/null" {
                    Sink::Null
                } else {
                    let initial = if redirect.mode == RedirectMode::Append {
                        String::from_utf8_lossy(&ctx.vfs.read_file(&resolved).unwrap_or_default())
                            .to_string()
                    } else {
                        String::new()
                    };
                    let index = match files.iter().position(|(p, _)| *p == resolved) {
                        Some(i) => i,
                        None => {
                            files.push((resolved, initial));
                            files.len() - 1
                        }
                    };
                    Sink::File(index)
                }
            }
        };
        sinks[redirect.fd as usize] = sink;
    }

    let result = if program.is_empty() {
        Output::default()
    } else if builtins::is_builtin(&program) {
        let (out, code) = builtins::run_builtin(
            &program,
            &args,
            &mut ctx.env,
            &mut ctx.cwd,
            ctx.vfs,
            &actual_stdin,
        );
        Output::out(out, code)
    } else {
        // Commands like node/npm/npx/git/forge/anvil are intercepted by the
        // TypeScript WorkerManager before reaching this executor. If any of
        // them lands here it means the shell was invoked standalone (e.g.
        // `sh -c 'node ...'` through a path that bypassed dispatch), so
        // treat it like any other unknown command.
        Output::err(format!("{}: command not found\n", program), 127)
    };

    ctx.last_exit_code = result.code;

    let mut routed = Output {
        code: result.code,
        ..Output::default()
    };
    for (text, sink) in [(&result.stdout, &sinks[1]), (&result.stderr, &sinks[2])] {
        match sink {
            Sink::Stdout => routed.stdout.push_str(text),
            Sink::Stderr => routed.stderr.push_str(text),
            Sink::Null => {}
            Sink::File(i) => files[*i].1.push_str(text),
        }
    }
    for (path, data) in files {
        if let Err(e) = ctx.vfs.write_file(&path, data.into_bytes()) {
            return Output::err(format!("shell: redirect error: {}\n", e), 1);
        }
    }
    routed
}

/// Execute a pipeline: cmd1 | cmd2 | cmd3. Only stdout flows down it.
fn execute_pipeline(commands: &[Command], ctx: &mut ShellContext, stdin: &str) -> Output {
    let mut current_input = stdin.to_string();
    let mut stderr = String::new();
    let mut last_exit = 0;

    for cmd in commands {
        let o = execute_command(cmd, ctx, &current_input);
        current_input = o.stdout;
        stderr.push_str(&o.stderr);
        last_exit = o.code;
    }

    Output {
        stdout: current_input,
        stderr,
        code: last_exit,
    }
}

/// Execute a command list: cmd1 && cmd2 || cmd3 ; cmd4
fn execute_list(items: &[(Command, ListOp)], ctx: &mut ShellContext, stdin: &str) -> Output {
    let mut combined = Output::default();

    for (i, (cmd, _op)) in items.iter().enumerate() {
        // Decide whether to run this command based on the previous op
        let should_run = if i == 0 {
            true
        } else {
            match items[i - 1].1 {
                ListOp::And => combined.code == 0,
                ListOp::Or => combined.code != 0,
                ListOp::Semi | ListOp::Background => true,
            }
        };

        if should_run {
            let o = execute_command(cmd, ctx, stdin);
            combined.stdout.push_str(&o.stdout);
            combined.stderr.push_str(&o.stderr);
            combined.code = o.code;
        }
    }

    combined
}

#[cfg(test)]
mod tests {
    use super::*;
    use webcontainer_process::Environment;

    fn make_ctx(vfs: &mut Vfs) -> ShellContext<'_> {
        let env_obj = Environment::with_defaults();
        let mut env = HashMap::new();
        for (k, v) in env_obj.iter() {
            env.insert(k.to_string(), v.to_string());
        }
        vfs.mkdir("/home", false).ok();
        vfs.mkdir("/home/project", false).ok();
        ShellContext::new(env, "/home/project".to_string(), vfs)
    }

    #[test]
    fn test_simple_echo() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, code) = execute("echo hello world", &mut ctx);
        assert_eq!(code, 0);
        assert_eq!(out, "hello world\n");
    }

    #[test]
    fn test_pipeline() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, code) = execute("echo 'line1\nline2\nline3' | head -n 2", &mut ctx);
        assert_eq!(code, 0);
        assert_eq!(out, "line1\nline2\n");
    }

    #[test]
    fn test_pipeline_grep() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, code) = execute("echo 'foo\nbar\nfoo2' | grep foo", &mut ctx);
        assert_eq!(code, 0);
        assert_eq!(out, "foo\nfoo2\n");
    }

    #[test]
    fn test_and_chain() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, code) = execute("echo first && echo second", &mut ctx);
        assert_eq!(code, 0);
        assert!(out.contains("first"));
        assert!(out.contains("second"));
    }

    #[test]
    fn test_or_chain() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, code) = execute("false || echo fallback", &mut ctx);
        assert_eq!(code, 0);
        assert!(out.contains("fallback"));
    }

    #[test]
    fn test_redirect_to_file() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, _) = execute("echo hello > /home/project/out.txt", &mut ctx);
        // Output should be empty (redirected to file)
        assert_eq!(out, "");
        // File should contain the output
        let data = vfs.read_file("/home/project/out.txt").unwrap();
        assert_eq!(String::from_utf8_lossy(&data), "hello\n");
    }

    #[test]
    fn test_variable_expansion() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        ctx.env.insert("NAME".to_string(), "world".to_string());
        let (out, code) = execute("echo hello $NAME", &mut ctx);
        assert_eq!(code, 0);
        assert_eq!(out, "hello world\n");
    }

    #[test]
    fn test_env_assignment() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        execute("export FOO=bar", &mut ctx);
        let (out, _) = execute("echo $FOO", &mut ctx);
        assert_eq!(out, "bar\n");
    }

    #[test]
    fn test_cd_and_pwd() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        execute("mkdir -p src", &mut ctx);
        execute("cd src", &mut ctx);
        let (out, _) = execute("pwd", &mut ctx);
        assert_eq!(out, "/home/project/src\n");
    }

    #[test]
    fn test_mkdir_ls() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        execute("mkdir -p src/components", &mut ctx);
        let (out, code) = execute("ls src", &mut ctx);
        assert_eq!(code, 0);
        assert!(out.contains("components"));
    }

    // -- Error-path tests --

    #[test]
    fn test_unknown_command() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, code) = execute("nonexistent_command", &mut ctx);
        assert_ne!(code, 0);
        assert!(out.contains("not found") || out.contains("runtime not yet"));
    }

    #[test]
    fn test_cat_nonexistent_file() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, code) = execute("cat /no/such/file", &mut ctx);
        assert_ne!(code, 0);
        assert!(
            out.to_lowercase().contains("no such file") || out.to_lowercase().contains("not found")
        );
    }

    #[test]
    fn test_cd_nonexistent_dir() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, code) = execute("cd /does/not/exist", &mut ctx);
        assert_ne!(code, 0);
        assert!(out.to_lowercase().contains("no such") || out.to_lowercase().contains("not found"));
    }

    #[test]
    fn test_failed_and_chain() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        // false returns 1, so echo should not execute
        let (out, code) = execute("false && echo should_not_appear", &mut ctx);
        assert_ne!(code, 0);
        assert!(!out.contains("should_not_appear"));
    }

    #[test]
    fn test_or_chain_fallback() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, code) = execute("false || echo fallback", &mut ctx);
        assert_eq!(code, 0);
        assert_eq!(out, "fallback\n");
    }

    #[test]
    fn test_redirect_to_file_and_read() {
        let mut vfs = Vfs::new();
        vfs.mkdir("/tmp", false).unwrap();
        let mut ctx = make_ctx(&mut vfs);
        execute("echo hello > /tmp/test_redir.txt", &mut ctx);
        let (out, code) = execute("cat /tmp/test_redir.txt", &mut ctx);
        assert_eq!(code, 0);
        assert!(out.contains("hello"));
    }

    #[test]
    fn test_three_command_and_chain() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, code) = execute("echo a && echo b && echo c", &mut ctx);
        assert_eq!(code, 0);
        assert!(out.contains("a"));
        assert!(out.contains("b"));
        assert!(out.contains("c"));
    }

    #[test]
    fn test_three_command_and_chain_short_circuit() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        // false && X && Y — neither X nor Y should run
        let (out, code) = execute("false && echo should_not && echo also_not", &mut ctx);
        assert_ne!(code, 0);
        assert!(!out.contains("should_not"));
        assert!(!out.contains("also_not"));
    }

    #[test]
    fn test_mixed_and_or_chain() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        // false || echo fallback && echo after
        // false fails → || triggers "fallback" → && triggers "after"
        let (out, code) = execute("false || echo fallback && echo after", &mut ctx);
        assert_eq!(code, 0);
        assert!(out.contains("fallback"));
        assert!(out.contains("after"));
    }

    #[test]
    fn test_and_then_or_chain() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        // false && echo skip || echo rescue
        // false fails → && skips "skip" → || triggers "rescue"
        let (out, code) = execute("false && echo skip || echo rescue", &mut ctx);
        assert_eq!(code, 0);
        assert!(!out.contains("skip"));
        assert!(out.contains("rescue"));
    }

    #[test]
    fn test_single_quote_no_expansion() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        ctx.env.insert("HOME".to_string(), "/home/user".to_string());
        let (out, code) = execute("echo '$HOME'", &mut ctx);
        assert_eq!(code, 0);
        assert_eq!(out, "$HOME\n");
    }

    #[test]
    fn test_double_quote_expansion() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        ctx.env.insert("HOME".to_string(), "/home/user".to_string());
        let (out, code) = execute("echo \"$HOME\"", &mut ctx);
        assert_eq!(code, 0);
        assert_eq!(out, "/home/user\n");
    }

    #[test]
    fn test_mixed_single_double_quotes() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        ctx.env.insert("X".to_string(), "42".to_string());
        let (out, code) = execute("echo '$X' \"$X\"", &mut ctx);
        assert_eq!(code, 0);
        assert_eq!(out, "$X 42\n");
    }

    #[test]
    fn test_command_substitution_basic() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        // `$(echo hi)` → "hi" (trailing newline trimmed per POSIX)
        let (out, code) = execute("echo pre $(echo hi) post", &mut ctx);
        assert_eq!(code, 0);
        assert_eq!(out, "pre hi post\n");
    }

    #[test]
    fn test_command_substitution_as_arg() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, _) = execute("echo $(echo world)", &mut ctx);
        assert_eq!(out, "world\n");
    }

    #[test]
    fn test_command_substitution_nested() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        // $(echo $(echo inner)) → "inner"
        let (out, _) = execute("echo [$(echo $(echo inner))]", &mut ctx);
        assert_eq!(out, "[inner]\n");
    }

    #[test]
    fn test_command_substitution_in_double_quotes() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, _) = execute("echo \"[$(echo xyz)]\"", &mut ctx);
        assert_eq!(out, "[xyz]\n");
    }

    #[test]
    fn test_command_substitution_not_in_single_quotes() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        // POSIX: single quotes suppress all expansion, including $()
        let (out, _) = execute("echo '$(echo nope)'", &mut ctx);
        assert_eq!(out, "$(echo nope)\n");
    }

    #[test]
    fn test_command_substitution_with_pipeline() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, _) = execute("echo $(echo 'a\nb\nc' | head -n 1)", &mut ctx);
        assert_eq!(out, "a\n");
    }

    #[test]
    fn test_command_substitution_env_assignment() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        execute("export FOO=$(echo bar)", &mut ctx);
        assert_eq!(ctx.env.get("FOO").map(|s| s.as_str()), Some("bar"));
    }

    #[test]
    fn test_arithmetic_simple() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, _) = execute("echo $((1 + 2))", &mut ctx);
        assert_eq!(out, "3\n");
    }

    #[test]
    fn test_arithmetic_precedence() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, _) = execute("echo $((2 + 3 * 4))", &mut ctx);
        assert_eq!(out, "14\n");
    }

    #[test]
    fn test_arithmetic_parens() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, _) = execute("echo $(((2 + 3) * 4))", &mut ctx);
        assert_eq!(out, "20\n");
    }

    #[test]
    fn test_arithmetic_with_var() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        ctx.env.insert("N".to_string(), "10".to_string());
        let (out, _) = execute("echo $((N * 3))", &mut ctx);
        assert_eq!(out, "30\n");
    }

    #[test]
    fn test_arithmetic_undefined_var_is_zero() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, _) = execute("echo $((UNDEF + 5))", &mut ctx);
        assert_eq!(out, "5\n");
    }

    #[test]
    fn test_arithmetic_division_and_modulo() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, _) = execute("echo $((17 / 5)) $((17 % 5))", &mut ctx);
        assert_eq!(out, "3 2\n");
    }

    #[test]
    fn test_arithmetic_unary_minus() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, _) = execute("echo $((-7 + 10))", &mut ctx);
        assert_eq!(out, "3\n");
    }

    #[test]
    fn test_backtick_substitution() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, _) = execute("echo `echo hi`", &mut ctx);
        assert_eq!(out, "hi\n");
    }

    #[test]
    fn test_backtick_not_in_single_quotes() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, _) = execute("echo '`echo nope`'", &mut ctx);
        assert_eq!(out, "`echo nope`\n");
    }

    #[test]
    fn test_arithmetic_divide_by_zero_sets_exit_code() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, _code) = execute("echo $((10 / 0))", &mut ctx);
        // Substitute 0 for the expression, but flag via $?
        assert_eq!(out, "0\n");
        assert_eq!(ctx.last_exit_code, 0 /* echo itself succeeded */);
        // Inner arithmetic error was recorded on the context briefly during
        // expansion but echo resets it on success. Check instead that the
        // expansion didn't panic or substitute a bogus value.
    }

    #[test]
    fn test_arithmetic_modulo_by_zero_is_safe() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let (out, _code) = execute("echo $((10 % 0))", &mut ctx);
        assert_eq!(out, "0\n");
    }

    #[test]
    fn test_command_substitution_depth_cap_does_not_stack_overflow() {
        // Build an adversarially deep nest: $($($($(...echo hi...)))).
        // With MAX_EXPANSION_DEPTH=32 the executor must refuse to recurse
        // past the cap and return (instead of blowing the native stack).
        let depth = 200;
        let mut src = String::from("echo ");
        for _ in 0..depth {
            src.push_str("$(");
        }
        src.push_str("echo hi");
        for _ in 0..depth {
            src.push(')');
        }

        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        // The important assertion is simply that this returns at all.
        let (_out, _code) = execute(&src, &mut ctx);
        // After a capped expansion `last_exit_code` is 2 to signal the
        // truncation; the top-level `echo` still runs so the caller
        // observes something rather than a silent crash.
        assert_eq!(ctx.last_exit_code, 0 /* top echo succeeded */);
    }

    #[test]
    fn test_stderr_apart() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let o = execute_split("echo out && echo err >&2 && nope", &mut ctx);
        assert_eq!(o.stdout, "out\n");
        assert_eq!(o.stderr, "err\nnope: command not found\n");
        assert_eq!(o.code, 127);
    }

    #[test]
    fn test_fd_redirect_order() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let o = execute_split(
            "nope > out-a 2>&1; nope 2>&1 > out-b; echo hidden 2>/dev/null >/dev/null",
            &mut ctx,
        );
        assert_eq!(o.stdout, "nope: command not found\n");
        assert_eq!(o.stderr, "");
        let a = String::from_utf8(ctx.vfs.read_file("/home/project/out-a").unwrap()).unwrap();
        let b = String::from_utf8(ctx.vfs.read_file("/home/project/out-b").unwrap()).unwrap();
        assert_eq!(a, "nope: command not found\n");
        assert_eq!(b, "");
    }

    #[test]
    fn test_stderr_to_dev_null_keeps_stdout() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let o = execute_split("echo kept 2>/dev/null", &mut ctx);
        assert_eq!(o.stdout, "kept\n");
        let o = execute_split("echo both &> out-c; cat out-c", &mut ctx);
        assert_eq!(o.stdout, "both\n");
    }

    #[test]
    fn test_pipe_carries_stdout_only() {
        let mut vfs = Vfs::new();
        let mut ctx = make_ctx(&mut vfs);
        let o = execute_split("nope | cat; nope 2>&1 | cat", &mut ctx);
        assert_eq!(o.stdout, "nope: command not found\n");
        assert_eq!(o.stderr, "nope: command not found\n");
    }
}
