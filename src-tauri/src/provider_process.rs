use std::{
    path::{Path, PathBuf},
    process::{Child, Command},
};

#[cfg(target_os = "macos")]
pub fn find(name: &str) -> Result<PathBuf, String> {
    if !["codex", "claude"].contains(&name) {
        return Err("unsupported recommendation provider".into());
    }
    let home = std::env::var_os("HOME").map(PathBuf::from);
    if let Some(home) = &home {
        let official = home.join(".local/bin").join(name);
        if official.is_file() {
            return Ok(official);
        }
    }
    let output = Command::new("/bin/zsh")
        .args(["-lc", &format!("command -v {name}")])
        .output()
        .map_err(|error| format!("could not locate {name}: {error}"))?;
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .rev()
        .map(str::trim)
        .map(PathBuf::from)
        .find(|path| path.is_file())
        .or_else(|| newest_in_nvm(&home?, name))
        .ok_or_else(|| format!("{name} is not installed or not on PATH"))
}

/// nvm puts its folder on PATH in .zshrc, which the shell above doesn't read. Reading that file too
/// would run whatever else is in it, before every meeting for a tool that isn't installed.
#[cfg(target_os = "macos")]
fn newest_in_nvm(home: &Path, name: &str) -> Option<PathBuf> {
    let mut newest: Option<(Vec<u32>, PathBuf)> = None;
    for version in std::fs::read_dir(home.join(".nvm/versions/node"))
        .ok()?
        .flatten()
    {
        let tool = version.path().join("bin").join(name);
        let folder = version.file_name().to_string_lossy().into_owned();
        let numbers = folder.trim_start_matches('v').split('.');
        let version = numbers.map_while(|number| number.parse().ok()).collect();
        if tool.is_file() && newest.as_ref().is_none_or(|(other, _)| *other < version) {
            newest = Some((version, tool));
        }
    }
    newest.map(|(_, tool)| tool)
}

#[cfg(target_os = "windows")]
pub fn find(name: &str) -> Result<PathBuf, String> {
    let mut directories = Vec::new();
    if let Some(home) = std::env::var_os("USERPROFILE") {
        directories.push(PathBuf::from(home).join(".local/bin"));
    }
    directories.extend(path_directories());
    if let Some(roaming) = std::env::var_os("APPDATA") {
        directories.push(PathBuf::from(roaming).join("npm"));
    }
    find_windows(name, &directories)
        .ok_or_else(|| format!("{name} is not installed for Windows or not on PATH. Install the Windows CLI and reopen Savvy."))
}

#[cfg(any(target_os = "windows", test))]
fn find_windows(name: &str, directories: &[PathBuf]) -> Option<PathBuf> {
    let npm_installs: &[&str] = match name {
        "codex" => &["node_modules/@openai/codex/bin/codex.js"],
        // The package holds the program itself since 2.1.113, and a script before that.
        "claude" => &[
            "node_modules/@anthropic-ai/claude-code/bin/claude.exe",
            "node_modules/@anthropic-ai/claude-code/cli.js",
        ],
        _ => return None,
    };
    let native = format!("{name}.exe");
    directories
        .iter()
        .flat_map(|directory| {
            std::iter::once(native.as_str())
                .chain(npm_installs.iter().copied())
                .map(|file| directory.join(file))
        })
        .find(|path| path.is_file())
}

#[cfg(target_os = "windows")]
fn path_directories() -> Vec<PathBuf> {
    std::env::var_os("PATH")
        .map(|paths| std::env::split_paths(&paths).collect())
        .unwrap_or_default()
}

pub fn command(binary: impl AsRef<Path>) -> Result<Command, String> {
    let binary = binary.as_ref();
    #[cfg(target_os = "macos")]
    let command = {
        // npm installs Codex as a script for Node, which an app opened from the Finder doesn't have
        // on its PATH. npm links both programs into one folder.
        let is_script = binary
            .canonicalize()
            .is_ok_and(|file| file.extension().is_some_and(|extension| extension == "js"));
        let node = binary.with_file_name("node");
        if is_script && node.is_file() {
            let mut command = Command::new(node);
            command.arg(binary);
            command
        } else {
            Command::new(binary)
        }
    };
    #[cfg(target_os = "windows")]
    let command = {
        use std::os::windows::process::CommandExt;
        use windows::Win32::System::Threading::CREATE_NO_WINDOW;
        let mut command = if binary
            .extension()
            .is_some_and(|extension| extension == "js")
        {
            let node = binary
                .ancestors()
                .skip(1)
                .map(|directory| directory.join("node.exe"))
                .chain(
                    path_directories()
                        .into_iter()
                        .map(|directory| directory.join("node.exe")),
                )
                .find(|path| path.is_file())
                .ok_or("Node.js is required for the npm-installed recommendation CLI. Install Node.js and reopen Savvy.")?;
            let mut command = Command::new(node);
            // Bypass .cmd/.ps1 wrappers: prompts and schemas never pass through a shell.
            command.arg(binary);
            command
        } else {
            Command::new(binary)
        };
        command.creation_flags(CREATE_NO_WINDOW.0);
        command
    };
    Ok(command)
}

