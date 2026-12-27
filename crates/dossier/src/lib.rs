use savvy_domain::{DocumentKind, EntityId, SourceDocument, SourceLocator};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{self, Read},
    path::{Component, Path, PathBuf},
};
use thiserror::Error;
use uuid::Uuid;
use walkdir::{DirEntry, WalkDir};

mod extract;
pub use extract::{
    extract_document, extract_verified, extraction_worker, ExtractedSection, ExtractionError,
};

const MAX_FILE_BYTES: u64 = 100 * 1024 * 1024;
const MAX_SCAN_BYTES: u64 = 256 * 1024 * 1024;
const MAX_DOCUMENTS: usize = 100;
const MAX_ENTRIES: usize = 2000;
const MAX_DEPTH: usize = 16;

#[derive(Debug, Error)]
pub enum DossierError {
    #[error("folder scan limit exceeded; select a smaller folder")]
    Limit,
    #[error("client folder is unavailable: {0}")]
    FolderUnavailable(PathBuf),
    #[error("document cannot be read: {path}: {source}")]
    Read {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("document is larger than 100 MiB: {0}")]
    TooLarge(PathBuf),
}

impl DossierError {
    /// Says in the user's words why `root` could not be scanned. A file is named by its path
    /// inside the folder, so the message never shows where the folder is.
    pub fn explain(&self, root: &Path) -> String {
        let unavailable = || "The folder is missing or cannot be opened.".to_owned();
        let (path, reason) = match self {
            Self::Limit => {
                return format!(
                    "The folder is too large or takes too long to read. \
                     Savvy reads up to {MAX_DOCUMENTS} documents and {} MB.",
                    MAX_SCAN_BYTES / 1024 / 1024
                )
            }
            Self::FolderUnavailable(_) => return unavailable(),
            Self::Read { path, .. } => (path, "could not be opened.".to_owned()),
            Self::TooLarge(path) => (
                path,
                format!("is larger than {} MB.", MAX_FILE_BYTES / 1024 / 1024),
            ),
        };
        let canonical_root = root.canonicalize().unwrap_or_else(|_| root.into());
        let inside = path.strip_prefix(canonical_root).unwrap_or(path);
        // The folder itself could not be listed.
        if inside.is_absolute() || inside.as_os_str().is_empty() {
            return unavailable();
        }
        format!("{} {reason}", inside.display())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScanReport {
    pub documents: Vec<SourceDocument>,
    /// Documents that `skip` left out. They exist, but were never opened.
    pub skipped: Vec<PathBuf>,
    pub ignored: Vec<PathBuf>,
}

/// Lists and hashes the documents in `root`. One that `skip` leaves out is only listed, so it
/// cannot fail the scan and does not count towards the limits on documents and bytes.
pub fn scan_folder(
    client_id: EntityId,
    root: &Path,
    skip: impl Fn(&Path) -> bool,
) -> Result<ScanReport, DossierError> {
    let canonical_root = root
        .canonicalize()
        .map_err(|_| DossierError::FolderUnavailable(root.to_path_buf()))?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    let mut remaining = MAX_SCAN_BYTES;
    let mut documents = Vec::new();
    let mut skipped = Vec::new();
    let mut ignored = Vec::new();

    for (index, entry) in WalkDir::new(&canonical_root)
        .follow_links(false)
        .into_iter()
        .filter_entry(is_visible_entry)
        .enumerate()
    {
        let entry = entry.map_err(|error| DossierError::Read {
            path: error.path().unwrap_or(root).to_path_buf(),
            source: io::Error::other(error),
        })?;
        if index >= MAX_ENTRIES
            || entry.depth() > MAX_DEPTH
            || std::time::Instant::now() >= deadline
        {
            return Err(DossierError::Limit);
        }
        if !entry.file_type().is_file() || entry.path_is_symlink() {
            continue;
        }
        let relative_path = match entry.path().strip_prefix(&canonical_root) {
            Ok(path) if safe_relative_path(path) => path.to_path_buf(),
            _ => {
                ignored.push(entry.path().to_path_buf());
                continue;
            }
        };
        let Some(kind) = document_kind(entry.path()) else {
            ignored.push(relative_path);
            continue;
        };
        if skip(&relative_path) {
            skipped.push(relative_path);
            continue;
        }
        let metadata = entry.metadata().map_err(|error| DossierError::Read {
            path: entry.path().to_path_buf(),
            source: io::Error::other(error),
        })?;
        if metadata.len() > MAX_FILE_BYTES {
            return Err(DossierError::TooLarge(relative_path));
        }
        if documents.len() >= MAX_DOCUMENTS || metadata.len() > remaining {
            return Err(DossierError::Limit);
        }
        let (content_hash, byte_size) = hash_file(entry.path(), &mut remaining, deadline)?;
        documents.push(SourceDocument {
            id: stable_id(&[
                client_id.as_bytes(),
                relative_path.to_string_lossy().as_bytes(),
                content_hash.as_bytes(),
            ]),
            client_id,
            relative_path,
            kind,
            content_hash,
            byte_size,
        });
    }
    documents.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
    Ok(ScanReport {
        documents,
        skipped,
        ignored,
    })
}

fn is_visible_entry(entry: &DirEntry) -> bool {
    if entry.depth() == 0 {
        return true;
    }
    let name = entry.file_name().as_encoded_bytes();
    // Office keeps a "~$" lock file beside a document while it is open.
    !name.starts_with(b".") && !name.starts_with(b"~$") && name != b"node_modules"
}

/// Document IDs and persisted paths are UTF-8, so non-UTF-8 names are ignored, not mangled.
fn safe_relative_path(path: &Path) -> bool {
    path.components()
        .all(|component| matches!(component, Component::Normal(name) if name.to_str().is_some()))
}

pub fn document_kind(path: &Path) -> Option<DocumentKind> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "pdf" => Some(DocumentKind::Pdf),
        "docx" => Some(DocumentKind::Docx),
        "pptx" => Some(DocumentKind::Pptx),
        "xlsx" => Some(DocumentKind::Xlsx),
        "csv" => Some(DocumentKind::Csv),
        "md" | "mdx" => Some(DocumentKind::Markdown),
        "txt" => Some(DocumentKind::Text),
        "epub" => Some(DocumentKind::Epub),
        _ => None,
    }
}

