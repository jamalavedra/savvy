use calamine::{Data, Reader, Xlsx, XlsxError};
use quick_xml::{escape::resolve_html5_entity, events::Event, name::QName, Reader as XmlReader};
use savvy_domain::{DocumentKind, SourceLocator};
use std::{
    fs::{self, File},
    io::{Cursor, Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
};
use thiserror::Error;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ExtractedSection {
    pub text: String,
    pub locator: SourceLocator,
}

#[derive(Debug, Error)]
pub enum ExtractionError {
    #[error("document extraction limit exceeded: {0}")]
    Limit(PathBuf),
    #[error("could not read {path}: {message}")]
    Read { path: PathBuf, message: String },
    #[error("document is encrypted or malformed: {0}")]
    Malformed(PathBuf),
    #[error("document contains no extractable text: {0}")]
    Empty(PathBuf),
    #[error("text is not UTF-8: {0}")]
    NotUtf8(PathBuf),
}

impl ExtractionError {
    /// Says in the user's words why `document` cannot be read. The caller names the document,
    /// because an error can hold the path of a temporary copy.
    pub fn explain(&self, document: &Path) -> String {
        let reason = match self {
            Self::Limit(_) => "is too large or complex to read.",
            Self::Read { .. } => "changed while Savvy was reading it, or could not be opened.",
            Self::Malformed(_) => "is password-protected or damaged.",
            Self::Empty(_) => "has no readable text. It may be empty or a scan.",
            Self::NotUtf8(_) => "uses a text format Savvy cannot read. Save it as UTF-8.",
        };
        format!("{} {reason}", document.display())
    }
}

/// Exit codes with which the isolated reader tells its parent why it refused a document. Any
/// other failure, including a crash, counts as a malformed document.
const EXIT_LIMIT: i32 = 2;
const EXIT_EMPTY: i32 = 3;

pub fn extract_document(
    path: &Path,
    kind: DocumentKind,
) -> Result<Vec<ExtractedSection>, ExtractionError> {
    extract_verified(path, kind, None)
}

pub fn extract_verified(
    path: &Path,
    kind: DocumentKind,
    expected_hash: Option<&str>,
) -> Result<Vec<ExtractedSection>, ExtractionError> {
    use sha2::{Digest, Sha256};
    let mut original = crate::open_verified(path)
        .map_err(|e| read_error(path, e))?
        .take(100 * 1024 * 1024 + 1);
    let directory = tempfile::tempdir().map_err(|e| read_error(path, e))?;
    let snapshot = directory.path().join(
        path.file_name()
            .ok_or_else(|| ExtractionError::Malformed(path.into()))?,
    );
    let mut output = File::create(&snapshot).map_err(|e| read_error(path, e))?;
    let size = std::io::copy(&mut original, &mut output).map_err(|e| read_error(path, e))?;
    if size > 100 * 1024 * 1024 {
        return Err(ExtractionError::Limit(path.into()));
    }
    drop(output);
    if let Some(expected) = expected_hash {
        let mut file = File::open(&snapshot).map_err(|e| read_error(path, e))?;
        let mut digest = Sha256::new();
        std::io::copy(&mut file, &mut digest).map_err(|e| read_error(path, e))?;
        if hex::encode(digest.finalize()) != expected {
            return Err(read_error(path, "document changed; refresh sources"));
        }
    }
    if !matches!(
        kind,
        DocumentKind::Text | DocumentKind::Markdown | DocumentKind::Csv
    ) && !cfg!(test)
    {
        return extract_isolated(&snapshot, path);
    }
    extract_raw(&snapshot, kind)
}

fn extract_isolated(
    snapshot: &Path,
    original: &Path,
) -> Result<Vec<ExtractedSection>, ExtractionError> {
    use std::time::{Duration, Instant};
    let output = tempfile::tempfile().map_err(|e| read_error(original, e))?;
    let mut child = Command::new(std::env::current_exe().map_err(|e| read_error(original, e))?)
        .arg("--savvy-extract")
        .arg(snapshot)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(output.try_clone().map_err(|e| read_error(original, e))?)
        .spawn()
        .map_err(|e| read_error(original, e))?;
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut next_check = Instant::now() + Duration::from_millis(25);
    loop {
        // Most documents take less than 25 ms, so look for the exit often. Checking the limits
        // can start a process, so do that less often.
        let status = child.try_wait().map_err(|e| read_error(original, e))?;
        if status.is_none() && Instant::now() < next_check {
            std::thread::sleep(Duration::from_millis(2));
            continue;
        }
        let memory = match status {
            // The reader is gone, and its process ID may already belong to another process.
            Some(_) => 0,
            None => memory_in_use(&child),
        };
        if Instant::now() >= deadline
            || memory > 512 * 1024
            || output
                .metadata()
                .map(|m| m.len() > 8 * 1024 * 1024)
                .unwrap_or(true)
        {
            let _ = child.kill();
            let _ = child.wait();
            return Err(ExtractionError::Limit(original.into()));
        }
        if let Some(status) = status {
            if !status.success() {
                return Err(match status.code() {
                    Some(EXIT_LIMIT) => ExtractionError::Limit(original.into()),
                    Some(EXIT_EMPTY) => ExtractionError::Empty(original.into()),
                    _ => ExtractionError::Malformed(original.into()),
                });
            }
            use std::io::{Seek, SeekFrom};
            let mut output = output;
            output
                .seek(SeekFrom::Start(0))
                .map_err(|e| read_error(original, e))?;
            return parse_output(output.take(8 * 1024 * 1024)).map_err(|e| read_error(original, e));
        }
        next_check = Instant::now() + Duration::from_millis(25);
    }
}

/// The memory that the isolated reader uses, in KiB, or 0 if the system does not say.
#[cfg(not(windows))]
fn memory_in_use(reader: &Child) -> u64 {
    Command::new("/bin/ps")
        .args(["-o", "rss=", "-p", &reader.id().to_string()])
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0)
}

