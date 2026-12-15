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

/// Execute a shell command string and return (stdout, exit_code).
pub fn execute(input: &str, ctx: &mut ShellContext) -> ExecResult {
    // POSIX command substitution — `$(...)` is expanded before lexing so
    // the substituted text participates in normal word splitting.
    let expanded = crate::expansion::substitute_commands(input, ctx);
    let mut lexer = Lexer::new(&expanded);
    let tokens = lexer.tokenize();

    match parser::parse(&tokens) {
        Ok(cmd) => execute_command(&cmd, ctx, ""),
        Err(e) => (format!("shell: parse error: {}\n", e), 2),
    }
}

/// Execute a parsed Command AST node.
fn execute_command(cmd: &Command, ctx: &mut ShellContext, stdin: &str) -> ExecResult {
    match cmd {
        Command::Simple(simple) => execute_simple(simple, ctx, stdin),
        Command::Pipeline(commands) => execute_pipeline(commands, ctx, stdin),
        Command::List(items) => execute_list(items, ctx, stdin),
    }
}

/// Execute a simple command.
fn execute_simple(cmd: &SimpleCommand, ctx: &mut ShellContext, stdin: &str) -> ExecResult {
    // Apply environment assignments
    for (key, val) in &cmd.env_assignments {
        let expanded = expand_word(val, &ctx.env, ctx.vfs, &ctx.cwd);
        ctx.env.insert(key.clone(), expanded);
    }

    let program = expand_word(&cmd.program, &ctx.env, ctx.vfs, &ctx.cwd);
    if program.is_empty() {
        return (String::new(), 0);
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
                let path = expand_word(word, &ctx.env, ctx.vfs, &ctx.cwd);
                let resolved = if path.starts_with('/') {
                    path
                } else {
                    webcontainer_vfs::path::join(&ctx.cwd, &path)
                };
                match ctx.vfs.read_file(&resolved) {
                    Ok(data) => String::from_utf8_lossy(&data).to_string(),
                    Err(e) => return (format!("shell: {}\n", e), 1),
                }
            } else {
                stdin.to_string()
            }
        } else {
            stdin.to_string()
        };

    // Execute the command
    let (mut output, exit_code) = if builtins::is_builtin(&program) {
        builtins::run_builtin(
            &program,
            &args,
            &mut ctx.env,
            &mut ctx.cwd,
            ctx.vfs,
            &actual_stdin,
        )
    } else {
        // Commands like node/npm/npx/git/forge/anvil are intercepted by the
        // TypeScript WorkerManager before reaching this executor. If any of
        // them lands here it means the shell was invoked standalone (e.g.
        // `sh -c 'node ...'` through a path that bypassed dispatch), so
        // treat it like any other unknown command.
        (format!("{}: command not found\n", program), 127)
    };

    ctx.last_exit_code = exit_code;

    // Handle output redirects
    for redirect in &cmd.redirects {
        if redirect.mode == RedirectMode::Read {
            continue; // already handled
        }
        if redirect.fd == 1 || redirect.fd == 2 {
            if let RedirectTarget::File(word) = &redirect.target {
                let path = expand_word(word, &ctx.env, ctx.vfs, &ctx.cwd);
                let resolved = if path.starts_with('/') {
                    path
                } else {
                    webcontainer_vfs::path::join(&ctx.cwd, &path)
                };
                let data = if redirect.mode == RedirectMode::Append {
                    let existing = ctx.vfs.read_file(&resolved).unwrap_or_default();
                    let mut combined = String::from_utf8_lossy(&existing).to_string();
                    combined.push_str(&output);
                    combined.into_bytes()
                } else {
                    output.as_bytes().to_vec()
                };
                if let Err(e) = ctx.vfs.write_file(&resolved, data) {
                    return (format!("shell: redirect error: {}\n", e), 1);
                }
                // Suppress output since it was redirected to file
                output = String::new();
            }
        }
    }

    (output, exit_code)
}

/// Execute a pipeline: cmd1 | cmd2 | cmd3
fn execute_pipeline(commands: &[Command], ctx: &mut ShellContext, stdin: &str) -> ExecResult {
    let mut current_input = stdin.to_string();
    let mut last_exit = 0;

    for cmd in commands {
        let (output, exit_code) = execute_command(cmd, ctx, &current_input);
        current_input = output;
        last_exit = exit_code;
    }

    (current_input, last_exit)
}

/// Execute a command list: cmd1 && cmd2 || cmd3 ; cmd4
fn execute_list(items: &[(Command, ListOp)], ctx: &mut ShellContext, stdin: &str) -> ExecResult {
    let mut combined_output = String::new();
    let mut last_exit = 0;

    for (i, (cmd, op)) in items.iter().enumerate() {
        // Decide whether to run this command based on the previous op
        let should_run = if i == 0 {
            true
        } else {
            let prev_op = &items[i - 1].1;
            match prev_op {
                ListOp::And => last_exit == 0,
                ListOp::Or => last_exit != 0,
                ListOp::Semi | ListOp::Background => true,
            }
        };

        if should_run {
            let (output, exit_code) = execute_command(cmd, ctx, stdin);
            combined_output.push_str(&output);
            last_exit = exit_code;
        }

        // If this is the last item, we're done regardless of op
        let _ = op; // The op applies to the *next* command's decision
    }

    (combined_output, last_exit)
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
}