/// Open every path component through a no-follow directory descriptor.
#[cfg(unix)]
pub fn open_verified(path: &Path) -> io::Result<File> {
    use std::os::{
        fd::{AsRawFd, FromRawFd},
        unix::ffi::OsStrExt,
    };
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    // macOS exposes its system temp root through /var -> /private/var.
    #[cfg(target_os = "macos")]
    let absolute = absolute
        .strip_prefix("/var")
        .map(|p| Path::new("/private/var").join(p))
        .unwrap_or(absolute.clone());
    let parts: Vec<_> = absolute
        .components()
        .filter(|c| !matches!(c, Component::RootDir))
        .collect();
    let mut file = File::open("/")?;
    for (index, part) in parts.iter().enumerate() {
        let Component::Normal(name) = part else {
            return Err(io::Error::other("invalid document path"));
        };
        let name = std::ffi::CString::new(name.as_bytes()).map_err(io::Error::other)?;
        let flags = libc::O_RDONLY
            | libc::O_NOFOLLOW
            | libc::O_CLOEXEC
            | libc::O_NONBLOCK
            | if index + 1 < parts.len() {
                libc::O_DIRECTORY
            } else {
                0
            };
        // Each lookup is relative to the already-open parent, never a re-resolved path.
        let descriptor = unsafe { libc::openat(file.as_raw_fd(), name.as_ptr(), flags) };
        if descriptor < 0 {
            return Err(io::Error::last_os_error());
        }
        file = unsafe { File::from_raw_fd(descriptor) };
    }
    if !file.metadata()?.is_file() {
        return Err(io::Error::other("document must be a regular file"));
    }
    Ok(file)
}
#[cfg(windows)]
pub fn open_verified(path: &Path) -> io::Result<File> {
    use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{GetFinalPathNameByHandleW, GetLongPathNameW};

    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    let mut component_path = PathBuf::new();
    for component in absolute.components() {
        if matches!(component, Component::ParentDir | Component::CurDir) {
            return Err(io::Error::other("invalid document path"));
        }
        component_path.push(component);
        // A reparse point is not always a link: Data Deduplication and cloud drives mark their
        // files too. `is_symlink` is true only for marks that stand for another path, such as
        // symbolic links, junctions and mount points.
        if matches!(component, Component::Normal(_))
            && std::fs::symlink_metadata(&component_path)?
                .file_type()
                .is_symlink()
        {
            return Err(io::Error::other("document path contains a link"));
        }
    }
    // FILE_FLAG_OPEN_REPARSE_POINT would read the stub of a deduplicated file, not its text. If a
    // link replaces a part of the path after the check, the final path below differs.
    let file = File::open(&absolute)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::other("document must be a regular file"));
    }
    let mut resolved = [0_u16; 32_768];
    let length = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            resolved.as_mut_ptr(),
            resolved.len() as u32,
            0,
        )
    } as usize;
    if length == 0 {
        return Err(io::Error::last_os_error());
    }
    if length >= resolved.len() {
        return Err(io::Error::other("document path is too long"));
    }
    let resolved = std::ffi::OsString::from_wide(&resolved[..length]);
    let expected = absolute.to_string_lossy();
    let expected = if expected.starts_with(r"\\?\") {
        expected.to_string()
    } else if let Some(unc) = expected.strip_prefix(r"\\") {
        format!(r"\\?\UNC\{unc}")
    } else {
        format!(r"\\?\{expected}")
    };
    // Windows temp paths can use 8.3 aliases; expand those without following reparse points.
    let input: Vec<u16> = expected.encode_utf16().chain(std::iter::once(0)).collect();
    let mut long = [0_u16; 32_768];
    let long_length =
        unsafe { GetLongPathNameW(input.as_ptr(), long.as_mut_ptr(), long.len() as u32) } as usize;
    if long_length == 0 {
        return Err(io::Error::last_os_error());
    }
    if long_length >= long.len() {
        return Err(io::Error::other("document path is too long"));
    }
    let expected = std::ffi::OsString::from_wide(&long[..long_length]);
    if resolved.to_string_lossy().to_lowercase() != expected.to_string_lossy().to_lowercase() {
        return Err(io::Error::other("document path changed during opening"));
    }
    Ok(file)
}

