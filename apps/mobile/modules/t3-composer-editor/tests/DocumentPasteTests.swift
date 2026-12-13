// Run with swiftc ios/ComposerDocumentPaste.swift tests/DocumentPasteTests.swift -o /tmp/document-paste-tests
import Foundation
import UniformTypeIdentifiers

@main
enum DocumentPasteTests {
  static func provider(_ type: UTType, _ name: String?, _ bytes: Data) -> NSItemProvider {
    let item = NSItemProvider()
    item.suggestedName = name
    item.registerDataRepresentation(forTypeIdentifier: type.identifier, visibility: .all) { done in
      done(bytes, nil)
      return nil
    }
    return item
  }

  static func main() async throws {
    let bytes = Data("%PDF-1.4\nsynthetic\n%%EOF".utf8)
    let pdf = provider(.pdf, "Inspection #1.pdf", bytes)
    pdf.registerDataRepresentation(forTypeIdentifier: UTType.png.identifier, visibility: .all) {
      done in
      done(Data([0]), nil)
      return nil
    }
    let office = UTType(filenameExtension: "docx")!
    let doc = provider(office, "Summary.docx", Data([1, 2]))
    doc.registerDataRepresentation(forTypeIdentifier: UTType.pdf.identifier, visibility: .all) {
      done in
      done(bytes, nil)
      return nil
    }
    let text = provider(.utf8PlainText, "Notes.txt", Data("Notes".utf8))
    precondition(ComposerDocumentPaste.documentType(pdf) == .pdf)
    precondition(ComposerDocumentPaste.documentType(doc) == office)
    precondition(ComposerDocumentPaste.documentType(text) != nil)
    precondition(ComposerDocumentPaste.documentType(provider(.utf8PlainText, nil, bytes)) == nil)
    precondition(ComposerDocumentPaste.documentType(provider(.png, nil, bytes)) == nil)
    precondition(ComposerDocumentPaste.documentType(provider(.url, nil, bytes)) == nil)
    let fileURL = provider(.fileURL, nil, Data("https://example.invalid/test.pdf".utf8))
    precondition(ComposerDocumentPaste.documentType(fileURL) == .fileURL)
    let local = FileManager.default.temporaryDirectory.appendingPathComponent(
      UUID().uuidString + ".pdf")
    try bytes.write(to: local)
    defer { try? FileManager.default.removeItem(at: local) }
    let file = NSItemProvider()
    file.suggestedName = "From Files.pdf"
    file.registerFileRepresentation(
      forTypeIdentifier: UTType.pdf.identifier, fileOptions: [], visibility: .all
    ) { done in
      done(local, false, nil)
      return nil
    }
    let result = await ComposerDocumentPaste.read([pdf, doc, text, fileURL, file], limit: 1024)
    let files = result["files"] as! [[String: String]]
    let urls = files.map { ComposerDocumentPaste.directory.appendingPathComponent($0["token"]!) }
    defer { urls.forEach { try? FileManager.default.removeItem(at: $0) } }
    precondition(
      files.map { $0["name"]! } == [
        "Inspection #1.pdf", "Summary.docx", "Notes.txt", "From Files.pdf",
      ], "\(result)")
    precondition(
      files.map { $0["mimeType"]! } == [
        "application/pdf", office.preferredMIMEType!, "text/plain", "application/pdf",
      ])
    precondition((result["errors"] as! [String]).count == 1)
    let copy = try Data(contentsOf: urls[0])
    precondition(copy == bytes)
    let fileCopy = try Data(contentsOf: urls[3])
    precondition(fileCopy == bytes)
    let unsupported = await ComposerDocumentPaste.read([file], limit: 0)
    precondition((unsupported["files"] as! [[String: String]]).isEmpty)
    let oversized = await ComposerDocumentPaste.read([pdf], limit: 3)
    precondition((oversized["files"] as! [[String: String]]).isEmpty)
    precondition((oversized["errors"] as! [String]).first?.contains("limit") == true)
    print("Document paste provider checks passed")
  }
}
