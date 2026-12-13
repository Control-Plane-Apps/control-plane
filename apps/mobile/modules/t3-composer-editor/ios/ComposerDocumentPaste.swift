import Foundation
import UniformTypeIdentifiers

/// Only called from the user's Paste action. Provider URLs expire when the
/// completion handler returns, so stage bytes there, before notifying JS.
enum ComposerDocumentPaste {
  static let directory = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
    .appendingPathComponent("t3-composer-documents", isDirectory: true)
  static let byteLimit = 50 * 1024 * 1024
  static let itemLimit = 8
  static let pasteTypes =
    [UTType.fileURL.identifier, UTType.data.identifier, UTType.image.identifier]
    + [
      "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "csv", "md", "json", "zip",
      "pages", "numbers", "key",
    ].compactMap {
      UTType(filenameExtension: $0)?.identifier
    }

  struct Document {
    let token: String
    let name: String
    let mimeType: String

    var payload: [String: String] { ["token": token, "name": name, "mimeType": mimeType] }
  }

  enum Failure: Error {
    case unreadable, tooLarge
  }

  // Prefer a real document to its thumbnail, HTML, or alternate string.
  // A text representation without a filename is an ordinary text paste.
  static func documentType(_ provider: NSItemProvider) -> UTType? {
    let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
    let namedType = provider.suggestedName.flatMap {
      UTType(filenameExtension: ($0 as NSString).pathExtension)
    }
    // Some Office providers also advertise an exported PDF. Prefer the
    // original type matching the filename when it is available.
    if let namedType, types.contains(namedType), namedType.conforms(to: .data),
      !namedType.conforms(to: .url), !namedType.conforms(to: .image),
      !namedType.conforms(to: .directory), namedType != .data
    {
      return namedType
    }
    if types.contains(.pdf) { return .pdf }
    // Keep Photos and browser images on the image paste path even if the
    // provider also offers a file URL. Never choose a document thumbnail.
    let document = types.first { type in
      guard type.conforms(to: .data), !type.conforms(to: .url),
        !type.conforms(to: .image), !type.conforms(to: .directory),
        type != .data, type.identifier != "com.apple.webarchive"
      else { return false }
      if type.conforms(to: .text) || type == .rtf {
        guard let namedType else { return false }
        return namedType.conforms(to: type) || type.conforms(to: namedType)
      }
      return type.preferredFilenameExtension != nil && type.preferredMIMEType != nil
    }
    if let document { return document }
    if let namedType, !namedType.conforms(to: .image), types.contains(.data),
      !types.contains(.fileURL)
    {
      return .data
    }
    if types.contains(.fileURL)
      && (namedType?.conforms(to: .image) == false
        || !types.contains(where: { $0.conforms(to: .image) }))
    {
      return .fileURL
    }
    return nil
  }

  static func stage(_ url: URL, suggestedName: String?, type: UTType, limit: Int) throws -> Document
  {
    guard url.isFileURL, url.host?.isEmpty != false else { throw Failure.unreadable }
    let values = try url.resourceValues(forKeys: [
      .isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey,
    ])
    guard values.isRegularFile == true, values.isSymbolicLink != true else {
      throw Failure.unreadable
    }
    if let size = values.fileSize, size > limit { throw Failure.tooLarge }
    let suggested = (suggestedName as NSString?)?.lastPathComponent ?? ""
    var name = suggested.isEmpty ? url.lastPathComponent : suggested
    if (name as NSString).pathExtension.isEmpty, let ext = type.preferredFilenameExtension {
      name += "." + ext
    }
    guard !name.isEmpty, name.utf16.count <= 255 else { throw Failure.unreadable }
    let inferred = UTType(filenameExtension: (name as NSString).pathExtension)
    let mime =
      type == .data || type == .fileURL || type.conforms(to: .text)
      ? inferred?.preferredMIMEType ?? type.preferredMIMEType : type.preferredMIMEType
    let reportedMime = mime.flatMap { $0.count <= 100 ? $0 : nil } ?? "application/octet-stream"
    let token = UUID().uuidString
    let destination = directory.appendingPathComponent(token)
    let manager = FileManager.default
    try manager.createDirectory(at: directory, withIntermediateDirectories: true)
    guard manager.createFile(atPath: destination.path, contents: nil) else {
      throw Failure.unreadable
    }
    do {
      let reader = try FileHandle(forReadingFrom: url)
      defer { try? reader.close() }
      let writer = try FileHandle(forWritingTo: destination)
      defer { try? writer.close() }
      var total = 0
      while let chunk = try reader.read(upToCount: 65536), !chunk.isEmpty {
        total += chunk.count
        guard total <= limit else { throw Failure.tooLarge }
        try writer.write(contentsOf: chunk)
      }
      guard total > 0 else { throw Failure.unreadable }
      return Document(token: token, name: name, mimeType: reportedMime)
    } catch {
      try? manager.removeItem(at: destination)
      throw error
    }
  }