#[cfg(not(any(unix, windows)))]
pub fn open_verified(_path: &Path) -> io::Result<File> {
    Err(io::Error::other(
        "verified document opening requires a supported platform",
    ))
}

fn hash_file(
    path: &Path,
    remaining: &mut u64,
    deadline: std::time::Instant,
) -> Result<(String, u64), DossierError> {
    let mut file = open_verified(path).map_err(|source| DossierError::Read {
        path: path.to_path_buf(),
        source,
    })?;
    let mut hasher = Sha256::new();
    let mut total = 0;
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|source| DossierError::Read {
                path: path.to_path_buf(),
                source,
            })?;
        if read == 0 {
            break;
        }
        if std::time::Instant::now() >= deadline || read as u64 > *remaining {
            return Err(DossierError::Limit);
        }
        *remaining -= read as u64;
        total += read as u64;
        if total > MAX_FILE_BYTES {
            return Err(DossierError::TooLarge(path.into()));
        }
        hasher.update(&buffer[..read]);
    }
    Ok((hex::encode(hasher.finalize()), total))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextChunk {
    pub id: EntityId,
    pub text: String,
    pub locator: SourceLocator,
}

/// How many bytes the words of a chunk may take on average, each with its space. English needs 7
/// and Korean 12. Tamil would need 30, and in Chinese, which has no spaces, a paragraph is one
/// word, so a limit on words alone lets a chunk hold a whole contract.
const WORD_BYTES: usize = 13;
/// Text that goes on for longer than this without a space counts as several words.
const LONG_WORD_BYTES: usize = 120;