/// The memory that the isolated reader uses, in KiB, or 0 if the system does not say.
#[cfg(windows)]
fn memory_in_use(reader: &Child) -> u64 {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::ProcessStatus::{
        K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    };
    let mut counters = PROCESS_MEMORY_COUNTERS::default();
    let size = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
    // A failed call leaves the counters at 0.
    unsafe { K32GetProcessMemoryInfo(reader.as_raw_handle(), &mut counters, size) };
    // What the reader asked for, also if Windows has moved part of it out of physical memory.
    counters.PagefileUsage as u64 / 1024
}

/// Parses what the isolated reader wrote. Without the buffer, `serde_json` asks the file for one
/// byte at a time.
fn parse_output(output: impl Read) -> serde_json::Result<Vec<ExtractedSection>> {
    serde_json::from_reader(std::io::BufReader::new(output))
}

/// Called before native app initialization, in an isolated child process.
pub fn extraction_worker() -> Option<i32> {
    let mut args = std::env::args_os();
    args.next();
    if args.next().as_deref() != Some(std::ffi::OsStr::new("--savvy-extract")) {
        return None;
    }
    let result = (|| {
        let path = PathBuf::from(args.next().ok_or(1)?);
        let kind = crate::document_kind(&path).ok_or(1)?;
        let sections = extract_raw(&path, kind).map_err(|error| match error {
            ExtractionError::Limit(_) => EXIT_LIMIT,
            ExtractionError::Empty(_) => EXIT_EMPTY,
            ExtractionError::Read { .. }
            | ExtractionError::Malformed(_)
            | ExtractionError::NotUtf8(_) => 1,
        })?;
        serde_json::to_writer(std::io::stdout(), &sections).map_err(|_| 1)
    })();
    Some(result.err().unwrap_or(0))
}

fn extract_raw(path: &Path, kind: DocumentKind) -> Result<Vec<ExtractedSection>, ExtractionError> {
    if fs::metadata(path).map_err(|e| read_error(path, e))?.len() > 8 * 1024 * 1024
        && matches!(
            kind,
            DocumentKind::Text | DocumentKind::Markdown | DocumentKind::Csv
        )
    {
        return Err(ExtractionError::Limit(path.into()));
    }
    let sections = match kind {
        DocumentKind::Text | DocumentKind::Markdown => extract_plain_text(path)?,
        DocumentKind::Csv => extract_csv(path)?,
        DocumentKind::Xlsx => extract_xlsx(path)?,
        DocumentKind::Pdf => extract_pdf(path)?,
        DocumentKind::Docx => extract_docx(path)?,
        DocumentKind::Pptx => extract_pptx(path)?,
        DocumentKind::Epub => extract_epub(path)?,
    };
    let sections: Vec<_> = sections
        .into_iter()
        .filter(|section| !section.text.trim().is_empty())
        .collect();
    if sections.is_empty() {
        return Err(ExtractionError::Empty(path.to_path_buf()));
    }
    Ok(sections)
}

fn extract_plain_text(path: &Path) -> Result<Vec<ExtractedSection>, ExtractionError> {
    let text = fs::read_to_string(path).map_err(|error| match error.kind() {
        std::io::ErrorKind::InvalidData => ExtractionError::NotUtf8(path.into()),
        _ => read_error(path, error),
    })?;
    let line_count = text.lines().count().max(1) as u32;
    let mut locator = SourceLocator::document("Document");
    locator.line_start = Some(1);
    locator.line_end = Some(line_count);
    Ok(vec![ExtractedSection { text, locator }])
}

const MAX_CSV_RECORD_BYTES: usize = 64 * 1024;
const MAX_CSV_OUTPUT_BYTES: usize = 16 * 1024 * 1024;
const MAX_CSV_ROWS: usize = 100_000;

fn csv_error(path: &Path, error: csv::Error) -> ExtractionError {
    match error.kind() {
        csv::ErrorKind::Utf8 { .. } => ExtractionError::NotUtf8(path.into()),
        _ => read_error(path, error),
    }
}

