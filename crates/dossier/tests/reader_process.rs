//! The app reads PDF and Office files in a second process of its own binary. This test binary
//! plays both parts, so it needs its own `main`.
use lopdf::{dictionary, Document, EncryptionState, EncryptionVersion, Object, Permissions};
use savvy_dossier::{document_kind, extract_document, extraction_worker};
use std::{
    fs::{self, File},
    io::Write,
    path::Path,
    time::{Duration, Instant},
};
use zip::write::SimpleFileOptions;

/// The reader plays a document that takes too much memory when its file has this name.
const GREEDY: &str = "greedy.pdf";

fn main() {
    if std::env::args().any(|argument| argument.ends_with(GREEDY)) {
        let memory = std::hint::black_box(vec![1_u8; 600 * 1024 * 1024]);
        std::thread::sleep(Duration::from_secs(60));
        drop(memory);
    }
    if let Some(code) = extraction_worker() {
        std::process::exit(code);
    }
    the_reader_says_why_it_refused_a_document();
    an_output_over_the_limit_is_too_large_and_not_a_changed_file();
    a_reader_that_takes_too_much_memory_is_stopped();
}

/// A page without text, as a scanner saves it.
fn scan() -> Document {
    let mut pdf = Document::with_version("1.5");
    let pages = pdf.new_object_id();
    let page = pdf.add_object(dictionary! { "Type" => "Page", "Parent" => pages });
    let tree = dictionary! { "Type" => "Pages", "Kids" => vec![page.into()], "Count" => 1 };
    pdf.objects.insert(pages, tree.into());
    let catalog = pdf.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages });
    pdf.trailer.set("Root", catalog);
    let id = Object::string_literal("synthetic");
    pdf.trailer.set("ID", vec![id.clone(), id]);
    pdf
}

fn the_reader_says_why_it_refused_a_document() {
    let root = tempfile::tempdir().unwrap();
    let file = |name: &str| root.path().join(name);
    scan().save(file("scan.pdf")).unwrap();
    let mut locked = scan();
    let encryption = EncryptionState::try_from(EncryptionVersion::V2 {
        document: &locked,
        owner_password: "owner",
        user_password: "secret",
        key_length: 128,
        permissions: Permissions::all(),
    });
    locked.encrypt(&encryption.unwrap()).unwrap();
    locked.save(file("locked.pdf")).unwrap();
    fs::write(file("damaged.pdf"), "not a PDF").unwrap();
    let mut large = zip::ZipWriter::new(File::create(file("large.docx")).unwrap());
    let options = SimpleFileOptions::default();
    large.start_file("word/document.xml", options).unwrap();
    large.write_all(&vec![b' '; 9 * 1024 * 1024]).unwrap();
    large.finish().unwrap();

    for (name, reason) in [
        ("scan.pdf", "has no readable text"),
        ("locked.pdf", "is password-protected or damaged"),
        ("damaged.pdf", "is password-protected or damaged"),
        ("large.docx", "is too large or complex to read"),
    ] {
        let path = file(name);
        let error = extract_document(&path, document_kind(&path).unwrap()).unwrap_err();
        let message = error.explain(Path::new(name));
        assert!(
            message.starts_with(&format!("{name} {reason}")),
            "{message}"
        );
    }
}

/// The reader accepts this book. Only what it writes for the app is too large.
fn an_output_over_the_limit_is_too_large_and_not_a_changed_file() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("long.epub");
    let mut book = zip::ZipWriter::new(File::create(&path).unwrap());
    // Not compressed, because the reader refuses text that shrinks to under 1% of its size.
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    for chapter in ["1.html", "2.html"] {
        book.start_file(chapter, options).unwrap();
        // The text alone fills the 8 MiB limit, so the reader goes over it just before it exits.
        let text = "x".repeat(4 * 1024 * 1024);
        write!(book, "<p>{text}</p>").unwrap();
    }
    book.finish().unwrap();

    let error = extract_document(&path, document_kind(&path).unwrap()).unwrap_err();
    let message = error.explain(Path::new("long.epub"));
    assert!(
        message.starts_with("long.epub is too large or complex to read"),
        "{message}"
    );
}

fn a_reader_that_takes_too_much_memory_is_stopped() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join(GREEDY);
    fs::write(&path, "").unwrap();
    let start = Instant::now();
    let error = extract_document(&path, document_kind(&path).unwrap()).unwrap_err();
    let message = error.explain(Path::new(GREEDY));
    assert!(message.contains("is too large or complex"), "{message}");
    // Without a limit on its memory, only the 15 seconds that a document may take stop the reader.
    let elapsed = start.elapsed();
    assert!(elapsed < Duration::from_secs(10), "{elapsed:?}");
}