/// Cuts text into chunks of up to `size` words, which take up to `size * WORD_BYTES` bytes. Each
/// chunk repeats the end of the one before: up to `overlap` words, limited in the same way.
pub fn chunk_text(
    document_id: EntityId,
    text: &str,
    locator: SourceLocator,
    size: usize,
    overlap: usize,
) -> Vec<TextChunk> {
    assert!(size > 0, "chunk size must be non-zero");
    assert!(overlap < size, "overlap must be smaller than chunk size");
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() {
        return Vec::new();
    }
    let locator_json = serde_json::to_vec(&locator).expect("source locator serializes");
    let bounds = word_bounds(&text);
    let fits = |from: usize, to: usize, words: usize| {
        to - from <= words && bounds[to] - bounds[from] <= words * WORD_BYTES
    };

    let last = bounds.len() - 1;
    let mut chunks = Vec::new();
    let mut start = 0;
    loop {
        let mut end = start + 1;
        while end < last && fits(start, end + 1, size) {
            end += 1;
        }
        let chunk = text[bounds[start]..bounds[end]].trim_end();
        chunks.push(TextChunk {
            id: stable_id(&[document_id.as_bytes(), &locator_json, chunk.as_bytes()]),
            text: chunk.to_owned(),
            locator: locator.clone(),
        });
        if end == last {
            return chunks;
        }
        let earliest = start + 1;
        start = end;
        while start > earliest && fits(start - 1, end, overlap) {
            start -= 1;
        }
    }
}

/// Where each word of `text` starts, and where the last one ends. A space belongs to the word
/// before it.
fn word_bounds(text: &str) -> Vec<usize> {
    let mut bounds = vec![0];
    let mut start = 0;
    for (index, _) in text.char_indices().skip(1) {
        if text[..index].ends_with(' ') || index - start >= LONG_WORD_BYTES {
            bounds.push(index);
            start = index;
        }
    }
    bounds.push(text.len());
    bounds
}