pub fn terminate(child: &mut Child) {
    #[cfg(target_os = "windows")]
    if let Ok(Some(_)) = child.try_wait() {
        return;
    }
    #[cfg(target_os = "windows")]
    if let Some(system_root) = std::env::var_os("SystemRoot") {
        // npm entrypoints can spawn native children. Stop the whole tree before
        // closing its pipes, otherwise a cancelled request can keep running.
        if let Ok(mut command) = command(PathBuf::from(system_root).join("System32/taskkill.exe")) {
            let _ = command
                .args(["/PID", &child.id().to_string(), "/T", "/F"])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status();
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "windows")]
    #[test]
    fn npm_arguments_round_trip_without_cmd_expansion() {
        let directory =
            std::env::temp_dir().join(format!("savvy arguments {}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&directory).unwrap();
        let script = directory.join("arguments.js");
        std::fs::write(
            &script,
            "process.stdout.write(JSON.stringify(process.argv.slice(2)))",
        )
        .unwrap();
        let arguments = [
            r#"{"text":"quotes, spaces & | < > ^ %PATH% !"}"#,
            "",
            "C:\\folder with spaces\\",
        ];
        let output = command(&script).unwrap().args(arguments).output().unwrap();
        assert!(output.status.success());
        assert_eq!(
            serde_json::from_slice::<Vec<String>>(&output.stdout).unwrap(),
            arguments
        );
        std::fs::write(&script, "setInterval(() => {}, 1000)").unwrap();
        let mut child = command(&script).unwrap().spawn().unwrap();
        terminate(&mut child);
        assert!(child.try_wait().unwrap().is_some());
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn windows_discovery_supports_native_and_npm_installs_without_shell_wrappers() {
        let directory =
            std::env::temp_dir().join(format!("savvy provider test {}", uuid::Uuid::new_v4()));
        let entry = directory.join("node_modules/@openai/codex/bin/codex.js");
        std::fs::create_dir_all(entry.parent().unwrap()).unwrap();
        std::fs::write(&entry, "").unwrap();
        let directories = [directory.clone()];
        assert_eq!(find_windows("codex", &directories), Some(entry));
        let native = directory.join("codex.exe");
        std::fs::write(&native, "").unwrap();
        assert_eq!(find_windows("codex", &directories), Some(native));
        std::fs::write(directory.join("claude.cmd"), "must not execute").unwrap();
        assert_eq!(find_windows("claude", &directories), None);
        // Where npm puts Claude Code before and since version 2.1.113.
        for file in ["cli.js", "bin/claude.exe"] {
            let package = "node_modules/@anthropic-ai/claude-code";
            let program = directory.join(package).join(file);
            std::fs::create_dir_all(program.parent().unwrap()).unwrap();
            std::fs::write(&program, "").unwrap();
            assert_eq!(find_windows("claude", &directories), Some(program));
        }
        assert_eq!(find_windows("../codex", &directories), None);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn tools_from_npm_are_found_in_nvm_and_started_with_its_node() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let home = std::env::temp_dir().join(format!("savvy-nvm-{}", uuid::Uuid::new_v4()));
        let versions = home.join(".nvm/versions/node");
        assert_eq!(newest_in_nvm(&home, "codex"), None);
        for version in ["v9.11.2", "v22.13.1", "v24.0.0"] {
            std::fs::create_dir_all(versions.join(version).join("bin")).unwrap();
        }
        let script = versions.join("v22.13.1/lib/node_modules/@openai/codex/bin/codex.js");
        std::fs::create_dir_all(script.parent().unwrap()).unwrap();
        std::fs::write(&script, "").unwrap();
        for version in ["v9.11.2", "v22.13.1"] {
            symlink(&script, versions.join(version).join("bin/codex")).unwrap();
        }
        let codex = versions.join("v22.13.1/bin/codex");
        assert_eq!(newest_in_nvm(&home, "codex"), Some(codex.clone()));
        assert_eq!(newest_in_nvm(&home, "claude"), None);

        let node = codex.with_file_name("node");
        std::fs::write(&node, "#!/bin/sh\necho \"$@\"\n").unwrap();
        std::fs::set_permissions(&node, std::fs::Permissions::from_mode(0o700)).unwrap();
        let output = command(&codex).unwrap().arg("--version").output().unwrap();
        let started = String::from_utf8(output.stdout).unwrap();
        assert_eq!(started, format!("{} --version\n", codex.display()));
        assert_eq!(command(&node).unwrap().get_program(), node.as_os_str());
        std::fs::remove_dir_all(home).unwrap();
    }
}
