//! The app reads PDF and Office files in a second process of its own binary. This test binary
//! plays both parts, so it needs its own `main`.
use lopdf::{dictionary, Document, EncryptionState, EncryptionVersion, Object, Permissions};
use savvy_dossier::{document_kind, extract_document, extraction_worker};
use std::{
    fs::{self, File},
    io::Write,
    path::Path,
};
use zip::write::SimpleFileOptions;

fn main() {
    if let Some(code) = extraction_worker() {
        std::process::exit(code);
    }
    the_reader_says_why_it_refused_a_document();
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