fn stable_id(parts: &[&[u8]]) -> Uuid {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update((part.len() as u64).to_le_bytes());
        hasher.update(part);
    }
    let digest = hasher.finalize();
    let mut bytes = [0_u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Uuid::from_bytes(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn scans_only_supported_visible_documents() {
        let root = tempfile::tempdir().expect("temp directory");
        fs::write(root.path().join("brief.md"), "margin and timeline").expect("write markdown");
        fs::write(root.path().join("ignore.exe"), "no").expect("write ignored");
        fs::write(root.path().join(".secret.txt"), "no").expect("write hidden");
        fs::write(root.path().join("~$brief.docx"), "no").expect("write lock file");

        let report = scan_folder(Uuid::new_v4(), root.path(), |_| false).expect("scan dossier");
        assert_eq!(report.documents.len(), 1);
        assert_eq!(report.documents[0].relative_path, PathBuf::from("brief.md"));
        assert_eq!(report.ignored, vec![PathBuf::from("ignore.exe")]);
    }

    #[cfg(unix)]
    #[test]
    fn non_utf8_paths_are_ignored_instead_of_lossily_identified() {
        use std::{ffi::OsStr, os::unix::ffi::OsStrExt};
        assert!(safe_relative_path(Path::new("notes/brief.md")));
        assert!(!safe_relative_path(Path::new(OsStr::from_bytes(
            b"a\xff.md"
        ))));
        assert!(!safe_relative_path(Path::new(OsStr::from_bytes(
            b".p\xff/notes.md"
        ))));
    }

    #[test]
    fn folder_limits_fail_instead_of_returning_a_partial_scan() {
        let root = tempfile::tempdir().unwrap();
        for index in 0..=MAX_DOCUMENTS {
            fs::write(root.path().join(format!("{index}.txt")), "text").unwrap();
        }
        assert!(matches!(
            scan_folder(Uuid::nil(), root.path(), |_| false),
            Err(DossierError::Limit)
        ));
        let nested = tempfile::tempdir().unwrap();
        let mut path = nested.path().to_path_buf();
        for _ in 0..=MAX_DEPTH {
            path.push("nested");
        }
        fs::create_dir_all(&path).unwrap();
        assert!(matches!(
            scan_folder(Uuid::nil(), nested.path(), |_| false),
            Err(DossierError::Limit)
        ));
    }

    #[test]
    fn an_oversized_file_is_named_by_its_path_inside_the_folder() {
        let root = tempfile::tempdir().unwrap();
        let file = Path::new("Decks").join("recording.pdf");
        fs::create_dir(root.path().join("Decks")).unwrap();
        let oversized = File::create(root.path().join(&file)).unwrap();
        oversized.set_len(MAX_FILE_BYTES + 1).unwrap();
        let error = scan_folder(Uuid::nil(), root.path(), |_| false).unwrap_err();
        assert_eq!(
            error.explain(root.path()),
            format!("{} is larger than 100 MB.", file.display())
        );
    }

    #[test]
    fn a_skipped_document_is_listed_but_neither_opened_nor_counted() {
        let root = tempfile::tempdir().unwrap();
        for index in 0..MAX_DOCUMENTS {
            fs::write(root.path().join(format!("{index}.txt")), "text").unwrap();
        }
        // Too large, and one document too many.
        let recording = Path::new("recording.pdf");
        let oversized = File::create(root.path().join(recording)).unwrap();
        oversized.set_len(MAX_FILE_BYTES + 1).unwrap();
        let report = scan_folder(Uuid::nil(), root.path(), |path| path == recording).unwrap();
        assert_eq!(report.documents.len(), MAX_DOCUMENTS);
        assert_eq!(report.skipped, [recording]);
        assert!(report.ignored.is_empty());
    }

    #[test]
    fn chunks_with_stable_overlap() {
        let chunks = chunk_text(
            Uuid::nil(),
            "one two three four five six seven",
            SourceLocator::document("notes"),
            4,
            1,
        );
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[0].text, "one two three four");
        assert_eq!(chunks[1].text, "four five six seven");
    }

    #[test]
    fn chunks_count_words_where_words_are_short() {
        let words = (0..700)
            .map(|number| format!("word{number}"))
            .collect::<Vec<_>>();
        let locator = SourceLocator::document("notes");
        let chunks = chunk_text(Uuid::nil(), &words.join("\n"), locator, 300, 40);
        let expected = [0..300, 260..560, 520..700].map(|range| words[range].join(" "));
        assert_eq!(chunks.len(), expected.len());
        for (chunk, expected) in chunks.iter().zip(expected) {
            assert_eq!(chunk.text, expected);
        }
    }

    #[test]
    fn chunks_stay_small_where_words_are_long_or_have_no_spaces() {
        let japanese = |number: usize| format!("第{number}項の検収期間は、納品後十日間とする。");
        let tamil = |number: usize| format!("ஒப்பந்தத்தின்படி{number}");
        for (sentence, separator) in [
            (&japanese as &dyn Fn(usize) -> String, ""),
            (&japanese, "\n"),
            (&tamil, " "),
        ] {
            let sentences = (0..700).map(sentence).collect::<Vec<_>>();
            let locator = SourceLocator::document("notes");
            let chunks = chunk_text(Uuid::nil(), &sentences.join(separator), locator, 300, 40);
            let largest = chunks.iter().map(|chunk| chunk.text.len()).max();
            assert!(largest <= Some(300 * WORD_BYTES), "{largest:?}");
            // A sentence that a cut goes through is whole in the next chunk.
            for sentence in sentences {
                assert!(
                    chunks.iter().any(|chunk| chunk.text.contains(&sentence)),
                    "{sentence}"
                );
            }
        }
    }

    #[test]
    fn a_chunk_never_starts_where_the_one_before_did() {
        // The long word does not fit beside the short one, and the short one fits the overlap.
        let text = format!("one {}", "x".repeat(60));
        let chunks = chunk_text(Uuid::nil(), &text, SourceLocator::document("notes"), 4, 1);
        let texts = chunks.iter().map(|chunk| chunk.text.as_str());
        assert_eq!(texts.collect::<Vec<_>>(), ["one", &"x".repeat(60)]);
    }

    #[test]
    fn text_without_words_has_no_chunks() {
        for text in ["", " \n\t"] {
            let locator = SourceLocator::document("notes");
            assert_eq!(chunk_text(Uuid::nil(), text, locator, 300, 40), []);
        }
    }

    #[test]
    fn source_identifiers_are_stable() {
        let root = tempfile::tempdir().expect("temp directory");
        fs::write(root.path().join("notes.md"), "same source").expect("write markdown");
        let scope = Uuid::new_v4();
        let first = scan_folder(scope, root.path(), |_| false).expect("first scan");
        let second = scan_folder(scope, root.path(), |_| false).expect("second scan");
        assert_eq!(first.documents[0].id, second.documents[0].id);

        let locator = SourceLocator::document("notes");
        let first = chunk_text(first.documents[0].id, "same words", locator.clone(), 10, 1);
        let second = chunk_text(second.documents[0].id, "same words", locator, 10, 1);
        assert_eq!(first[0].id, second[0].id);
    }
}

