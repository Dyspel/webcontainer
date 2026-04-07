use std::collections::HashMap;
use webcontainer_vfs::Vfs;

/// Result of executing a builtin: (stdout_output, exit_code).
pub type BuiltinResult = (String, i32);

/// Check if a command name is a builtin.
pub fn is_builtin(name: &str) -> bool {
    matches!(
        name,
        "echo" | "cd" | "pwd" | "export" | "unset" | "env" | "which"
        | "cat" | "ls" | "mkdir" | "rm" | "cp" | "mv" | "touch"
        | "head" | "tail" | "grep" | "wc" | "true" | "false"
        | "exit" | "clear" | "printenv" | "test" | "["
    )
}

/// Execute a builtin command.
pub fn run_builtin(
    name: &str,
    args: &[String],
    env: &mut HashMap<String, String>,
    cwd: &mut String,
    vfs: &mut Vfs,
    stdin: &str,
) -> BuiltinResult {
    match name {
        "echo" => builtin_echo(args),
        "cd" => builtin_cd(args, env, cwd, vfs),
        "pwd" => builtin_pwd(cwd),
        "export" => builtin_export(args, env),
        "unset" => builtin_unset(args, env),
        "env" | "printenv" => builtin_env(args, env),
        "which" => builtin_which(args),
        "cat" => builtin_cat(args, vfs, cwd, stdin),
        "ls" => builtin_ls(args, vfs, cwd),
        "mkdir" => builtin_mkdir(args, vfs, cwd),
        "rm" => builtin_rm(args, vfs, cwd),
        "touch" => builtin_touch(args, vfs, cwd),
        "cp" => builtin_cp(args, vfs, cwd),
        "mv" => builtin_mv(args, vfs, cwd),
        "head" => builtin_head(args, vfs, cwd, stdin),
        "tail" => builtin_tail(args, vfs, cwd, stdin),
        "grep" => builtin_grep(args, stdin),
        "wc" => builtin_wc(args, vfs, cwd, stdin),
        "true" => (String::new(), 0),
        "false" => (String::new(), 1),
        "exit" => {
            let code = args.first()
                .and_then(|s| s.parse::<i32>().ok())
                .unwrap_or(0);
            (String::new(), code)
        }
        "clear" => ("\x1b[2J\x1b[H".to_string(), 0),
        "test" | "[" => builtin_test(args),
        _ => (format!("{}: command not found\n", name), 127),
    }
}

fn resolve_path(path: &str, cwd: &str) -> String {
    if path.starts_with('/') {
        webcontainer_vfs::path::normalize(path)
    } else {
        webcontainer_vfs::path::join(cwd, path)
    }
}

// -- Builtin implementations --

fn builtin_echo(args: &[String]) -> BuiltinResult {
    let mut no_newline = false;
    let mut start = 0;

    if args.first().map(|s| s.as_str()) == Some("-n") {
        no_newline = true;
        start = 1;
    }

    let output = args[start..].join(" ");
    if no_newline {
        (output, 0)
    } else {
        (format!("{}\n", output), 0)
    }
}

fn builtin_cd(
    args: &[String],
    env: &mut HashMap<String, String>,
    cwd: &mut String,
    vfs: &Vfs,
) -> BuiltinResult {
    let target = if let Some(path) = args.first() {
        if path == "-" {
            env.get("OLDPWD").cloned().unwrap_or_else(|| cwd.clone())
        } else if path == "~" || path.starts_with("~/") {
            let home = env.get("HOME").cloned().unwrap_or_else(|| "/home/project".to_string());
            if path == "~" {
                home
            } else {
                format!("{}/{}", home, &path[2..])
            }
        } else {
            resolve_path(path, cwd)
        }
    } else {
        env.get("HOME").cloned().unwrap_or_else(|| "/home/project".to_string())
    };

    let resolved = resolve_path(&target, cwd);

    if !vfs.exists(&resolved) {
        return (format!("cd: no such file or directory: {}\n", target), 1);
    }

    // Verify it's a directory
    match vfs.readdir(&resolved) {
        Ok(_) => {
            let old_pwd = cwd.clone();
            *cwd = resolved;
            env.insert("OLDPWD".to_string(), old_pwd);
            env.insert("PWD".to_string(), cwd.clone());
            (String::new(), 0)
        }
        Err(_) => (format!("cd: not a directory: {}\n", target), 1),
    }
}