  private static func load(_ provider: NSItemProvider, type: UTType, limit: Int) async throws
    -> Document
  {
    let name = provider.suggestedName
    if type != .fileURL {
      return try await withCheckedThrowingContinuation { continuation in
        provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
          continuation.resume(
            with: Result {
              guard let url else { throw Failure.unreadable }
              return try stage(url, suggestedName: name, type: type, limit: limit)
            })
        }
      }
    }
    return try await withCheckedThrowingContinuation { continuation in
      provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
        continuation.resume(
          with: Result {
            let url =
              (item as? URL)
              ?? (item as? Data).flatMap { URL(dataRepresentation: $0, relativeTo: nil) }
            // Never treat a pasted string as a path or use our own sandbox
            // access to read a path supplied by another application.
            guard let url, url.isFileURL, url.startAccessingSecurityScopedResource() else {
              throw Failure.unreadable
            }
            defer { url.stopAccessingSecurityScopedResource() }
            var result: Result<Document, Error>?
            var error: NSError?
            NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &error) {
              local in
              result = Result {
                try stage(local, suggestedName: url.lastPathComponent, type: type, limit: limit)
              }
            }
            guard let result else { throw Failure.unreadable }
            return try result.get()
          })
      }
    }
  }

  static func read(_ providers: [NSItemProvider], limit: Int) async -> [String: Any] {
    guard limit > 0 else {
      return ["files": [], "errors": ["File uploads are unavailable on this server."]]
    }
    guard !providers.isEmpty else {
      return ["files": [], "errors": ["Copy the document in Files or use Choose Files."]]
    }
    var files: [[String: String]] = []
    var errors = Set<String>()
    // JS normally removes each staged copy immediately. Reap abandoned copies
    // from an interrupted paste or an editor that was closed mid-import.
    let stale = Date().addingTimeInterval(-3600)
    for file
      in (try? FileManager.default.contentsOfDirectory(
        at: directory, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
    {
      if let date = try? file.resourceValues(forKeys: [.contentModificationDateKey])
        .contentModificationDate, date < stale
      {
        try? FileManager.default.removeItem(at: file)
      }
    }
    if providers.count > itemLimit { errors.insert("Paste up to eight files at a time.") }
    for provider in providers.prefix(itemLimit) {
      let image = provider.registeredTypeIdentifiers.compactMap { UTType($0) }.first {
        $0.conforms(to: .image)
      }
      guard let type = documentType(provider) ?? image else {
        errors.insert("Some items were not files.")
        continue
      }
      do {
        let file: Document
        do {
          file = try await load(provider, type: type, limit: min(limit, byteLimit))
        } catch Failure.unreadable
          where type != .fileURL
          && provider.registeredTypeIdentifiers.contains(UTType.fileURL.identifier)
        {
          file = try await load(provider, type: .fileURL, limit: min(limit, byteLimit))
        }
        files.append(file.payload)
      } catch Failure.tooLarge {
        errors.insert("A file exceeds the attachment size limit.")
      } catch {
        errors.insert("Could not read a file. Download it in Files or use Choose Files.")
      }
    }
    return ["files": files, "errors": errors.sorted()]
  }
}