fn csv_record_text(record: &csv::StringRecord, path: &Path) -> Result<String, ExtractionError> {
    let bytes = record
        .iter()
        .map(str::len)
        .sum::<usize>()
        .saturating_add(record.len().saturating_sub(1).saturating_mul(3));
    if bytes > MAX_CSV_RECORD_BYTES {
        return Err(ExtractionError::Limit(path.into()));
    }
    Ok(record.iter().collect::<Vec<_>>().join(" | "))
}

fn extract_csv(path: &Path) -> Result<Vec<ExtractedSection>, ExtractionError> {
    let mut reader = csv::ReaderBuilder::new()
        .flexible(true)
        .from_path(path)
        .map_err(|error| ExtractionError::Read {
            path: path.to_path_buf(),
            message: error.to_string(),
        })?;
    let headers = csv_record_text(
        reader.headers().map_err(|error| csv_error(path, error))?,
        path,
    )?;
    let mut output_bytes = 0_usize;
    let mut sections = Vec::new();
    let mut rows = Vec::new();
    let mut row_start = 2_u32;
    for (index, record) in reader.records().enumerate() {
        if index >= MAX_CSV_ROWS {
            return Err(ExtractionError::Limit(path.into()));
        }
        let record = record.map_err(|error| csv_error(path, error))?;
        let row = csv_record_text(&record, path)?;
        // Charge repeated headers before constructing or retaining each section.
        output_bytes = output_bytes.saturating_add(row.len() + 1);
        if rows.is_empty() {
            output_bytes = output_bytes.saturating_add(headers.len() + 1);
        }
        if output_bytes > MAX_CSV_OUTPUT_BYTES {
            return Err(ExtractionError::Limit(path.into()));
        }
        rows.push(row);
        if rows.len() == 50 {
            sections.push(tabular_section(
                "CSV",
                &headers,
                &rows,
                row_start,
                index as u32 + 2,
            ));
            row_start = index as u32 + 3;
            rows.clear();
        }
    }
    if !rows.is_empty() || sections.is_empty() {
        if rows.is_empty() {
            row_start = 1;
        }
        let row_end = row_start + rows.len().saturating_sub(1) as u32;
        sections.push(tabular_section("CSV", &headers, &rows, row_start, row_end));
    }
    Ok(sections)
}

