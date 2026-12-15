use std::collections::HashMap;
use webcontainer_vfs::Vfs;

/// Result of executing a builtin: (stdout_output, exit_code).
pub type BuiltinResult = (String, i32);

/// Check if a command name is a builtin.
pub fn is_builtin(name: &str) -> bool {
    matches!(
        name,
        "echo"
            | "cd"
            | "pwd"
            | "export"
            | "unset"
            | "env"
            | "which"
            | "cat"
            | "ls"
            | "mkdir"
            | "rm"
            | "cp"
            | "mv"
            | "touch"
            | "head"
            | "tail"
            | "grep"
            | "wc"
            | "true"
            | "false"
            | "exit"
            | "clear"
            | "printenv"
            | "test"
            | "["
            | "sort"
            | "uniq"
            | "cut"
            | "tr"
            | "basename"
            | "dirname"
            | "seq"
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
        "grep" => builtin_grep(args, vfs, cwd, stdin),
        "wc" => builtin_wc(args, vfs, cwd, stdin),
        "sort" => builtin_sort(args, vfs, cwd, stdin),
        "uniq" => builtin_uniq(args, vfs, cwd, stdin),
        "cut" => builtin_cut(args, vfs, cwd, stdin),
        "tr" => builtin_tr(args, stdin),
        "basename" => builtin_basename(args),
        "dirname" => builtin_dirname(args),
        "seq" => builtin_seq(args),
        "true" => (String::new(), 0),
        "false" => (String::new(), 1),
        "exit" => {
            let code = args
                .first()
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
            let home = env
                .get("HOME")
                .cloned()
                .unwrap_or_else(|| "/home/project".to_string());
            if path == "~" {
                home
            } else {
                format!("{}/{}", home, &path[2..])
            }
        } else {
            resolve_path(path, cwd)
        }
    } else {
        env.get("HOME")
            .cloned()
            .unwrap_or_else(|| "/home/project".to_string())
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
        } else if arg == "node"
            || arg == "npm"
            || arg == "npx"
            || arg == "jsh"
            || arg == "forge"
            || arg == "anvil"
            || arg == "cast"
        {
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
            // A file argument is listed by the name it was given.
            Err(_) if vfs.exists(&path) => {
                if show_long {
                    output.push_str(&format!(
                        "-rwxr-xr-x 1 user user    0 Jan  1 00:00 {}\n",
                        target
                    ));
                } else {
                    output.push_str(target);
                    output.push('\n');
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

fn builtin_grep(args: &[String], vfs: &Vfs, cwd: &str, stdin: &str) -> BuiltinResult {
    let (mut invert, mut ignore_case, mut count_only, mut numbers) = (false, false, false, false);
    let (mut files_only, mut quiet, mut fixed, mut word) = (false, false, false, false);
    let mut pattern: Option<String> = None;
    let mut files: Vec<String> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "-e" && i + 1 < args.len() {
            pattern = Some(args[i + 1].clone());
            i += 2;
            continue;
        }
        if arg.starts_with('-') && arg.len() > 1 && arg != "--" {
            for c in arg[1..].chars() {
                match c {
                    'v' => invert = true,
                    'i' => ignore_case = true,
                    'c' => count_only = true,
                    'n' => numbers = true,
                    'l' => files_only = true,
                    'q' => quiet = true,
                    'F' => fixed = true,
                    'w' => word = true,
                    'E' | 'G' | 'r' | 's' | 'h' | 'H' => {}
                    _ => return (format!("grep: invalid option -- '{}'\n", c), 2),
                }
            }
        } else if pattern.is_none() {
            pattern = Some(arg.clone());
        } else {
            files.push(arg.clone());
        }
        i += 1;
    }
    let Some(pattern) = pattern else {
        return ("grep: missing pattern\n".to_string(), 2);
    };

    let mut source = if fixed {
        regex_lite::escape(&pattern)
    } else {
        pattern.clone()
    };
    if word {
        source = format!(r"\b(?:{})\b", source);
    }
    if ignore_case {
        source = format!("(?i){}", source);
    }
    let re = match regex_lite::Regex::new(&source) {
        Ok(re) => re,
        Err(e) => return (format!("grep: invalid pattern: {}\n", e), 2),
    };

    // (name shown in output, text); stdin when no files are given.
    let mut inputs: Vec<(Option<String>, String)> = Vec::new();
    let mut errors = String::new();
    if files.is_empty() {
        inputs.push((None, stdin.to_string()));
    } else {
        for f in &files {
            match vfs.read_file(&resolve_path(f, cwd)) {
                Ok(data) => {
                    inputs.push((Some(f.clone()), String::from_utf8_lossy(&data).to_string()))
                }
                Err(e) => errors.push_str(&format!("grep: {}: {}\n", f, e)),
            }
        }
    }
    let prefix_names = files.len() > 1;

    let mut output = String::new();
    let mut any = false;
    for (name, text) in &inputs {
        let mut count = 0;
        for (n, line) in text.lines().enumerate() {
            if re.is_match(line) == invert {
                continue;
            }
            count += 1;
            any = true;
            if quiet || files_only || count_only {
                continue;
            }
            if prefix_names {
                output.push_str(name.as_deref().unwrap_or("(standard input)"));
                output.push(':');
            }
            if numbers {
                output.push_str(&format!("{}:", n + 1));
            }
            output.push_str(line);
            output.push('\n');
        }
        if quiet {
            continue;
        }
        if files_only {
            if count > 0 {
                output.push_str(name.as_deref().unwrap_or("(standard input)"));
                output.push('\n');
            }
        } else if count_only {
            if prefix_names {
                output.push_str(&format!("{}:", name.as_deref().unwrap_or("")));
            }
            output.push_str(&format!("{}\n", count));
        }
    }
    output.push_str(&errors);
    let code = if !errors.is_empty() && !quiet {
        2
    } else if any {
        0
    } else {
        1
    };
    (output, code)
}

fn builtin_wc(args: &[String], vfs: &Vfs, cwd: &str, stdin: &str) -> BuiltinResult {
    let (mut lines, mut words, mut bytes) = (false, false, false);
    let mut files: Vec<String> = Vec::new();
    for arg in args {
        if arg.starts_with('-') && arg.len() > 1 {
            for c in arg[1..].chars() {
                match c {
                    'l' => lines = true,
                    'w' => words = true,
                    'c' | 'm' => bytes = true,
                    _ => return (format!("wc: invalid option -- '{}'\n", c), 1),
                }
            }
        } else {
            files.push(arg.clone());
        }
    }
    if !lines && !words && !bytes {
        lines = true;
        words = true;
        bytes = true;
    }
    let count = |content: &str, name: Option<&str>| -> String {
        let mut cols: Vec<usize> = Vec::new();
        if lines {
            cols.push(content.matches('\n').count());
        }
        if words {
            cols.push(content.split_whitespace().count());
        }
        if bytes {
            cols.push(content.len());
        }
        // A single count is printed bare, like coreutils does for stdin.
        let mut row = if cols.len() == 1 && name.is_none() {
            cols[0].to_string()
        } else {
            cols.iter().map(|n| format!("{:>8}", n)).collect::<String>()
        };
        if let Some(n) = name {
            row.push(' ');
            row.push_str(n);
        }
        row.push('\n');
        row
    };
    if files.is_empty() {
        return (count(stdin, None), 0);
    }
    let mut output = String::new();
    for f in &files {
        match vfs.read_file(&resolve_path(f, cwd)) {
            Ok(data) => output.push_str(&count(&String::from_utf8_lossy(&data), Some(f))),
            Err(e) => return (format!("{}wc: {}\n", output, e), 1),
        }
    }
    (output, 0)
}

/// The text of the file arguments, concatenated, or stdin when there are none.
fn read_inputs(
    name: &str,
    files: &[String],
    vfs: &Vfs,
    cwd: &str,
    stdin: &str,
) -> Result<String, BuiltinResult> {
    if files.is_empty() || files.iter().all(|f| f == "-") {
        return Ok(stdin.to_string());
    }
    let mut text = String::new();
    for f in files {
        if f == "-" {
            text.push_str(stdin);
            continue;
        }
        match vfs.read_file(&resolve_path(f, cwd)) {
            Ok(data) => text.push_str(&String::from_utf8_lossy(&data)),
            Err(e) => return Err((format!("{}: {}\n", name, e), 1)),
        }
    }
    Ok(text)
}

fn join_lines(lines: &[String]) -> String {
    let mut out = lines.join("\n");
    if !lines.is_empty() {
        out.push('\n');
    }
    out
}

fn builtin_sort(args: &[String], vfs: &Vfs, cwd: &str, stdin: &str) -> BuiltinResult {
    let (mut reverse, mut numeric, mut unique) = (false, false, false);
    let mut files: Vec<String> = Vec::new();
    for arg in args {
        if arg.starts_with('-') && arg.len() > 1 {
            for c in arg[1..].chars() {
                match c {
                    'r' => reverse = true,
                    'n' => numeric = true,
                    'u' => unique = true,
                    _ => return (format!("sort: invalid option -- '{}'\n", c), 2),
                }
            }
        } else {
            files.push(arg.clone());
        }
    }
    let text = match read_inputs("sort", &files, vfs, cwd, stdin) {
        Ok(t) => t,
        Err(r) => return r,
    };
    let mut lines: Vec<String> = text.lines().map(String::from).collect();
    if numeric {
        let key = |l: &str| -> f64 {
            let t = l.trim_start();
            let end = t
                .find(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-'))
                .unwrap_or(t.len());
            t[..end].parse().unwrap_or(0.0)
        };
        lines.sort_by(|a, b| {
            key(a)
                .partial_cmp(&key(b))
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.cmp(b))
        });
    } else {
        lines.sort();
    }
    if reverse {
        lines.reverse();
    }
    if unique {
        lines.dedup();
    }
    (join_lines(&lines), 0)
}

fn builtin_uniq(args: &[String], vfs: &Vfs, cwd: &str, stdin: &str) -> BuiltinResult {
    let (mut counts, mut only_dups, mut only_uniq) = (false, false, false);
    let mut files: Vec<String> = Vec::new();
    for arg in args {
        match arg.as_str() {
            "-c" => counts = true,
            "-d" => only_dups = true,
            "-u" => only_uniq = true,
            a if a.starts_with('-') && a.len() > 1 => {
                return (format!("uniq: invalid option -- '{}'\n", &a[1..]), 1)
            }
            _ => files.push(arg.clone()),
        }
    }
    let text = match read_inputs("uniq", &files[..files.len().min(1)], vfs, cwd, stdin) {
        Ok(t) => t,
        Err(r) => return r,
    };
    let mut groups: Vec<(String, usize)> = Vec::new();
    for line in text.lines() {
        match groups.last_mut() {
            Some((prev, n)) if prev == line => *n += 1,
            _ => groups.push((line.to_string(), 1)),
        }
    }
    let lines: Vec<String> = groups
        .into_iter()
        .filter(|(_, n)| (!only_dups || *n > 1) && (!only_uniq || *n == 1))
        .map(|(l, n)| if counts { format!("{:>7} {}", n, l) } else { l })
        .collect();
    (join_lines(&lines), 0)
}

/// Parse a cut list such as `1,3-5,7-` into a predicate on 1-based positions.
fn parse_cut_list(list: &str) -> Option<Vec<(usize, usize)>> {
    let mut ranges = Vec::new();
    for part in list.split(',') {
        let (a, b) = match part.split_once('-') {
            Some((a, b)) => (
                if a.is_empty() { 1 } else { a.parse().ok()? },
                if b.is_empty() {
                    usize::MAX
                } else {
                    b.parse().ok()?
                },
            ),
            None => {
                let n = part.parse().ok()?;
                (n, n)
            }
        };
        if a == 0 || a > b {
            return None;
        }
        ranges.push((a, b));
    }
    Some(ranges)
}

fn builtin_cut(args: &[String], vfs: &Vfs, cwd: &str, stdin: &str) -> BuiltinResult {
    let mut delim = '\t';
    let mut fields: Option<Vec<(usize, usize)>> = None;
    let mut chars: Option<Vec<(usize, usize)>> = None;
    let mut files: Vec<String> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        // The value follows the flag directly (-d,) or as the next word (-d ,).
        let take = |i: &mut usize| -> Option<String> {
            if arg.len() > 2 {
                Some(arg[2..].to_string())
            } else {
                *i += 1;
                args.get(*i).cloned()
            }
        };
        if arg.starts_with("-d") {
            match take(&mut i) {
                Some(d) if d.chars().count() == 1 => delim = d.chars().next().unwrap(),
                _ => {
                    return (
                        "cut: the delimiter must be a single character\n".to_string(),
                        1,
                    )
                }
            }
        } else if arg.starts_with("-f") {
            fields = take(&mut i).and_then(|l| parse_cut_list(&l));
            if fields.is_none() {
                return ("cut: invalid field list\n".to_string(), 1);
            }
        } else if arg.starts_with("-c") || arg.starts_with("-b") {
            chars = take(&mut i).and_then(|l| parse_cut_list(&l));
            if chars.is_none() {
                return ("cut: invalid character list\n".to_string(), 1);
            }
        } else {
            files.push(arg.clone());
        }
        i += 1;
    }
    let pick = |ranges: &[(usize, usize)], n: usize| ranges.iter().any(|(a, b)| n >= *a && n <= *b);
    let text = match read_inputs("cut", &files, vfs, cwd, stdin) {
        Ok(t) => t,
        Err(r) => return r,
    };
    let mut lines = Vec::new();
    for line in text.lines() {
        if let Some(r) = &chars {
            lines.push(
                line.chars()
                    .enumerate()
                    .filter(|(i, _)| pick(r, i + 1))
                    .map(|(_, c)| c)
                    .collect(),
            );
        } else if let Some(r) = &fields {
            if !line.contains(delim) {
                lines.push(line.to_string());
                continue;
            }
            let parts: Vec<&str> = line
                .split(delim)
                .enumerate()
                .filter(|(i, _)| pick(r, i + 1))
                .map(|(_, p)| p)
                .collect();
            lines.push(parts.join(&delim.to_string()));
        } else {
            return (
                "cut: you must specify a list of bytes, characters, or fields\n".to_string(),
                1,
            );
        }
    }
    (join_lines(&lines), 0)
}

/// Expand a tr set: ranges (`a-z`) and the escapes \n, \t and \\.
fn expand_tr_set(set: &str) -> Vec<char> {
    let mut raw: Vec<char> = Vec::new();
    let mut it = set.chars().peekable();
    while let Some(c) = it.next() {
        if c == '\\' {
            match it.next() {
                Some('n') => raw.push('\n'),
                Some('t') => raw.push('\t'),
                Some(other) => raw.push(other),
                None => raw.push('\\'),
            }
        } else {
            raw.push(c);
        }
    }
    let mut out = Vec::new();
    let mut i = 0;
    while i < raw.len() {
        if i + 2 < raw.len() && raw[i + 1] == '-' && raw[i] <= raw[i + 2] {
            for c in raw[i]..=raw[i + 2] {
                out.push(c);
            }
            i += 3;
        } else {
            out.push(raw[i]);
            i += 1;
        }
    }
    out
}

fn builtin_tr(args: &[String], stdin: &str) -> BuiltinResult {
    let delete = args.first().map(|a| a == "-d").unwrap_or(false);
    let sets: Vec<&String> = args
        .iter()
        .filter(|a| !a.starts_with('-') || a.len() == 1)
        .collect();
    if delete {
        let Some(set) = sets.first() else {
            return ("tr: missing operand\n".to_string(), 1);
        };
        let set = expand_tr_set(set);
        return (stdin.chars().filter(|c| !set.contains(c)).collect(), 0);
    }
    if sets.len() < 2 {
        return ("tr: missing operand\n".to_string(), 1);
    }
    let from = expand_tr_set(sets[0]);
    let to = expand_tr_set(sets[1]);
    if to.is_empty() {
        return ("tr: the second set must not be empty\n".to_string(), 1);
    }
    let out = stdin
        .chars()
        .map(|c| match from.iter().position(|f| *f == c) {
            // A shorter second set repeats its last character, like GNU tr.
            Some(i) => *to.get(i).unwrap_or(to.last().unwrap()),
            None => c,
        })
        .collect();
    (out, 0)
}

fn builtin_basename(args: &[String]) -> BuiltinResult {
    let Some(path) = args.first() else {
        return ("basename: missing operand\n".to_string(), 1);
    };
    let trimmed = path.trim_end_matches('/');
    let mut base = if trimmed.is_empty() {
        "/"
    } else {
        trimmed.rsplit('/').next().unwrap_or(trimmed)
    }
    .to_string();
    if let Some(suffix) = args.get(1) {
        if base.len() > suffix.len() && base.ends_with(suffix.as_str()) {
            base.truncate(base.len() - suffix.len());
        }
    }
    (format!("{}\n", base), 0)
}

fn builtin_dirname(args: &[String]) -> BuiltinResult {
    let Some(path) = args.first() else {
        return ("dirname: missing operand\n".to_string(), 1);
    };
    let trimmed = path.trim_end_matches('/');
    let dir = match trimmed.rfind('/') {
        Some(0) => "/".to_string(),
        Some(i) => trimmed[..i].trim_end_matches('/').to_string(),
        None if trimmed.is_empty() && path.starts_with('/') => "/".to_string(),
        None => ".".to_string(),
    };
    (format!("{}\n", if dir.is_empty() { "/" } else { &dir }), 0)
}

fn builtin_seq(args: &[String]) -> BuiltinResult {
    let nums: Result<Vec<i64>, _> = args.iter().map(|a| a.parse::<i64>()).collect();
    let Ok(nums) = nums else {
        return (format!("seq: invalid argument: {}\n", args.join(" ")), 1);
    };
    let (first, step, last) = match nums.as_slice() {
        [last] => (1, 1, *last),
        [first, last] => (*first, 1, *last),
        [first, step, last] => (*first, *step, *last),
        _ => return ("seq: usage: seq [FIRST [INCREMENT]] LAST\n".to_string(), 1),
    };
    if step == 0 {
        return ("seq: the increment must not be zero\n".to_string(), 1);
    }
    let mut out = String::new();
    let mut n = first;
    let mut emitted = 0;
    while (step > 0 && n <= last) || (step < 0 && n >= last) {
        out.push_str(&n.to_string());
        out.push('\n');
        n += step;
        emitted += 1;
        if emitted >= 1_000_000 {
            break;
        }
    }
    (out, 0)
}

fn builtin_test(args: &[String]) -> BuiltinResult {
    // Very basic test/[ implementation
    let args: Vec<&str> = args
        .iter()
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
        vfs.write_file("/home/project/test.txt", b"hello\n".to_vec())
            .unwrap();

        let (out, code) = builtin_cat(&["test.txt".into()], &vfs, "/home/project", "");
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
            &Vfs::new(),
            "/",
            "hello world\nfoo bar\nhello again\n",
        );
        assert_eq!(code, 0);
        assert_eq!(out, "hello world\nhello again\n");
    }

    #[test]
    fn test_grep_no_match() {
        let (_, code) = builtin_grep(&["xyz".into()], &Vfs::new(), "/", "hello world\n");
        assert_eq!(code, 1);
    }

    #[test]
    fn test_head() {
        let input = (1..=20)
            .map(|i| format!("line {}", i))
            .collect::<Vec<_>>()
            .join("\n");
        let (out, code) = builtin_head(&["-n".into(), "3".into()], &Vfs::new(), "/", &input);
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

    fn run(name: &str, args: &[&str], vfs: &mut Vfs, stdin: &str) -> (String, i32) {
        let mut env = HashMap::new();
        let mut cwd = "/home/project".to_string();
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        run_builtin(name, &args, &mut env, &mut cwd, vfs, stdin)
    }

    #[test]
    fn test_ls_lists_file_arguments() {
        let (_, _, mut vfs) = make_ctx();
        vfs.write_file("/home/project/a.js", b"".to_vec()).unwrap();
        vfs.write_file("/home/project/b.js", b"".to_vec()).unwrap();
        assert_eq!(
            run("ls", &["a.js", "b.js"], &mut vfs, ""),
            ("a.js\nb.js\n".to_string(), 0)
        );
        assert_eq!(run("ls", &["nope.js"], &mut vfs, "").1, 1);
    }

    #[test]
    fn test_wc_flags() {
        let (_, _, mut vfs) = make_ctx();
        assert_eq!(
            run("wc", &["-l"], &mut vfs, "a b\nc\n"),
            ("2\n".to_string(), 0)
        );
        assert_eq!(
            run("wc", &["-w"], &mut vfs, "a b\nc\n"),
            ("3\n".to_string(), 0)
        );
        assert_eq!(
            run("wc", &[], &mut vfs, "a b\nc\n"),
            ("       2       3       6\n".to_string(), 0)
        );
        vfs.write_file("/home/project/f.txt", b"x\ny\n".to_vec())
            .unwrap();
        assert_eq!(
            run("wc", &["-l", "f.txt"], &mut vfs, ""),
            ("       2 f.txt\n".to_string(), 0)
        );
    }

    #[test]
    fn test_sort() {
        let (_, _, mut vfs) = make_ctx();
        assert_eq!(run("sort", &[], &mut vfs, "b\na\nc\na\n").0, "a\na\nb\nc\n");
        assert_eq!(run("sort", &["-r"], &mut vfs, "b\na\nc\n").0, "c\nb\na\n");
        assert_eq!(
            run("sort", &["-n"], &mut vfs, "10\n9\n100\n").0,
            "9\n10\n100\n"
        );
        assert_eq!(run("sort", &["-u"], &mut vfs, "b\na\nb\n").0, "a\nb\n");
    }

    #[test]
    fn test_uniq() {
        let (_, _, mut vfs) = make_ctx();
        assert_eq!(run("uniq", &[], &mut vfs, "a\na\nb\na\n").0, "a\nb\na\n");
        assert_eq!(
            run("uniq", &["-c"], &mut vfs, "a\na\nb\n").0,
            "      2 a\n      1 b\n"
        );
        assert_eq!(run("uniq", &["-d"], &mut vfs, "a\na\nb\n").0, "a\n");
    }

    #[test]
    fn test_cut() {
        let (_, _, mut vfs) = make_ctx();
        assert_eq!(
            run("cut", &["-d", ",", "-f", "2"], &mut vfs, "a,b,c\nd,e,f\n").0,
            "b\ne\n"
        );
        assert_eq!(
            run("cut", &["-d:", "-f1,3"], &mut vfs, "a:b:c\n").0,
            "a:c\n"
        );
        assert_eq!(run("cut", &["-c", "2-3"], &mut vfs, "abcd\n").0, "bc\n");
        assert_eq!(run("cut", &["-c1-"], &mut vfs, "abc\n").0, "abc\n");
    }

    #[test]
    fn test_tr() {
        let (_, _, mut vfs) = make_ctx();
        assert_eq!(run("tr", &["a-z", "A-Z"], &mut vfs, "hello\n").0, "HELLO\n");
        assert_eq!(run("tr", &["-d", "l"], &mut vfs, "hello").0, "heo");
        assert_eq!(run("tr", &[" ", "\\n"], &mut vfs, "a b").0, "a\nb");
    }

    #[test]
    fn test_basename_dirname_seq() {
        let (_, _, mut vfs) = make_ctx();
        assert_eq!(run("basename", &["/a/b/c.txt"], &mut vfs, "").0, "c.txt\n");
        assert_eq!(
            run("basename", &["/a/b/c.txt", ".txt"], &mut vfs, "").0,
            "c\n"
        );
        assert_eq!(run("dirname", &["/a/b/c.txt"], &mut vfs, "").0, "/a/b\n");
        assert_eq!(run("dirname", &["c.txt"], &mut vfs, "").0, ".\n");
        assert_eq!(run("dirname", &["/c"], &mut vfs, "").0, "/\n");
        assert_eq!(run("seq", &["3"], &mut vfs, "").0, "1\n2\n3\n");
        assert_eq!(run("seq", &["5", "-2", "1"], &mut vfs, "").0, "5\n3\n1\n");
    }

    #[test]
    fn test_grep_files_and_flags() {
        let (_, _, mut vfs) = make_ctx();
        vfs.write_file("/home/project/f.txt", b"pear\napple\nPear\nfig\n".to_vec())
            .unwrap();
        vfs.write_file("/home/project/g.txt", b"grape\n".to_vec())
            .unwrap();
        assert_eq!(
            run("grep", &["pear", "f.txt"], &mut vfs, ""),
            ("pear\n".to_string(), 0)
        );
        assert_eq!(
            run("grep", &["-c", "-i", "pear", "f.txt"], &mut vfs, "").0,
            "2\n"
        );
        assert_eq!(
            run("grep", &["-n", "fig", "f.txt"], &mut vfs, "").0,
            "4:fig\n"
        );
        assert_eq!(
            run("grep", &["-v", "-c", "p", "f.txt"], &mut vfs, "").0,
            "2\n"
        );
        assert_eq!(
            run("grep", &["^ap+le$", "f.txt"], &mut vfs, "").0,
            "apple\n"
        );
        assert_eq!(run("grep", &["-F", "a.p", "f.txt"], &mut vfs, "").1, 1);
        assert_eq!(
            run("grep", &["-l", "ape", "f.txt", "g.txt"], &mut vfs, "").0,
            "g.txt\n"
        );
        assert_eq!(
            run("grep", &["ap", "f.txt", "g.txt"], &mut vfs, "").0,
            "f.txt:apple\ng.txt:grape\n"
        );
        assert_eq!(
            run("grep", &["-q", "fig", "f.txt"], &mut vfs, ""),
            (String::new(), 0)
        );
        assert_eq!(run("grep", &["x", "missing.txt"], &mut vfs, "").1, 2);
        assert_eq!(run("grep", &["-w", "pea", "f.txt"], &mut vfs, "").1, 1);
    }
}
