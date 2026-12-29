import Foundation
import UIKit
import UniformTypeIdentifiers
/// `UIDocumentPickerViewController` front-end for `MiniPod.safPick` (and the Drive sign-in
/// fallback): the iOS equivalent of Android `ACTION_OPEN_DOCUMENT` / `ACTION_CREATE_DOCUMENT` /
/// `ACTION_OPEN_DOCUMENT_TREE`. Picked items are persisted as security-scoped bookmarks in
/// `MiniPodDocumentStore` and surfaced to JS as `minipod-saf://…` URIs.
@MainActor
public final class MiniPodDocumentPicker: NSObject, UIDocumentPickerDelegate,
  UIAdaptivePresentationControllerDelegate
{
  public enum Mode: String {
    case open, create, tree
  }

  public struct Picked {
    public let uri: String
    public let displayName: String
    public let url: URL
  }

  private let documents: MiniPodDocumentStore
  private var pending: ((Picked?) -> Void)?
  private var pendingMode: Mode = .open
  private var exportTemp: URL?

  public init(documents: MiniPodDocumentStore = .shared) {
    self.documents = documents
    super.init()
  }

  /// Picker content types for a MIME filter (`*/*` or unknown → any item).
  nonisolated public static func contentTypes(forMIME mime: String?) -> [UTType] {
    let m = (mime ?? "*/*").lowercased().trimmingCharacters(in: .whitespaces)
    switch m {
    case "", "*/*": return [.item]
    case "application/json": return [.json, .text, .item]
    case "text/x-opml", "application/x-opml", "text/xml", "application/xml":
      var types: [UTType] = []
      if let opml = UTType(filenameExtension: "opml") { types.append(opml) }
      types.append(.xml)
      types.append(.item)
      return types
    default:
      if m.hasPrefix("audio/") { return [.audio] }
      if m.hasPrefix("image/") { return [.image] }
      if m.hasPrefix("text/") { return [.text] }
      if let t = UTType(mimeType: m) { return [t] }
      return [.item]
    }
  }

  /// Presents the picker; `completion(nil)` when cancelled or nothing can present it.
  public func present(
    mode: Mode, mime: String?, suggestedName: String?, from presenter: UIViewController?,
    completion: @escaping (Picked?) -> Void
  ) {
    guard pending == nil, let presenter else {
      completion(nil)
      return
    }
    let picker: UIDocumentPickerViewController
    switch mode {
    case .tree:
      picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder], asCopy: false)
    case .open:
      picker = UIDocumentPickerViewController(
        forOpeningContentTypes: MiniPodDocumentPicker.contentTypes(forMIME: mime), asCopy: false)
    case .create:
      let name = MiniPodDocumentPicker.sanitizedFileName(suggestedName ?? "minipod-sync-v1.json")
      let dir = FileManager.default.temporaryDirectory.appendingPathComponent(
        "minipod-create-\(UUID().uuidString)", isDirectory: true)
      let temp = dir.appendingPathComponent(name)
      do {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try Data().write(to: temp)
      } catch {
        completion(nil)
        return
      }
      exportTemp = temp
      picker = UIDocumentPickerViewController(forExporting: [temp], asCopy: false)
    }
    picker.allowsMultipleSelection = false
    picker.shouldShowFileExtensions = true
    picker.delegate = self
    picker.presentationController?.delegate = self
    pending = completion
    pendingMode = mode
    presenter.present(picker, animated: true)
  }

  public func documentPicker(
    _ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]
  ) {
    guard let url = urls.first else {
      finish(nil)
      return
    }
    let isDir = pendingMode == .tree
    let uri = documents.register(url, isDirectory: isDir)
    finish(Picked(uri: uri, displayName: url.lastPathComponent, url: url))
  }

  public func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    finish(nil)
  }

  public func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    finish(nil)
  }

  private func finish(_ picked: Picked?) {
    if let temp = exportTemp {
      try? FileManager.default.removeItem(at: temp.deletingLastPathComponent())
      exportTemp = nil
    }
    let completion = pending
    pending = nil
    completion?(picked)
  }

  nonisolated static func sanitizedFileName(_ name: String) -> String {
    let cleaned = name.replacingOccurrences(of: "/", with: "_").replacingOccurrences(
      of: ":", with: "_"
    ).trimmingCharacters(in: .whitespacesAndNewlines)
    return cleaned.isEmpty ? "minipod-sync-v1.json" : cleaned
  }
}