fn builtin_pwd(cwd: &str) -> BuiltinResult {
    (format!("{}\n", cwd), 0)
}

fn builtin_export(args: &[String], env: &mut HashMap<String, String>) -> BuiltinResult {
    if args.is_empty() {
        // Print all exports
        let mut output = String::new();
        let mut keys: Vec<&String> = env.keys().collect();
        keys.sort();
        for key in keys {
            output.push_str(&format!("export {}=\"{}\"\n", key, env[key]));
        }
        return (output, 0);
    }

    for arg in args {
        if let Some((key, val)) = arg.split_once('=') {
            env.insert(key.to_string(), val.to_string());
        } else {
            // Just mark as exported (no-op in our simple model)
        }
    }
    (String::new(), 0)
}

fn builtin_unset(args: &[String], env: &mut HashMap<String, String>) -> BuiltinResult {
    for arg in args {
        env.remove(arg);
    }
    (String::new(), 0)
}

fn builtin_env(args: &[String], env: &HashMap<String, String>) -> BuiltinResult {
    // If a specific var is requested (printenv VAR)
    if !args.is_empty() {
        let mut output = String::new();
        for arg in args {
            if let Some(val) = env.get(arg) {
                output.push_str(&format!("{}\n", val));
            }
        }
        let code = if output.is_empty() { 1 } else { 0 };
        return (output, code);
    }

    let mut output = String::new();
    let mut pairs: Vec<(&String, &String)> = env.iter().collect();
    pairs.sort_by_key(|(k, _)| *k);
    for (key, val) in pairs {
        output.push_str(&format!("{}={}\n", key, val));
    }
    (output, 0)
}

fn builtin_which(args: &[String]) -> BuiltinResult {
    let mut output = String::new();
    let mut code = 0;

    for arg in args {
        if is_builtin(arg) {
            output.push_str(&format!("{}: shell built-in command\n", arg));
        } else if arg == "node" || arg == "npm" || arg == "npx" || arg == "jsh"
            || arg == "forge" || arg == "anvil" || arg == "cast" {
            output.push_str(&format!("/usr/local/bin/{}\n", arg));
        } else {
            output.push_str(&format!("{} not found\n", arg));
            code = 1;
        }
    }
    (output, code)
}

fn builtin_cat(args: &[String], vfs: &Vfs, cwd: &str, stdin: &str) -> BuiltinResult {
    if args.is_empty() {
        // Read from stdin
        return (stdin.to_string(), 0);
    }

    let mut output = String::new();
    for arg in args {
        if arg == "-" {
            output.push_str(stdin);
            continue;
        }
        let path = resolve_path(arg, cwd);
        match vfs.read_file(&path) {
            Ok(data) => {
                output.push_str(&String::from_utf8_lossy(&data));
            }
            Err(e) => {
                return (format!("cat: {}\n", e), 1);
            }
        }
    }
    (output, 0)
}

fn builtin_ls(args: &[String], vfs: &Vfs, cwd: &str) -> BuiltinResult {
    let mut show_long = false;
    let mut show_all = false;
    let mut paths: Vec<String> = Vec::new();

    for arg in args {
        match arg.as_str() {
            "-l" => show_long = true,
            "-a" => show_all = true,
            "-la" | "-al" => {
                show_long = true;
                show_all = true;
            }
            _ if arg.starts_with('-') => {} // ignore other flags
            _ => paths.push(arg.clone()),
        }
    }

    if paths.is_empty() {
        paths.push(cwd.to_string());
    }

    let mut output = String::new();
    for target in &paths {
        let path = resolve_path(target, cwd);
        match vfs.readdir_with_types(&path) {
            Ok(mut entries) => {
                entries.sort_by(|a, b| a.name.cmp(&b.name));
                for entry in &entries {
                    if !show_all && entry.name.starts_with('.') {
                        continue;
                    }
                    if show_long {
                        let kind = if entry.is_directory {
                            "d"
                        } else if entry.is_symlink {
                            "l"
                        } else {
                            "-"
                        };
                        output.push_str(&format!(
                            "{}rwxr-xr-x 1 user user    0 Jan  1 00:00 {}\n",
                            kind, entry.name
                        ));
                    } else {
                        output.push_str(&entry.name);
                        output.push('\n');
                    }
                }
            }
            Err(e) => {
                return (format!("ls: {}\n", e), 1);
            }
        }
    }
    (output, 0)
}

