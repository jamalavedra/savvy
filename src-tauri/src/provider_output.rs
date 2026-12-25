#[cfg(target_os = "macos")]
use std::io;
#[cfg(target_os = "macos")]
use std::os::unix::process::CommandExt;
use std::{
    io::{BufRead, Read},
    path::Path,
    process::Command,
};

pub const MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_LINE_BYTES: usize = 1024 * 1024;
const MAX_REASON_BYTES: usize = 16 * 1024;
pub const QUEUE_CAPACITY: usize = 8;

#[cfg(target_os = "macos")]
pub fn limit_files(command: &mut Command) {
    // SAFETY: the child hook calls libc directly with stack data, without allocation or locking.
    unsafe {
        command.pre_exec(|| {
            let limit = libc::rlimit {
                rlim_cur: MAX_OUTPUT_BYTES as libc::rlim_t,
                rlim_max: MAX_OUTPUT_BYTES as libc::rlim_t,
            };
            if libc::setrlimit(libc::RLIMIT_FSIZE, &limit) == 0 {
                Ok(())
            } else {
                Err(io::Error::last_os_error())
            }
        });
    }
}

// shortcut: Windows has no equivalent process file limit here; use a Job Object before enabling untrusted local CLI output at scale.
#[cfg(target_os = "windows")]
pub fn limit_files(_command: &mut Command) {}

pub fn read_file(path: &Path) -> Result<Vec<u8>, String> {
    let file = std::fs::File::open(path).map_err(|error| error.to_string())?;
    let mut bytes = Vec::new();
    file.take(MAX_OUTPUT_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() > MAX_OUTPUT_BYTES {
        return Err("Provider output exceeds 4 MiB".into());
    }
    Ok(bytes)
}

/// Queues Codex's messages for the request that waits for them. While `nobody_reads`, for
/// example after an interrupted answer, they are dropped instead of filling the queue.
pub fn forward_lines(
    reader: impl BufRead,
    sender: flume::Sender<String>,
    nobody_reads: impl Fn() -> bool,
) -> Result<(), String> {
    let mut reader = reader;
    loop {
        let mut bytes = Vec::new();
        let count = reader
            .by_ref()
            .take(MAX_LINE_BYTES as u64 + 1)
            .read_until(b'\n', &mut bytes)
            .map_err(|error| error.to_string())?;
        if count == 0 {
            return Ok(());
        }
        if count > MAX_LINE_BYTES {
            return Err("Codex message exceeds 1 MiB".into());
        }
        let line = String::from_utf8(bytes).map_err(|error| error.to_string())?;
        if nobody_reads() {
            continue;
        }
        let sent = sender.send_timeout(line, std::time::Duration::from_secs(1));
        // The request may have ended while its queue was full.
        if sent.is_err() && !nobody_reads() {
            return Err("Codex output queue exceeded its limit or closed".into());
        }
    }
}

/// The last error in what a tool writes to its error output. Reads to the end, because a tool
/// waits when nobody empties a full pipe.
pub async fn last_error(mut output: impl tokio::io::AsyncRead + Unpin) -> Option<String> {
    use tokio::io::AsyncReadExt;
    const LABEL: &str = "error: ";
    let mut tail = Vec::new();
    let mut chunk = [0; 4096];
    while let Ok(count @ 1..) = output.read(&mut chunk).await {
        tail.extend_from_slice(&chunk[..count]);
        tail.drain(..tail.len().saturating_sub(MAX_REASON_BYTES));
    }
    let text = String::from_utf8_lossy(&tail);
    let lines: Vec<&str> = text.lines().collect();
    let last = lines
        .iter()
        .rposition(|line| line.to_ascii_lowercase().starts_with(LABEL))?;
    let reason = lines[last..].join("\n").split_off(LABEL.len());
    supplier_sentence(&reason).or_else(|| reason.lines().next().map(str::to_owned))
}

/// For a refused request the reason is the supplier's JSON around the sentence to show.
pub fn supplier_sentence(reason: &str) -> Option<String> {
    let body = serde_json::Deserializer::from_str(reason)
        .into_iter::<serde_json::Value>()
        .next()?
        .ok()?;
    let sentence = body["detail"]
        .as_str()
        .or_else(|| body["error"]["message"].as_str())?;
    Some(sentence.to_owned())
}

pub fn account_bytes(total: &mut usize, next: usize) -> Result<(), String> {
    if next > MAX_OUTPUT_BYTES.saturating_sub(*total) {
        return Err("Codex response exceeds 4 MiB".into());
    }
    *total += next;
    Ok(())
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    #[test]
    fn provider_output_is_bounded_before_allocation_and_disk_growth() {
        let (sender, receiver) = flume::bounded(QUEUE_CAPACITY);
        forward_lines(io::Cursor::new(b"{}\n"), sender, || false).unwrap();
        assert_eq!(receiver.recv().unwrap(), "{}\n");
        let too_long = vec![b'x'; MAX_LINE_BYTES + 1];
        let too_many = "{}\n".repeat(QUEUE_CAPACITY + 1);
        for nobody_reads in [false, true] {
            let (sender, _) = flume::bounded(QUEUE_CAPACITY);
            assert!(forward_lines(io::Cursor::new(&too_long), sender, || nobody_reads).is_err());
            let (sender, queue) = flume::bounded(QUEUE_CAPACITY);
            let forwarded = forward_lines(io::Cursor::new(&too_many), sender, || nobody_reads);
            assert_eq!(forwarded.is_ok(), nobody_reads);
            assert_eq!(queue.is_empty(), nobody_reads);
        }
        let mut total = MAX_OUTPUT_BYTES - 1;
        account_bytes(&mut total, 1).unwrap();
        assert!(account_bytes(&mut total, 1).is_err());
        let path =
            std::env::temp_dir().join(format!("savvy-output-limit-{}", uuid::Uuid::new_v4()));
        let mut command = Command::new("/usr/bin/python3");
        command
            .args([
                "-c",
                "import os,sys; f=open(sys.argv[1],'wb',buffering=0); f.write(b'x'*(5*1024*1024)); f.write(b'x')",
            ])
            .arg(&path);
        command
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        limit_files(&mut command);
        assert!(!command.status().unwrap().success());
        assert!(std::fs::metadata(&path).unwrap().len() <= MAX_OUTPUT_BYTES as u64);
        std::fs::write(&path, vec![b'x'; MAX_OUTPUT_BYTES + 1]).unwrap();
        assert!(read_file(&path).is_err());
        for live in [false, true] {
            let mut command = Command::new("/usr/bin/python3");
            command.args(["-c", "import sys; sys.stdin.read(); f=open(sys.argv[1],'wb',buffering=0); f.write(b'x'*(5*1024*1024)); f.write(b'x')"]).arg(&path)
                .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
            let result = if live {
                let slot = std::sync::Mutex::new(None);
                let result = crate::run_claude_child(
                    command.into(),
                    "prompt",
                    &slot,
                    || true,
                    std::time::Duration::from_secs(3),
                );
                assert!(slot.lock().unwrap().is_none());
                result
            } else {
                crate::run_provider_process(
                    command,
                    "prompt",
                    "fixture",
                    std::time::Duration::from_secs(3),
                    None,
                )
                .map(|_| ())
            };
            assert!(result.is_err());
            assert!(std::fs::metadata(&path).unwrap().len() <= MAX_OUTPUT_BYTES as u64);
        }
        std::fs::remove_file(path).unwrap();
    }
}