#[cfg(all(test, unix))]
mod security_tests {
    use super::*;
    #[test]
    fn unreadable_subtree_fails_the_whole_scan() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let blocked = root.path().join("blocked");
        std::fs::create_dir(&blocked).unwrap();
        std::fs::write(root.path().join("good.md"), "complete").unwrap();
        std::fs::set_permissions(&blocked, std::fs::Permissions::from_mode(0o0)).unwrap();
        let result = scan_folder(Uuid::nil(), root.path(), |_| false);
        std::fs::set_permissions(&blocked, std::fs::Permissions::from_mode(0o700)).unwrap();
        // Root can bypass permission bits; ordinary desktop users cannot.
        if unsafe { libc::geteuid() } != 0 {
            assert!(matches!(result, Err(DossierError::Read { .. })));
        }
    }

    #[test]
    fn a_locked_file_is_named_without_showing_where_the_folder_is() {
        use std::{fs, os::unix::fs::PermissionsExt};
        // Root can bypass permission bits; ordinary desktop users cannot.
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        for (locked, expected) in [
            ("Notes/plan.md", "Notes/plan.md could not be opened."),
            ("Notes", "Notes could not be opened."),
            ("", "The folder is missing or cannot be opened."),
        ] {
            let root = tempfile::tempdir().unwrap();
            fs::create_dir(root.path().join("Notes")).unwrap();
            fs::write(root.path().join("Notes/plan.md"), "text").unwrap();
            let locked = root.path().join(locked);
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o0)).unwrap();
            let error = scan_folder(Uuid::nil(), root.path(), |_| false).unwrap_err();
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o700)).unwrap();
            assert_eq!(error.explain(root.path()), expected);
        }
    }

    #[test]
    fn rejects_symlinks_and_document_replacement() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("notes.md");
        std::fs::write(&path, "original").unwrap();
        let scanned = scan_folder(Uuid::nil(), root.path(), |_| false).unwrap();
        std::fs::write(&path, "replacement").unwrap();
        assert!(extract_verified(
            &path,
            DocumentKind::Markdown,
            Some(&scanned.documents[0].content_hash)
        )
        .is_err());
        let alias = root.path().join("alias.md");
        std::os::unix::fs::symlink(&path, &alias).unwrap();
        assert!(open_verified(&alias).is_err());
        let directory_alias = root.path().join("linked");
        std::os::unix::fs::symlink(root.path(), &directory_alias).unwrap();
        assert!(open_verified(&directory_alias.join("notes.md")).is_err());
    }
}

#[cfg(all(test, windows))]
mod windows_security_tests {
    use super::*;

    #[test]
    fn verifies_regular_files_and_rejects_path_redirection() {
        use std::os::windows::ffi::{OsStrExt, OsStringExt};
        use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;

        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("notes.md");
        std::fs::write(&source, "source").unwrap();
        assert!(open_verified(&source).is_ok());
        let input: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
        let mut short = [0_u16; 32_768];
        let length =
            unsafe { GetShortPathNameW(input.as_ptr(), short.as_mut_ptr(), short.len() as u32) }
                as usize;
        if length > 0 && length < short.len() {
            let short_path = PathBuf::from(std::ffi::OsString::from_wide(&short[..length]));
            assert!(open_verified(&short_path).is_ok());
        }
        assert!(open_verified(&root.path().join("..\\notes.md")).is_err());
        let alias = root.path().join("alias.md");
        if std::os::windows::fs::symlink_file(&source, &alias).is_ok() {
            assert!(open_verified(&alias).is_err());
        }
    }