fn builtin_mkdir(args: &[String], vfs: &mut Vfs, cwd: &str) -> BuiltinResult {
    let mut recursive = false;
    let mut paths: Vec<String> = Vec::new();

    for arg in args {
        match arg.as_str() {
            "-p" => recursive = true,
            _ if arg.starts_with('-') => {}
            _ => paths.push(arg.clone()),
        }
    }

    for target in &paths {
        let path = resolve_path(target, cwd);
        if let Err(e) = vfs.mkdir(&path, recursive) {
            return (format!("mkdir: {}\n", e), 1);
        }
    }
    (String::new(), 0)
}

fn builtin_rm(args: &[String], vfs: &mut Vfs, cwd: &str) -> BuiltinResult {
    let mut recursive = false;
    let mut force = false;
    let mut paths: Vec<String> = Vec::new();

    for arg in args {
        match arg.as_str() {
            "-r" | "-R" => recursive = true,
            "-f" => force = true,
            "-rf" | "-fr" => {
                recursive = true;
                force = true;
            }
            _ if arg.starts_with('-') => {}
            _ => paths.push(arg.clone()),
        }
    }

    for target in &paths {
        let path = resolve_path(target, cwd);
        match vfs.rm(&path, recursive) {
            Ok(()) => {}
            Err(e) => {
                if !force {
                    return (format!("rm: {}\n", e), 1);
                }
            }
        }
    }
    (String::new(), 0)
}

fn builtin_touch(args: &[String], vfs: &mut Vfs, cwd: &str) -> BuiltinResult {
    for arg in args {
        if arg.starts_with('-') {
            continue;
        }
        let path = resolve_path(arg, cwd);
        if !vfs.exists(&path) {
            if let Err(e) = vfs.write_file(&path, Vec::new()) {
                return (format!("touch: {}\n", e), 1);
            }
        }
        // If file exists, we'd update timestamps - VFS doesn't expose that yet
    }
    (String::new(), 0)
}

fn builtin_cp(args: &[String], vfs: &mut Vfs, cwd: &str) -> BuiltinResult {
    let paths: Vec<&String> = args.iter().filter(|a| !a.starts_with('-')).collect();
    if paths.len() < 2 {
        return ("cp: missing operand\n".to_string(), 1);
    }

    let src = resolve_path(paths[0], cwd);
    let dst = resolve_path(paths[1], cwd);

    match vfs.read_file(&src) {
        Ok(data) => {
            if let Err(e) = vfs.write_file(&dst, data) {
                return (format!("cp: {}\n", e), 1);
            }
            (String::new(), 0)
        }
        Err(e) => (format!("cp: {}\n", e), 1),
    }
}

fn builtin_mv(args: &[String], vfs: &mut Vfs, cwd: &str) -> BuiltinResult {
    let paths: Vec<&String> = args.iter().filter(|a| !a.starts_with('-')).collect();
    if paths.len() < 2 {
        return ("mv: missing operand\n".to_string(), 1);
    }

    let src = resolve_path(paths[0], cwd);
    let dst = resolve_path(paths[1], cwd);

    match vfs.rename(&src, &dst) {
        Ok(()) => (String::new(), 0),
        Err(e) => (format!("mv: {}\n", e), 1),
    }
}

fn builtin_head(args: &[String], vfs: &Vfs, cwd: &str, stdin: &str) -> BuiltinResult {
    let mut n_lines: usize = 10;
    let mut file: Option<String> = None;

    let mut i = 0;
    while i < args.len() {
        if args[i] == "-n" && i + 1 < args.len() {
            n_lines = args[i + 1].parse().unwrap_or(10);
            i += 2;
        } else if args[i].starts_with('-') && args[i].len() > 1 {
            // -N shorthand
            if let Ok(n) = args[i][1..].parse::<usize>() {
                n_lines = n;
            }
            i += 1;
        } else {
            file = Some(args[i].clone());
            i += 1;
        }
    }

    let content = if let Some(f) = file {
        let path = resolve_path(&f, cwd);
        match vfs.read_file(&path) {
            Ok(data) => String::from_utf8_lossy(&data).to_string(),
            Err(e) => return (format!("head: {}\n", e), 1),
        }
    } else {
        stdin.to_string()
    };

    let lines: Vec<&str> = content.lines().take(n_lines).collect();
    let mut output = lines.join("\n");
    if !output.is_empty() {
        output.push('\n');
    }
    (output, 0)
}