fn tabular_section(
    sheet: &str,
    headers: &str,
    rows: &[String],
    row_start: u32,
    row_end: u32,
) -> ExtractedSection {
    let mut locator = SourceLocator::document(format!("{sheet}, rows {row_start}-{row_end}"));
    locator.sheet = Some(sheet.to_owned());
    locator.row_start = Some(row_start);
    locator.row_end = Some(row_end);
    ExtractedSection {
        text: std::iter::once(headers)
            .chain(rows.iter().map(String::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        locator,
    }
}

/// Whether a part of a workbook can hold its cells. Pictures, embedded files and the copies of
/// data behind pivot tables and links to other workbooks do not, and they can be large.
fn is_workbook_part(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    (name.ends_with(".xml") || name.ends_with(".rels"))
        && !name.contains("/pivotcache/")
        && !name.contains("/externallinks/")
}

fn extract_xlsx(path: &Path) -> Result<Vec<ExtractedSection>, ExtractionError> {
    // calamine opens whatever part the workbook names as a sheet, so it gets a copy that holds
    // only the parts whose size was checked.
    let mut checked = ZipWriter::new(Cursor::new(Vec::new()));
    let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    for (name, content) in read_zip_parts(path, is_workbook_part)? {
        checked
            .start_file(name, stored)
            .map_err(|error| read_error(path, error))?;
        checked
            .write_all(&content)
            .map_err(|error| read_error(path, error))?;
    }
    let checked = checked.finish().map_err(|error| read_error(path, error))?;
    let mut workbook = Xlsx::new(checked).map_err(|error| read_error(path, error))?;
    let mut sections = Vec::new();
    for sheet_name in workbook.sheet_names().to_vec() {
        let range = workbook
            .worksheet_range(&sheet_name)
            .map_err(|error| match error {
                XlsxError::CellLimitExceeded { .. } => ExtractionError::Limit(path.into()),
                error => read_error(path, error),
            })?;
        let first_row = range.start().map_or(1, |(row, _)| row + 1);
        for (batch, rows) in range.rows().collect::<Vec<_>>().chunks(50).enumerate() {
            let row_start = first_row + (batch * 50) as u32;
            let rendered: Vec<String> = rows
                .iter()
                .map(|row| row.iter().map(cell_text).collect::<Vec<_>>().join(" | "))
                .collect();
            sections.push(tabular_section(
                &sheet_name,
                "",
                &rendered,
                row_start,
                row_start + rendered.len().saturating_sub(1) as u32,
            ));
        }
    }
    Ok(sections)
}

/// A cell as text. Excel stores a date as a number of days, and calamine prints that number.
fn cell_text(cell: &Data) -> String {
    let Data::DateTime(stored) = cell else {
        return cell.to_string();
    };
    let days = stored.as_f64();
    if stored.is_duration() {
        let sign = if days < 0.0 { "-" } else { "" };
        let seconds = (days.abs() * 86_400.0).round() as u64;
        let (minutes, seconds) = (seconds / 60, seconds % 60);
        return format!("{sign}{}:{:02}:{seconds:02}", minutes / 60, minutes % 60);
    }
    // Excel's last date, the end of 9999, is day 2,958,465.
    if !(0.0..2_958_466.0).contains(&days) {
        return cell.to_string();
    }
    let (year, month, day, hour, minute, second, _) = stored.to_ymd_hms_milli();
    let date = format!("{year}-{month:02}-{day:02}");
    let time = format!("{hour:02}:{minute:02}:{second:02}");
    if days < 1.0 {
        time
    } else if (hour, minute, second) == (0, 0, 0) {
        date
    } else {
        format!("{date}T{time}")
    }
}

fn extract_pdf(path: &Path) -> Result<Vec<ExtractedSection>, ExtractionError> {
    let document = lopdf::Document::load(path).map_err(|error| ExtractionError::Read {
        path: path.to_path_buf(),
        message: error.to_string(),
    })?;
    let mut sections = Vec::new();
    for page in document.get_pages().keys().copied() {
        let text = document
            .extract_text(&[page])
            .map_err(|_| ExtractionError::Malformed(path.into()))?;
        if text.trim().is_empty() {
            continue;
        }
        let mut locator = SourceLocator::document(format!("Page {page}"));
        locator.page = Some(page);
        sections.push(ExtractedSection { text, locator });
    }
    // A document that needs a password opens without an error, but its text stays hidden.
    if sections.is_empty() && document.is_encrypted() {
        return Err(ExtractionError::Malformed(path.into()));
    }
    Ok(sections)
}

/// Whether a part holds the text of a Word document. Word on the web adds a number to its name.
fn is_word_text(name: &str) -> bool {
    name.strip_prefix("word/document")
        .and_then(|rest| rest.strip_suffix(".xml"))
        .is_some_and(|number| number.chars().all(|character| character.is_ascii_digit()))
}

fn extract_docx(path: &Path) -> Result<Vec<ExtractedSection>, ExtractionError> {
    let parts = read_zip_parts(path, is_word_text)?;
    let (_, xml) = parts
        .first()
        .ok_or_else(|| ExtractionError::Malformed(path.into()))?;
    Ok(vec![ExtractedSection {
        text: extract_markup_text(xml, DocumentKind::Docx, path)?,
        locator: SourceLocator::document("Document body"),
    }])
}

fn extract_pptx(path: &Path) -> Result<Vec<ExtractedSection>, ExtractionError> {
    let mut slides: Vec<(u32, Vec<u8>)> =
        read_zip_parts(path, |name| slide_number(name).is_some())?
            .into_iter()
            .filter_map(|(name, xml)| Some((slide_number(&name)?, xml)))
            .collect();
    slides.sort_by_key(|(number, _)| *number);
    let mut sections = Vec::new();
    for (number, xml) in slides {
        let mut locator = SourceLocator::document(format!("Slide {number}"));
        locator.slide = Some(number);
        sections.push(ExtractedSection {
            text: extract_markup_text(&xml, DocumentKind::Pptx, path)?,
            locator,
        });
    }
    Ok(sections)
}

fn slide_number(name: &str) -> Option<u32> {
    let stem = name
        .strip_prefix("ppt/slides/slide")?
        .strip_suffix(".xml")?;
    stem.parse().ok()
}

fn extract_epub(path: &Path) -> Result<Vec<ExtractedSection>, ExtractionError> {
    let mut chapters = read_zip_parts(path, |name| {
        let lower = name.to_ascii_lowercase();
        lower.ends_with(".xhtml") || lower.ends_with(".html") || lower.ends_with(".htm")
    })?;
    chapters.sort();
    let mut sections = Vec::new();
    for (chapter, markup) in chapters {
        let mut locator = SourceLocator::document(chapter.clone());
        locator.chapter = Some(chapter);
        sections.push(ExtractedSection {
            text: extract_markup_text(&markup, DocumentKind::Epub, path)?,
            locator,
        });
    }
    Ok(sections)
}

/// Unpacks the parts of a zip document that `is_read` selects. The limits count only these, so a
/// picture or video of any size does not stop its document from being read.
fn read_zip_parts(
    path: &Path,
    is_read: impl Fn(&str) -> bool,
) -> Result<Vec<(String, Vec<u8>)>, ExtractionError> {
    let file = File::open(path).map_err(|error| read_error(path, error))?;
    let mut archive =
        ZipArchive::new(file).map_err(|_| ExtractionError::Malformed(path.to_path_buf()))?;
    let mut parts = Vec::new();
    let mut total = 0;
    for index in 0..archive.len() {
        let name = match archive.name_for_index(index) {
            Some(Ok(name)) if is_read(&name) => name.into_owned(),
            _ => continue,
        };
        let entry = archive
            .by_index(index)
            .map_err(|_| ExtractionError::Malformed(path.into()))?;
        let limit = (entry.compressed_size().saturating_mul(100)).min(8 * 1024 * 1024);
        let mut content = Vec::new();
        let actual = entry
            .take(limit + 1)
            .read_to_end(&mut content)
            .map_err(|error| read_error(path, error))?;
        total += actual;
        if actual as u64 > limit || total > 32 * 1024 * 1024 || parts.len() >= 1000 {
            return Err(ExtractionError::Limit(path.into()));
        }
        parts.push((name, content));
    }
    Ok(parts)
}

/// Whether an element of a Word or PowerPoint part stands between two words. A run of text does
/// not, because part of a word gets a run of its own when it is formatted or edited later.
fn separates_words(element: QName) -> bool {
    // The parts of a formula, such as the two numbers of a fraction, stay apart.
    element
        .prefix()
        .is_some_and(|prefix| prefix.as_ref() == b"m")
        || matches!(
            element.local_name().as_ref(),
            b"p" | b"tab" | b"ptab" | b"br" | b"cr" | b"sym" | b"drawing" | b"object" | b"pict"
        )
}

/// Whether an element holds text that its document does not show: in Word what tracked changes
/// deleted or moved away and copies for old versions, in a book its title and styles.
fn is_hidden(element: QName, is_book: bool) -> bool {
    match element.local_name().as_ref() {
        b"head" | b"style" | b"script" => is_book,
        b"del" | b"moveFrom" | b"Fallback" => !is_book,
        _ => false,
    }
}

/// Reads the text that a part of a document shows.
fn extract_markup_text(
    markup: &[u8],
    kind: DocumentKind,
    path: &Path,
) -> Result<String, ExtractionError> {
    let malformed = || ExtractionError::Malformed(path.into());
    // In a book every element separates words. "1" and "Opening" can be one heading.
    let is_book = matches!(kind, DocumentKind::Epub);
    let mut reader = XmlReader::from_reader(markup);
    reader.config_mut().expand_empty_elements = true;
    let mut text = String::new();
    let mut depth = 0usize;
    // Word and PowerPoint show the text of `t` elements. Others hold field codes and settings.
    let mut is_shown = is_book;
    loop {
        match reader.read_event().map_err(|_| malformed())? {
            Event::Start(element) if is_hidden(element.name(), is_book) => {
                reader
                    .read_to_end(element.name())
                    .map_err(|_| malformed())?;
            }
            Event::Start(element) => {
                depth += 1;
                is_shown |= element.local_name().as_ref() == b"t";
                if is_book || separates_words(element.name()) {
                    text.push(' ');
                } else if element.local_name().as_ref() == b"noBreakHyphen" {
                    text.push('-');
                }
            }
            Event::End(element) => {
                depth = depth.checked_sub(1).ok_or_else(malformed)?;
                is_shown = is_book;
                if is_book || separates_words(element.name()) {
                    text.push(' ');
                }
            }
            Event::Text(part) if is_shown => {
                text.push_str(&part.decode().map_err(|_| malformed())?);
            }
            Event::GeneralRef(entity) if is_shown => {
                let name = entity.decode().map_err(|_| malformed())?;
                match (entity.resolve_char_ref(), resolve_html5_entity(&name)) {
                    (Ok(Some(character)), _) => text.push(character),
                    (_, Some(characters)) => text.push_str(characters),
                    // The document may define this one itself. Show it as it is written.
                    _ => text.push_str(&format!("&{name};")),
                }
            }
            Event::Eof if depth == 0 => break,
            Event::Eof => return Err(malformed()),
            _ => {}
        }
    }
    Ok(text.split_whitespace().collect::<Vec<_>>().join(" "))
}

fn read_error(path: &Path, error: impl ToString) -> ExtractionError {
    ExtractionError::Read {
        path: path.to_path_buf(),
        message: error.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn csv_rejects_header_amplification_before_collecting_large_output() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("repeated-header.csv");
        let content = format!("{}\n{}", "h".repeat(32 * 1024), "x\n".repeat(30_000));
        assert!(content.len() < 100_000);
        fs::write(&path, content).unwrap();
        assert!(matches!(
            extract_document(&path, DocumentKind::Csv),
            Err(ExtractionError::Limit(_))
        ));
    }

    #[test]
    fn csv_bounds_records_and_rows_without_changing_normal_locators() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("table.csv");
        for content in [
            format!("{}\nx\n", "h".repeat(64 * 1024 + 1)),
            format!("h\n{}\n", "x".repeat(64 * 1024 + 1)),
            format!("h\n{}", "x\n".repeat(100_001)),
        ] {
            fs::write(&path, content).unwrap();
            assert!(matches!(
                extract_document(&path, DocumentKind::Csv),
                Err(ExtractionError::Limit(_))
            ));
        }
        fs::write(&path, format!("name,value\n{}", "item,2\n".repeat(51))).unwrap();
        let sections = extract_document(&path, DocumentKind::Csv).unwrap();
        assert_eq!(sections.len(), 2);
        assert_eq!(sections[0].locator.row_start, Some(2));
        assert_eq!(sections[0].locator.row_end, Some(51));
        assert_eq!(sections[1].locator.row_start, Some(52));
        assert_eq!(sections[1].locator.row_end, Some(52));
        assert_eq!(sections[1].text, "name | value\nitem | 2");
        fs::write(&path, "name,value\n").unwrap();
        let sections = extract_document(&path, DocumentKind::Csv).unwrap();
        assert_eq!(sections[0].locator.row_start, Some(1));
        assert_eq!(sections[0].locator.row_end, Some(1));
    }

    #[test]
    fn text_in_another_encoding_is_reported_as_such() {
        let root = tempfile::tempdir().unwrap();
        for (name, content) in [
            ("utf-16.txt", &b"\xff\xfeP\0r\0i\0c\0e\0"[..]),
            ("header.csv", b"cliente,regi\xf3n\nAcme,Norte\n"),
            ("row.csv", b"cliente\nMu\xf1oz\n"),
        ] {
            let path = root.path().join(name);
            fs::write(&path, content).unwrap();
            let kind = crate::document_kind(&path).unwrap();
            let error = extract_document(&path, kind).unwrap_err();
            assert!(matches!(error, ExtractionError::NotUtf8(_)), "{error}");
        }
    }

    fn write_zip(path: &Path, method: CompressionMethod, parts: &[(&str, &str)]) {
        let mut archive = ZipWriter::new(File::create(path).unwrap());
        let options = SimpleFileOptions::default().compression_method(method);
        for (name, content) in parts {
            archive.start_file(*name, options).unwrap();
            archive.write_all(content.as_bytes()).unwrap();
        }
        archive.finish().unwrap();
    }

    /// The parts of a workbook with one sheet. Cell style 1 is a date, 2 a date with a time,
    /// 3 a time and 4 a duration.
    fn workbook(sheet: &str) -> [(&str, &str); 5] {
        [
            (
                "_rels/.rels",
                r#"<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#,
            ),
            (
                "xl/workbook.xml",
                r#"<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>"#,
            ),
            (
                "xl/_rels/workbook.xml.rels",
                r#"<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"#,
            ),
            (
                "xl/styles.xml",
                r#"<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="22"/><xf numFmtId="20"/><xf numFmtId="46"/></cellXfs></styleSheet>"#,
            ),
            ("xl/worksheets/sheet1.xml", sheet),
        ]
    }

    #[test]
    fn xlsx_locators_use_the_worksheet_row_numbers() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("offset.xlsx");
        let sheet = r#"<worksheet><sheetData><row r="10"><c r="A10" t="inlineStr"><is><t>late</t></is></c></row></sheetData></worksheet>"#;
        write_zip(&path, CompressionMethod::Stored, &workbook(sheet));
        let sections = extract_document(&path, DocumentKind::Xlsx).unwrap();
        assert_eq!(sections[0].locator.row_start, Some(10));
        assert_eq!(sections[0].locator.row_end, Some(10));
        assert_eq!(sections[0].text.trim(), "late");
    }

    #[test]
    fn xlsx_dates_and_durations_are_not_read_as_serial_numbers() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("schedule.xlsx");
        for (style, number, expected) in [
            (1, "45292", "2024-01-01"),
            (2, "45292.395833333336", "2024-01-01T09:30:00"),
            (3, "0.75", "18:00:00"),
            (4, "1.5", "36:00:00"),
            (4, "-0.0625", "-1:30:00"),
            (0, "45292", "45292"),
            // Excel has no date for this number.
            (1, "20240101", "20240101"),
        ] {
            let sheet = format!(
                r#"<worksheet><sheetData><row r="1"><c r="A1" s="{style}"><v>{number}</v></c></row></sheetData></worksheet>"#
            );
            write_zip(&path, CompressionMethod::Stored, &workbook(&sheet));
            let sections = extract_document(&path, DocumentKind::Xlsx).unwrap();
            assert_eq!(sections[0].text.trim(), expected);
        }
    }

    #[test]
    fn a_sheet_with_too_many_cells_is_too_large_and_not_damaged() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("sparse.xlsx");
        let sheet = r#"<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row><row r="1048576"><c r="XFD1048576"><v>2</v></c></row></sheetData></worksheet>"#;
        write_zip(&path, CompressionMethod::Stored, &workbook(sheet));
        let error = extract_document(&path, DocumentKind::Xlsx).unwrap_err();
        assert!(matches!(error, ExtractionError::Limit(_)), "{error}");
    }

    #[test]
    fn malformed_markup_never_returns_partial_text() {
        for xml in ["<body>valid prefix<broken>", "<body>valid prefix</wrong>"] {
            let result =
                extract_markup_text(xml.as_bytes(), DocumentKind::Epub, Path::new("bad.epub"));
            assert!(result.is_err());
        }
        assert_eq!(text_of(CHAPTER, "<body>complete</body>"), "complete");
    }

    const WORD: &str = "word/document.xml";
    const SLIDE: &str = "ppt/slides/slide1.xml";
    const CHAPTER: &str = "chapter.xhtml";

    /// The text of a document that holds only this part.
    fn text_of(part: &str, markup: &str) -> String {
        let kind = match part {
            WORD => DocumentKind::Docx,
            SLIDE => DocumentKind::Pptx,
            _ => DocumentKind::Epub,
        };
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("document");
        write_zip(&path, CompressionMethod::Stored, &[(part, markup)]);
        extract_document(&path, kind).unwrap().remove(0).text
    }

    #[test]
    fn characters_written_as_entities_are_kept() {
        for (part, markup, expected) in [
            (
                WORD,
                "<w:t>AT&amp;T P&amp;L target margin &lt; 5%</w:t>",
                "AT&T P&L target margin < 5%",
            ),
            (SLIDE, "<a:t>R&amp;D &gt; 10%</a:t>", "R&D > 10%"),
            (
                CHAPTER,
                "<p>Don&#8217;t&nbsp;discount R&amp;D for &customer;</p>",
                "Don\u{2019}t discount R&D for &customer;",
            ),
        ] {
            assert_eq!(text_of(part, markup), expected);
        }
    }

    #[test]
    fn word_files_from_the_web_are_read() {
        // Word on the web and SharePoint number the part that holds the text.
        for part in [WORD, "word/document2.xml", "word/document22.xml"] {
            let root = tempfile::tempdir().unwrap();
            let path = root.path().join("offer.docx");
            let parts = [
                ("word/documentSettings.xml", "<w:t>settings</w:t>"),
                (part, "<w:t>1200</w:t>"),
            ];
            write_zip(&path, CompressionMethod::Stored, &parts);
            let sections = extract_document(&path, DocumentKind::Docx).unwrap();
            assert_eq!(sections[0].text, "1200", "{part}");
        }
    }

    #[test]
    fn runs_join_into_words_and_words_stay_apart() {
        for (part, markup, expected) in [
            (
                WORD,
                r#"<w:p><w:r><w:t>nego</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">tiation costs $1</w:t></w:r><w:r><w:t>,200</w:t></w:r></w:p>"#,
                "negotiation costs $1,200",
            ),
            (
                WORD,
                "<w:p><w:r><w:t>One</w:t></w:r></w:p><w:tr><w:tc><w:p><w:r><w:t>Two</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Three</w:t></w:r></w:p></w:tc></w:tr>",
                "One Two Three",
            ),
            (
                WORD,
                "<w:r><w:t>One</w:t><w:tab/><w:t>Two</w:t><w:br/><w:t>Three</w:t><w:sym/><w:t>Four</w:t><w:drawing/><w:t>10</w:t><w:noBreakHyphen/><w:t>15%</w:t></w:r>",
                "One Two Three Four 10-15%",
            ),
            (
                WORD,
                "<m:f><m:num><m:r><m:t>1</m:t></m:r></m:num><m:den><m:r><m:t>2</m:t></m:r></m:den></m:f>",
                "1 2",
            ),
            (
                SLIDE,
                "<a:p><a:r><a:t>nego</a:t></a:r><a:r><a:t>tiation</a:t></a:r></a:p><a:p><a:r><a:t>One</a:t></a:r><a:br/><a:r><a:t>Two</a:t></a:r></a:p>",
                "negotiation One Two",
            ),
            (
                CHAPTER,
                "<h1><span>1</span><span>Opening</span></h1>",
                "1 Opening",
            ),
        ] {
            assert_eq!(text_of(part, markup), expected);
        }
    }

    #[test]
    fn text_that_a_document_does_not_show_is_left_out() {
        let markup = concat!(
            r#"<w:p><w:r><w:t xml:space="preserve">Discount is </w:t></w:r>"#,
            "<w:del><w:r><w:delText>10%</w:delText></w:r></w:del>",
            "<w:ins><w:r><w:t>15%</w:t></w:r></w:ins></w:p>",
            "<w:p><w:moveFrom><w:r><w:t>Old place</w:t></w:r></w:moveFrom>",
            "<w:moveTo><w:r><w:t>New place</w:t></w:r></w:moveTo></w:p>",
            // Word keeps a second copy of a text box for old versions.
            "<w:r><mc:AlternateContent><mc:Choice><w:p><w:r><w:t>In a box</w:t></w:r></w:p></mc:Choice>",
            "<mc:Fallback><w:p><w:r><w:t>In a box</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent></w:r>",
            // Only the end of this paragraph was deleted.
            "<w:p><w:pPr><w:rPr><w:del/></w:rPr></w:pPr><w:r><w:t>Visit </w:t></w:r>",
            r#"<w:r><w:instrText> HYPERLINK "https://example.com" </w:instrText></w:r>"#,
            "<w:r><w:t>our site</w:t></w:r></w:p>",
        );
        assert_eq!(
            text_of(WORD, markup),
            "Discount is 15% New place In a box Visit our site"
        );
        assert_eq!(
            text_of(
                CHAPTER,
                "<html><head><title>ch01</title><style>p { margin: 0 }</style></head><body><p>Open with the price.</p></body></html>",
            ),
            "Open with the price."
        );
    }

    #[test]
    fn parts_that_are_not_read_do_not_count_towards_the_limits() {
        let sheet = r#"<worksheet><sheetData><row r="1"><c r="A1"><v>1200</v></c></row></sheetData></worksheet>"#;
        let large = "0".repeat(9 * 1024 * 1024);
        let small: Vec<String> = (0..1000).map(|tag| format!("tags/{tag}.bin")).collect();
        for (file, parts) in [
            ("a.docx", &[("word/document.xml", "<w:t>1200</w:t>")][..]),
            ("a.pptx", &[("ppt/slides/slide1.xml", "<a:t>1200</a:t>")]),
            ("a.epub", &[("chapter.xhtml", "<p>1200</p>")]),
            ("a.xlsx", &workbook(sheet)),
        ] {
            let mut parts = parts.to_vec();
            for name in [
                "xl/media/video.mp4",
                "xl/pivotCache/pivotCacheRecords1.xml",
                "xl/externalLinks/externalLink1.xml",
            ] {
                parts.push((name, &large));
            }
            parts.extend(small.iter().map(|name| (name.as_str(), "")));
            let root = tempfile::tempdir().unwrap();
            let path = root.path().join(file);
            write_zip(&path, CompressionMethod::Stored, &parts);
            let sections = extract_document(&path, crate::document_kind(&path).unwrap()).unwrap();
            assert_eq!(sections[0].text.trim(), "1200", "{file}");
        }
    }

    #[test]
    fn rejects_zip_expansion_bombs() {
        let root = tempfile::tempdir().unwrap();
        let bomb = "x".repeat(1024 * 1024);
        let sheet = format!(
            r#"<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>{bomb}</t></is></c></row></sheetData></worksheet>"#
        );
        for (file, parts) in [
            ("bomb.docx", &[("word/document.xml", bomb.as_str())][..]),
            ("bomb.xlsx", &workbook(&sheet)),
        ] {
            let path = root.path().join(file);
            write_zip(&path, CompressionMethod::Deflated, parts);
            let result = extract_document(&path, crate::document_kind(&path).unwrap());
            assert!(matches!(result, Err(ExtractionError::Limit(_))), "{file}");
        }

        // A workbook can name any part as its sheet, also one that looks like a picture.
        let mut disguised = workbook(&sheet);
        let relationships = disguised[2]
            .1
            .replace("worksheets/sheet1.xml", "media/image1.png");
        disguised[2].1 = &relationships;
        disguised[4].0 = "xl/media/image1.png";
        let path = root.path().join("disguised.xlsx");
        write_zip(&path, CompressionMethod::Deflated, &disguised);
        assert!(extract_document(&path, DocumentKind::Xlsx).is_err());
    }

    #[test]
    fn the_isolated_readers_output_is_not_read_byte_by_byte() {
        struct CountReads<R>(R, usize);
        impl<R: Read> Read for CountReads<R> {
            fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
                self.1 += 1;
                self.0.read(buffer)
            }
        }
        let sections = vec![ExtractedSection {
            text: "Protect margin. ".repeat(10_000),
            locator: SourceLocator::document("Document body"),
        }];
        let output = serde_json::to_vec(&sections).unwrap();
        let mut counted = CountReads(output.as_slice(), 0);
        assert_eq!(parse_output(&mut counted).unwrap(), sections);
        let reads = counted.1;
        assert!(reads < 100, "{reads} reads for {} bytes", output.len());
    }

    #[test]
    fn markdown_retains_line_locator() {
        let root = tempfile::tempdir().expect("temp directory");
        let path = root.path().join("strategy.md");
        fs::write(&path, "# Strategy\nProtect margin\nAsk why").expect("write markdown");
        let sections = extract_document(&path, DocumentKind::Markdown).expect("extract markdown");
        assert_eq!(sections[0].locator.line_start, Some(1));
        assert_eq!(sections[0].locator.line_end, Some(3));
    }

    #[test]
    fn epub_chapters_receive_chapter_locators() {
        let root = tempfile::tempdir().expect("temp directory");
        let path = root.path().join("playbook.epub");
        let file = File::create(&path).expect("create epub");
        let mut archive = ZipWriter::new(file);
        archive
            .start_file("OEBPS/chapter-1.xhtml", SimpleFileOptions::default())
            .expect("start chapter");
        archive
            .write_all(b"<html><body><h1>Opening</h1><p>Ask about outcomes.</p></body></html>")
            .expect("write chapter");
        archive.finish().expect("finish epub");

        let sections = extract_document(&path, DocumentKind::Epub).expect("extract epub");
        assert_eq!(sections.len(), 1);
        assert_eq!(
            sections[0].locator.chapter.as_deref(),
            Some("OEBPS/chapter-1.xhtml")
        );
        assert!(sections[0].text.contains("Ask about outcomes"));
    }
}