    #[test]
    fn a_junction_does_not_lead_out_of_the_folder() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("private.md"), "private").unwrap();
        let junction = root.path().join("linked");
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&junction)
            .arg(outside.path())
            .output()
            .unwrap();
        assert!(made.status.success(), "{made:?}");
        assert!(open_verified(&junction.join("private.md")).is_err());
        let report = scan_folder(Uuid::nil(), root.path(), |_| false).unwrap();
        assert!(report.documents.is_empty());
    }

    /// Turns a folder and its document into cloud files, as OneDrive does. Windows hides their
    /// marks from most programs, so this thread asks to see them.
    #[test]
    fn a_marked_document_that_is_not_a_link_is_read() {
        use std::{
            fs::OpenOptions,
            os::windows::{
                ffi::OsStrExt,
                fs::{MetadataExt, OpenOptionsExt},
                io::AsRawHandle,
            },
            ptr::{null, null_mut},
        };
        use windows_sys::{
            core::w,
            Wdk::Storage::FileSystem::RtlSetThreadPlaceholderCompatibilityMode,
            Win32::Storage::{
                CloudFilters::{
                    CfConvertToPlaceholder, CfRegisterSyncRoot, CfUnregisterSyncRoot,
                    CF_CONVERT_FLAG_MARK_IN_SYNC, CF_HYDRATION_POLICY, CF_HYDRATION_POLICY_FULL,
                    CF_POPULATION_POLICY, CF_POPULATION_POLICY_ALWAYS_FULL, CF_REGISTER_FLAG_NONE,
                    CF_SYNC_POLICIES, CF_SYNC_REGISTRATION,
                },
                FileSystem::{FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS},
            },
        };

        const PHCM_EXPOSE_PLACEHOLDERS: i8 = 2;
        let drive = tempfile::tempdir().unwrap();
        let folder = drive.path().join("Client");
        let document = folder.join("notes.md");
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(&document, "source").unwrap();
        let path = drive.path().as_os_str().encode_wide();
        let path: Vec<u16> = path.chain(Some(0)).collect();
        let registration = CF_SYNC_REGISTRATION {
            StructSize: size_of::<CF_SYNC_REGISTRATION>() as u32,
            ProviderName: w!("Savvy test"),
            ProviderVersion: w!("1"),
            ..Default::default()
        };
        let policies = CF_SYNC_POLICIES {
            StructSize: size_of::<CF_SYNC_POLICIES>() as u32,
            Hydration: CF_HYDRATION_POLICY {
                Primary: CF_HYDRATION_POLICY_FULL,
                ..Default::default()
            },
            Population: CF_POPULATION_POLICY {
                Primary: CF_POPULATION_POLICY_ALWAYS_FULL,
                ..Default::default()
            },
            ..Default::default()
        };
        let registered = unsafe {
            CfRegisterSyncRoot(
                path.as_ptr(),
                &registration,
                &policies,
                CF_REGISTER_FLAG_NONE,
            )
        };
        assert_eq!(registered, 0, "{registered:#x}");
        for path in [&folder, &document] {
            let file = OpenOptions::new()
                .write(true)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(path)
                .unwrap();
            let converted = unsafe {
                CfConvertToPlaceholder(
                    file.as_raw_handle(),
                    null(),
                    0,
                    CF_CONVERT_FLAG_MARK_IN_SYNC,
                    null_mut(),
                    null_mut(),
                )
            };
            assert_eq!(converted, 0, "{converted:#x}");
        }

        let mode = unsafe { RtlSetThreadPlaceholderCompatibilityMode(PHCM_EXPOSE_PLACEHOLDERS) };
        let marked = [&folder, &document].map(|path| {
            let attributes = std::fs::symlink_metadata(path).unwrap().file_attributes();
            attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        });
        let text = open_verified(&document).and_then(io::read_to_string);
        let report = scan_folder(Uuid::nil(), &folder, |_| false);
        unsafe {
            RtlSetThreadPlaceholderCompatibilityMode(mode);
            CfUnregisterSyncRoot(path.as_ptr());
        }
        assert_eq!(marked, [true, true]);
        assert_eq!(text.unwrap(), "source");
        assert_eq!(report.unwrap().documents.len(), 1);
    }
}