fn builtin_tail(args: &[String], vfs: &Vfs, cwd: &str, stdin: &str) -> BuiltinResult {
    let mut n_lines: usize = 10;
    let mut file: Option<String> = None;

    let mut i = 0;
    while i < args.len() {
        if args[i] == "-n" && i + 1 < args.len() {
            n_lines = args[i + 1].parse().unwrap_or(10);
            i += 2;
        } else if args[i].starts_with('-') && args[i].len() > 1 {
            if let Ok(n) = args[i][1..].parse::<usize>() {
                n_lines = n;
            }
            i += 1;
        } else {
            file = Some(args[i].clone());
            i += 1;
        }
    }

    let content = if let Some(f) = file {
        let path = resolve_path(&f, cwd);
        match vfs.read_file(&path) {
            Ok(data) => String::from_utf8_lossy(&data).to_string(),
            Err(e) => return (format!("tail: {}\n", e), 1),
        }
    } else {
        stdin.to_string()
    };

    let all_lines: Vec<&str> = content.lines().collect();
    let start = all_lines.len().saturating_sub(n_lines);
    let lines = &all_lines[start..];
    let mut output = lines.join("\n");
    if !output.is_empty() {
        output.push('\n');
    }
    (output, 0)
}

fn builtin_grep(args: &[String], stdin: &str) -> BuiltinResult {
    let mut invert = false;
    let mut ignore_case = false;
    let mut count_only = false;
    let mut pattern: Option<String> = None;

    for arg in args {
        match arg.as_str() {
            "-v" => invert = true,
            "-i" => ignore_case = true,
            "-c" => count_only = true,
            "-iv" | "-vi" => {
                invert = true;
                ignore_case = true;
            }
            _ if arg.starts_with('-') => {}
            _ => {
                if pattern.is_none() {
                    pattern = Some(arg.clone());
                }
                // Additional args would be files - not handled yet
            }
        }
    }

    let pattern = match pattern {
        Some(p) => p,
        None => return ("grep: missing pattern\n".to_string(), 2),
    };

    let pat = if ignore_case {
        pattern.to_lowercase()
    } else {
        pattern.clone()
    };

    let mut output = String::new();
    let mut match_count = 0;

    for line in stdin.lines() {
        let test_line = if ignore_case {
            line.to_lowercase()
        } else {
            line.to_string()
        };

        let matches = test_line.contains(&pat);
        let include = if invert { !matches } else { matches };

        if include {
            match_count += 1;
            if !count_only {
                output.push_str(line);
                output.push('\n');
            }
        }
    }

    if count_only {
        output = format!("{}\n", match_count);
    }

    let exit_code = if match_count > 0 { 0 } else { 1 };
    (output, exit_code)
}

fn builtin_wc(args: &[String], vfs: &Vfs, cwd: &str, stdin: &str) -> BuiltinResult {
    let mut file: Option<String> = None;
    for arg in args {
        if !arg.starts_with('-') {
            file = Some(arg.clone());
            break;
        }
    }

    let content = if let Some(f) = file {
        let path = resolve_path(&f, cwd);
        match vfs.read_file(&path) {
            Ok(data) => String::from_utf8_lossy(&data).to_string(),
            Err(e) => return (format!("wc: {}\n", e), 1),
        }
    } else {
        stdin.to_string()
    };

    let lines = content.lines().count();
    let words = content.split_whitespace().count();
    let bytes = content.len();

    (format!("{:>8}{:>8}{:>8}\n", lines, words, bytes), 0)
}

fn builtin_test(args: &[String]) -> BuiltinResult {
    // Very basic test/[ implementation
    let args: Vec<&str> = args.iter()
        .map(|s| s.as_str())
        .filter(|s| *s != "]")
        .collect();

    let result = match args.as_slice() {
        ["-z", s] => s.is_empty(),
        ["-n", s] => !s.is_empty(),
        [a, "=", b] | [a, "==", b] => a == b,
        [a, "!=", b] => a != b,
        [s] => !s.is_empty(),
        [] => false,
        _ => false,
    };

    (String::new(), if result { 0 } else { 1 })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_ctx() -> (HashMap<String, String>, String, Vfs) {
        let mut env = HashMap::new();
        env.insert("HOME".to_string(), "/home/project".to_string());
        env.insert("PATH".to_string(), "/usr/local/bin:/usr/bin".to_string());
        let cwd = "/home/project".to_string();

        // Use Vfs::new() which calls js_sys::Date::now() on wasm, or SystemTime on native
        let mut vfs = Vfs::new();
        vfs.mkdir("/home", false).unwrap();
        vfs.mkdir("/home/project", false).unwrap();
        (env, cwd, vfs)
    }

    #[test]
    fn test_echo() {
        let (out, code) = builtin_echo(&["hello".into(), "world".into()]);
        assert_eq!(code, 0);
        assert_eq!(out, "hello world\n");
    }

    #[test]
    fn test_echo_n() {
        let (out, code) = builtin_echo(&["-n".into(), "hello".into()]);
        assert_eq!(code, 0);
        assert_eq!(out, "hello");
    }

    #[test]
    fn test_pwd() {
        let (out, code) = builtin_pwd("/home/project");
        assert_eq!(code, 0);
        assert_eq!(out, "/home/project\n");
    }

    #[test]
    fn test_cd() {
        let (mut env, mut cwd, mut vfs) = make_ctx();
        vfs.mkdir("/home/project/src", false).unwrap();

        let (_, code) = builtin_cd(&["src".into()], &mut env, &mut cwd, &vfs);
        assert_eq!(code, 0);
        assert_eq!(cwd, "/home/project/src");
    }

    #[test]
    fn test_cat() {
        let (_, _, mut vfs) = make_ctx();
        vfs.write_file("/home/project/test.txt", b"hello\n".to_vec()).unwrap();

        let (out, code) = builtin_cat(
            &["test.txt".into()],
            &vfs,
            "/home/project",
            "",
        );
        assert_eq!(code, 0);
        assert_eq!(out, "hello\n");
    }

    #[test]
    fn test_ls() {
        let (_, _, mut vfs) = make_ctx();
        vfs.write_file("/home/project/a.txt", b"".to_vec()).unwrap();
        vfs.write_file("/home/project/b.txt", b"".to_vec()).unwrap();

        let (out, code) = builtin_ls(&[], &vfs, "/home/project");
        assert_eq!(code, 0);
        assert!(out.contains("a.txt"));
        assert!(out.contains("b.txt"));
    }

    #[test]
    fn test_grep() {
        let (out, code) = builtin_grep(
            &["hello".into()],
            "hello world\nfoo bar\nhello again\n",
        );
        assert_eq!(code, 0);
        assert_eq!(out, "hello world\nhello again\n");
    }

    #[test]
    fn test_grep_no_match() {
        let (_, code) = builtin_grep(
            &["xyz".into()],
            "hello world\n",
        );
        assert_eq!(code, 1);
    }

    #[test]
    fn test_head() {
        let input = (1..=20).map(|i| format!("line {}", i)).collect::<Vec<_>>().join("\n");
        let (out, code) = builtin_head(
            &["-n".into(), "3".into()],
            &Vfs::new(),
            "/",
            &input,
        );
        assert_eq!(code, 0);
        assert_eq!(out, "line 1\nline 2\nline 3\n");
    }

    #[test]
    fn test_export_and_env() {
        let mut env = HashMap::new();
        builtin_export(&["FOO=bar".into()], &mut env);
        assert_eq!(env.get("FOO"), Some(&"bar".to_string()));

        let (out, _) = builtin_env(&["FOO".into()], &env);
        assert_eq!(out, "bar\n");
    }

    #[test]
    fn test_test_builtin() {
        let (_, code) = builtin_test(&["hello".into()]);
        assert_eq!(code, 0); // non-empty string is true

        let (_, code) = builtin_test(&["-z".into(), "".into()]);
        assert_eq!(code, 0); // empty string, -z is true

        let (_, code) = builtin_test(&["a".into(), "=".into(), "b".into()]);
        assert_eq!(code, 1); // a != b
    }
}
