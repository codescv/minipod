// Copyright 2026 Google LLC

import Foundation
import MessageUI
import UIKit

/// Attachment bundled into an iOS Agent Feedback email or share payload.
public struct VibeFeedbackAttachment: Sendable, Equatable {
  public let data: Data
  public let mimeType: String
  public let fileName: String

  public init(data: Data, mimeType: String, fileName: String) {
    self.data = data
    self.mimeType = mimeType
    self.fileName = fileName
  }
}

/// Complete feedback payload delivered by `VibeFeedbackPresenter`.
public struct VibeFeedbackPayload: Sendable, Equatable {
  public let recipient: String
  public let projectAlias: String
  public let subject: String
  public let body: String
  public let attachments: [VibeFeedbackAttachment]

  public init(
    recipient: String,
    projectAlias: String,
    subject: String,
    body: String,
    attachments: [VibeFeedbackAttachment] = []
  ) {
    self.recipient = recipient
    self.projectAlias = projectAlias
    self.subject = subject
    self.body = body
    self.attachments = attachments
  }
}

/// Resolved iPad popover anchor geometry computed for `UIActivityViewController` presentation.
public struct VibeFeedbackPopoverAnchor: Sendable, Equatable {
  public let sourceRect: CGRect
  public let permittedArrowDirectionsRawValue: UInt
  public let usesCustomAnchorView: Bool

  public init(
    sourceRect: CGRect,
    permittedArrowDirectionsRawValue: UInt,
    usesCustomAnchorView: Bool
  ) {
    self.sourceRect = sourceRect
    self.permittedArrowDirectionsRawValue = permittedArrowDirectionsRawValue
    self.usesCustomAnchorView = usesCustomAnchorView
  }
}

/// Result of attempting to present or hand off an Agent Feedback email.
public enum VibeFeedbackDeliveryResult: Sendable, Equatable {
  case mailSent
  case mailSavedDraft
  case mailCancelled
  case mailFailed(String?)
  case sharedViaActivitySheet(copiedRecipient: Bool)
  case openedGmailCompose
  case openedMailto
  case noEmailAppAvailable
  case invalidRecipient
}

/// `UIActivityItemSource` providing both email Subject (`subjectForActivityType`) and a
/// self-identifying body starting with line 1 = full subject and line 2 = `Project: <alias>` so
/// Gmail iOS Share Extension routes accurately even if it ignores the subject callback.
public final class VibeFeedbackActivityItemSource: NSObject, UIActivityItemSource,
  @unchecked Sendable
{
  public let subject: String
  public let projectAlias: String
  public let shareBody: String

  public init(subject: String, projectAlias: String, body: String) {
    let cleanSubject = VibeFeedbackPresenter.sanitizeSubject(subject)
    let resolvedAlias = VibeFeedbackPresenter.resolveProjectAlias(
      projectAlias,
      subject: cleanSubject
    )
    self.subject = cleanSubject
    self.projectAlias = resolvedAlias
    self.shareBody = VibeFeedbackPresenter.buildShareBody(
      subject: cleanSubject,
      projectAlias: resolvedAlias,
      body: body
    )
    super.init()
  }

  public func activityViewControllerPlaceholderItem(
    _ activityViewController: UIActivityViewController
  ) -> Any {
    shareBody
  }

  public func activityViewController(
    _ activityViewController: UIActivityViewController,
    itemForActivityType activityType: UIActivity.ActivityType?
  ) -> Any? {
    shareBody
  }

  public func activityViewController(
    _ activityViewController: UIActivityViewController,
    subjectForActivityType activityType: UIActivity.ActivityType?
  ) -> String {
    subject
  }
}

/// Unified `@MainActor` feedback delivery presenter implementing the 3-branch iOS contract:
/// 1. Apple Mail configured (`canSendMail == true`) -> `MFMailComposeViewController` with all
///    attachments.
/// 2. No Apple Mail + `>= 1` attachment -> stage all files in `tmp/feedback/` (24h lazy purge,
///    never deleted in completion handler), copy ONLY recipient email to pasteboard, present
///    `UIActivityViewController` on the top-most `UIViewController` with iPad popover safety.
/// 3. No Apple Mail + 0 attachments -> try `googlegmail://co?...` first, fall back to `mailto:`.
@MainActor
public final class VibeFeedbackPresenter: NSObject, MFMailComposeViewControllerDelegate {
  public static let shared = VibeFeedbackPresenter()

  private nonisolated static let invisibleChars = CharacterSet(
    charactersIn: "\u{200B}\u{200C}\u{200D}\u{200E}\u{200F}\u{FEFF}\u{00A0}")
  private nonisolated static let allowedLocalChars = CharacterSet(
    charactersIn:
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.!#$%&'*+/=?^_`{|}~-")
  private nonisolated static let allowedDomainChars = CharacterSet(
    charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-")
  private nonisolated static let rfc3986Unreserved = CharacterSet(
    charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")

  /// Injectable override for `MFMailComposeViewController.canSendMail()`.
  public var canSendMailProvider: () -> Bool = { MFMailComposeViewController.canSendMail() }

  /// Injectable test hook overriding `MFMailComposeViewController` presentation. Return `true` when
  /// presentation succeeded and `completion` will be invoked.
  public var presentMailHandler:
    (
      (
        _ payload: VibeFeedbackPayload,
        _ presenter: UIViewController?,
        _ completion: @escaping @MainActor (VibeFeedbackDeliveryResult) -> Void
      ) -> Bool
    )?

  /// Injectable test hook overriding `UIActivityViewController` presentation. Invoked before
  /// instantiating `UIActivityViewController` so headless unit tests never spawn out-of-process
  /// ShareSheet scenes. Return `true` when presentation succeeded.
  public var presentActivityHandler:
    (
      (
        _ itemSource: VibeFeedbackActivityItemSource,
        _ fileURLs: [URL],
        _ presenter: UIViewController?,
        _ popoverAnchor: VibeFeedbackPopoverAnchor?
      ) -> Bool
    )?

  /// Injectable hook overriding `UIPasteboard.general.string = recipient`.
  public var copyRecipientHandler: (String) -> Void = { recipient in
    UIPasteboard.general.string = recipient
  }

  /// Injectable hook overriding `UIApplication.shared.open(_:options:completionHandler:)`.
  public var openURLHandler: ((URL, @escaping @MainActor (Bool) -> Void) -> Void)?

  /// Optional override for temp attachment staging directory (defaults to `tmp/feedback/`).
  public var tempAttachmentDirectory: URL?

  /// Injectable clock for deterministic temp-file purge tests.
  public var nowProvider: () -> Date = { Date() }

  private var pendingMailCompletion: (@MainActor (VibeFeedbackDeliveryResult) -> Void)?

  public override init() {
    super.init()
  }

  /// Whether Apple Mail is currently configured on this device (respects `canSendMailProvider`).
  public var canSendMail: Bool {
    canSendMailProvider()
  }

  // MARK: - Pure Validation & Formatting Helpers

  /// Strips invisible Unicode characters and leading/trailing whitespace from an email input.
  public nonisolated static func normalizeEmail(_ raw: String) -> String {
    let filtered = raw.unicodeScalars.filter { !invisibleChars.contains($0) }
    return String(String.UnicodeScalarView(filtered))
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }

  /// Validates an email address while rejecting control characters, `<`/`>`, and invalid domains.
  public nonisolated static func isValidEmail(_ raw: String) -> Bool {
    let email = normalizeEmail(raw)
    guard !email.isEmpty, email.count <= 254 else { return false }
    for scalar in email.unicodeScalars {
      if scalar.properties.isWhitespace || scalar.value < 0x20 || scalar.value == 0x7F {
        return false
      }
    }
    let parts = email.split(separator: "@", omittingEmptySubsequences: false)
    guard parts.count == 2 else { return false }
    let local = String(parts[0])
    let domain = String(parts[1])
    guard !local.isEmpty, local.count <= 64,
      !local.hasPrefix("."), !local.hasSuffix("."), !local.contains("..")
    else { return false }
    guard local.unicodeScalars.allSatisfy({ allowedLocalChars.contains($0) }) else { return false }

    guard !domain.isEmpty, domain.count <= 253,
      !domain.hasPrefix("."), !domain.hasSuffix("."), !domain.contains("..")
    else { return false }
    let labels = domain.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
    guard labels.count >= 2 else { return false }
    for label in labels {
      guard !label.isEmpty, label.count <= 63,
        !label.hasPrefix("-"), !label.hasSuffix("-"),
        label.unicodeScalars.allSatisfy({ allowedDomainChars.contains($0) })
      else { return false }
    }
    guard let tld = labels.last, tld.count >= 2, !tld.allSatisfy(\.isNumber) else {
      return false
    }
    return true
  }

  /// Collapses CR/LF/NUL control runs in email subjects into single spaces.
  public nonisolated static func sanitizeSubject(_ raw: String?) -> String {
    guard let raw else { return "" }
    var out = ""
    var inControlRun = false
    for scalar in raw.unicodeScalars {
      if scalar == "\r" || scalar == "\n" || scalar.value == 0 {
        if !inControlRun {
          out.append(" ")
          inControlRun = true
        }
      } else {
        inControlRun = false
        out.unicodeScalars.append(scalar)
      }
    }
    return out.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  /// Resolves `projectAlias`, inferring the `<alias>` prefix from `subject` if `projectAlias` is
  /// blank.
  public nonisolated static func resolveProjectAlias(
    _ projectAlias: String,
    subject: String
  ) -> String {
    let clean = projectAlias.trimmingCharacters(in: .whitespacesAndNewlines)
    if !clean.isEmpty { return clean }
    if let colon = subject.firstIndex(of: ":") {
      let candidate = subject[..<colon].trimmingCharacters(in: .whitespacesAndNewlines)
      if !candidate.isEmpty, candidate.count <= 32, !candidate.contains(" ") {
        return candidate
      }
    }
    return ""
  }

  /// Builds canonical subject `"<alias>: [v<version>] <summary>"`.
  public nonisolated static func buildSubject(
    projectAlias: String,
    appVersion: String,
    title: String,
    details: String,
    hasAttachment: Bool,
    lang: VibeFeedbackLang = .en,
    maxSummaryChars: Int = 72
  ) -> String {
    var cleanVer = appVersion.trimmingCharacters(in: .whitespacesAndNewlines)
    if cleanVer.hasPrefix("v") || cleanVer.hasPrefix("V") {
      cleanVer.removeFirst()
    }
    cleanVer = cleanVer.trimmingCharacters(in: .whitespacesAndNewlines)
    if cleanVer.isEmpty { cleanVer = "0.0.0" }

    let collapse: (String) -> String = { s in
      s.split(whereSeparator: { $0.isWhitespace || $0.isNewline }).joined(separator: " ")
    }
    let cleanTitle = collapse(title)
    let firstDetailLine =
      details
      .split(whereSeparator: \.isNewline)
      .map { collapse(String($0)) }
      .first(where: { !$0.isEmpty }) ?? ""

    let rawSummary: String
    if !cleanTitle.isEmpty {
      rawSummary = cleanTitle
    } else if !firstDetailLine.isEmpty {
      rawSummary = firstDetailLine
    } else {
      rawSummary = VibeFeedbackStrings.tr(
        hasAttachment ? .attachmentOnlySummary : .defaultSummary,
        lang: lang
      )
    }

    let cap = max(8, maxSummaryChars)
    let summary: String
    if rawSummary.count <= cap {
      summary = rawSummary
    } else {
      let prefix = String(rawSummary.prefix(cap - 1))
        .trimmingCharacters(in: .whitespacesAndNewlines)
      summary = prefix + "…"
    }
    return "\(projectAlias): [v\(cleanVer)] \(summary)"
  }

  /// Prepends line 1 = full subject and line 2 = `Project: <alias>` before `body` so Gmail Share
  /// Extension messages route reliably even if Subject is dropped.
  public nonisolated static func buildShareBody(
    subject: String,
    projectAlias: String,
    body: String
  ) -> String {
    let cleanSubject = sanitizeSubject(subject)
    let alias = resolveProjectAlias(projectAlias, subject: cleanSubject)
    let trimmedBody =
      body
      .replacingOccurrences(of: "\r\n", with: "\n")
      .replacingOccurrences(of: "\r", with: "\n")
      .trimmingCharacters(in: .whitespacesAndNewlines)

    var headerLines: [String] = []
    if !cleanSubject.isEmpty {
      headerLines.append(cleanSubject)
    }
    if !alias.isEmpty {
      headerLines.append("Project: \(alias)")
    }
    let header = headerLines.joined(separator: "\n")
    if header.isEmpty { return trimmedBody }
    if trimmedBody.isEmpty { return header }
    if trimmedBody.hasPrefix(header) { return trimmedBody }
    return "\(header)\n\n\(trimmedBody)"
  }

  /// Builds `googlegmail://co?to=...&subject=...&body=...` with strict RFC 3986 percent-encoding
  /// (preserving `+` as `%2B` for `+vibe` addresses).
  public nonisolated static func gmailComposeURL(
    to: String,
    subject: String,
    body: String
  ) -> URL? {
    let cleanTo = normalizeEmail(to)
    guard isValidEmail(cleanTo) else { return nil }
    let encodedTo = percentEncodeQueryValue(cleanTo)
    let encodedSubject = percentEncodeQueryValue(sanitizeSubject(subject))
    let encodedBody = percentEncodeQueryValue(body)
    return URL(
      string: "googlegmail://co?to=\(encodedTo)&subject=\(encodedSubject)&body=\(encodedBody)")
  }

  /// Builds RFC 6068 `mailto:` URL fallback with strict RFC 3986 query encoding.
  public nonisolated static func mailtoURL(
    to: String,
    subject: String,
    body: String
  ) -> URL? {
    let cleanTo = normalizeEmail(to)
    guard isValidEmail(cleanTo) else { return nil }
    var components = URLComponents()
    components.scheme = "mailto"
    components.path = cleanTo
    let encodedSubject = percentEncodeQueryValue(sanitizeSubject(subject))
    let encodedBody = percentEncodeQueryValue(body)
    components.percentEncodedQuery = "subject=\(encodedSubject)&body=\(encodedBody)"
    return components.url
  }

  private nonisolated static func percentEncodeQueryValue(_ value: String) -> String {
    value.addingPercentEncoding(withAllowedCharacters: rfc3986Unreserved) ?? ""
  }

  // MARK: - Top-Most Presenter & iPad Popover Configuration

  /// Walks `presentedViewController` from `root` (or the active key window's root VC) so presenting
  /// from inside a SwiftUI `.sheet` or Capacitor `WKWebViewController` never silently fails.
  public static func topMostViewController(from root: UIViewController? = nil) -> UIViewController?
  {
    let start = root ?? activeKeyWindowRootViewController()
    guard var current = start else { return nil }
    var depth = 0
    while let presented = current.presentedViewController,
      !presented.isBeingDismissed,
      depth < 32
    {
      current = presented
      depth += 1
    }
    return current
  }

  /// Returns `true` when `viewController` is neither currently presenting another controller nor
  /// being dismissed itself, so `present(_:animated:)` will not silently fail.
  public static func canPresentModal(on viewController: UIViewController) -> Bool {
    viewController.presentedViewController == nil && !viewController.isBeingDismissed
  }

  /// Resolves the iPad popover `sourceRect` and arrow directions from `presenter` and optional
  /// anchor view/rect.
  public static func resolvePopoverAnchor(
    presenter: UIViewController?,
    anchorView: UIView? = nil,
    anchorRect: CGRect? = nil
  ) -> VibeFeedbackPopoverAnchor? {
    guard let targetView = anchorView ?? presenter?.view else { return nil }
    let rect: CGRect
    if let anchorRect {
      rect = anchorRect
    } else {
      rect = CGRect(
        x: targetView.bounds.midX,
        y: targetView.bounds.midY,
        width: 1,
        height: 1
      )
    }
    let arrows: UIPopoverArrowDirection = anchorView != nil ? .any : []
    return VibeFeedbackPopoverAnchor(
      sourceRect: rect,
      permittedArrowDirectionsRawValue: arrows.rawValue,
      usesCustomAnchorView: anchorView != nil
    )
  }

  /// Configures `popoverPresentationController` so `UIActivityViewController` never crashes on iPad
  /// (including iPad Pro 12.9").
  public static func configurePopover(
    for viewController: UIViewController,
    presenter: UIViewController,
    anchorView: UIView? = nil,
    anchorRect: CGRect? = nil
  ) {
    guard let popover = viewController.popoverPresentationController,
      let resolved = resolvePopoverAnchor(
        presenter: presenter, anchorView: anchorView, anchorRect: anchorRect)
    else { return }
    popover.sourceView = anchorView ?? presenter.view
    popover.sourceRect = resolved.sourceRect
    popover.permittedArrowDirections = UIPopoverArrowDirection(
      rawValue: resolved.permittedArrowDirectionsRawValue)
  }

  private static func activeKeyWindowRootViewController() -> UIViewController? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let active = scenes.filter { $0.activationState == .foregroundActive }
    let ordered = active.isEmpty ? scenes : active
    for scene in ordered {
      if let keyWindow = scene.windows.first(where: { $0.isKeyWindow }),
        let root = keyWindow.rootViewController
      {
        return root
      }
    }
    for scene in ordered {
      if let root = scene.windows.first?.rootViewController {
        return root
      }
    }
    return nil
  }

  // MARK: - 3-Branch Presentation Entry Points

  /// Presents or hands off `payload` according to the 3-branch iOS delivery contract.
  public func present(
    _ payload: VibeFeedbackPayload,
    from rootViewController: UIViewController? = nil,
    anchorView: UIView? = nil,
    anchorRect: CGRect? = nil,
    completion: @escaping @MainActor (VibeFeedbackDeliveryResult) -> Void
  ) {
    let cleanRecipient = Self.normalizeEmail(payload.recipient)
    guard Self.isValidEmail(cleanRecipient) else {
      completion(.invalidRecipient)
      return
    }
    guard pendingMailCompletion == nil else {
      completion(.mailFailed("busy"))
      return
    }
    let cleanSubject = Self.sanitizeSubject(payload.subject)
    let resolvedAlias = Self.resolveProjectAlias(payload.projectAlias, subject: cleanSubject)
    let normalizedPayload = VibeFeedbackPayload(
      recipient: cleanRecipient,
      projectAlias: resolvedAlias,
      subject: cleanSubject,
      body: payload.body,
      attachments: payload.attachments
    )

    let topPresenter = Self.topMostViewController(from: rootViewController)
    let presenterIsBusy = topPresenter.map { !Self.canPresentModal(on: $0) } ?? false
    let presentableVC: UIViewController? = presenterIsBusy ? nil : topPresenter

    // Branch 1: Apple Mail configured -> MFMailComposeViewController with ALL attachments.
    if canSendMailProvider() {
      if presenterIsBusy {
        if normalizedPayload.attachments.isEmpty {
          openGmailThenMailto(payload: normalizedPayload, completion: completion)
        } else {
          completion(.mailFailed("presenter-busy"))
        }
        return
      }
      if let presentMailHandler {
        pendingMailCompletion = completion
        let handled = presentMailHandler(normalizedPayload, presentableVC) { [weak self] result in
          self?.deliverPendingMailResult(result)
        }
        if handled { return }
        pendingMailCompletion = nil
      } else if let presentableVC {
        let composer = MFMailComposeViewController()
        composer.mailComposeDelegate = self
        composer.setToRecipients([normalizedPayload.recipient])
        composer.setSubject(normalizedPayload.subject)
        composer.setMessageBody(normalizedPayload.body, isHTML: false)
        for attachment in normalizedPayload.attachments {
          let safeName = VibeDiagnosticLog.sanitizeAttachmentFileName(
            attachment.fileName,
            fallback: "feedback-attachment.dat"
          )
          composer.addAttachmentData(
            attachment.data,
            mimeType: attachment.mimeType,
            fileName: safeName
          )
        }
        pendingMailCompletion = completion
        presentableVC.present(composer, animated: true)
        return
      }
    }

    // Branch 2: No Apple Mail + >= 1 attachment -> UIActivityViewController share sheet.
    if !normalizedPayload.attachments.isEmpty {
      if presenterIsBusy {
        completion(.mailFailed("presenter-busy"))
        return
      }
      if presentActivityHandler == nil && presentableVC == nil {
        openGmailThenMailto(payload: normalizedPayload, completion: completion)
        return
      }

      let stagingDir = tempAttachmentDirectory ?? VibeDiagnosticLog.defaultTempFeedbackDirectory
      let now = nowProvider()
      var stagedURLs: [URL] = []
      for attachment in normalizedPayload.attachments {
        if let url = try? VibeDiagnosticLog.stageTempFile(
          data: attachment.data,
          fileName: attachment.fileName,
          directory: stagingDir,
          now: now
        ) {
          stagedURLs.append(url)
        }
      }
      guard !stagedURLs.isEmpty else {
        completion(.mailFailed("attachment-staging-failed"))
        return
      }

      // Copy ONLY the recipient email (never the body/logs) so the user can paste into To:.
      copyRecipientHandler(normalizedPayload.recipient)

      let itemSource = VibeFeedbackActivityItemSource(
        subject: normalizedPayload.subject,
        projectAlias: normalizedPayload.projectAlias,
        body: normalizedPayload.body
      )
      let popoverAnchor = Self.resolvePopoverAnchor(
        presenter: presentableVC,
        anchorView: anchorView,
        anchorRect: anchorRect
      )

      if let presentActivityHandler {
        if presentActivityHandler(itemSource, stagedURLs, presentableVC, popoverAnchor) {
          completion(.sharedViaActivitySheet(copiedRecipient: true))
          return
        }
      } else if let presentableVC {
        var items: [Any] = [itemSource]
        items.append(contentsOf: stagedURLs)
        let activityVC = UIActivityViewController(
          activityItems: items,
          applicationActivities: nil
        )
        // Explicitly do NOT delete staged temp files in `completionWithItemsHandler`: Gmail Share
        // Extension may read attachments asynchronously after sheet dismissal. 24h lazy purge
        // cleans old files instead.
        Self.configurePopover(
          for: activityVC,
          presenter: presentableVC,
          anchorView: anchorView,
          anchorRect: anchorRect
        )
        presentableVC.present(activityVC, animated: true)
        completion(.sharedViaActivitySheet(copiedRecipient: true))
        return
      }
    }

    // Branch 3: No attachments (or share presentation unavailable) -> Gmail compose URL -> mailto:.
    openGmailThenMailto(payload: normalizedPayload, completion: completion)
  }

  /// Async convenience wrapper around `present(_:from:anchorView:anchorRect:completion:)`.
  public func present(
    _ payload: VibeFeedbackPayload,
    from rootViewController: UIViewController? = nil,
    anchorView: UIView? = nil,
    anchorRect: CGRect? = nil
  ) async -> VibeFeedbackDeliveryResult {
    await withCheckedContinuation { continuation in
      self.present(
        payload,
        from: rootViewController,
        anchorView: anchorView,
        anchorRect: anchorRect
      ) { result in
        continuation.resume(returning: result)
      }
    }
  }

  private func openGmailThenMailto(
    payload: VibeFeedbackPayload,
    completion: @escaping @MainActor (VibeFeedbackDeliveryResult) -> Void
  ) {
    let openURL: (URL, @escaping @MainActor (Bool) -> Void) -> Void = { [weak self] url, done in
      if let handler = self?.openURLHandler {
        handler(url, done)
      } else {
        UIApplication.shared.open(url, options: [:]) { ok in
          Task { @MainActor in done(ok) }
        }
      }
    }

    let fallbackToMailto: @MainActor () -> Void = {
      guard
        let mailto = Self.mailtoURL(
          to: payload.recipient,
          subject: payload.subject,
          body: payload.body
        )
      else {
        completion(.noEmailAppAvailable)
        return
      }
      openURL(mailto) { ok in
        completion(ok ? .openedMailto : .noEmailAppAvailable)
      }
    }

    if let gmail = Self.gmailComposeURL(
      to: payload.recipient,
      subject: payload.subject,
      body: payload.body
    ) {
      openURL(gmail) { ok in
        if ok {
          completion(.openedGmailCompose)
        } else {
          fallbackToMailto()
        }
      }
    } else {
      fallbackToMailto()
    }
  }

  // MARK: - MFMailComposeViewControllerDelegate

  private func deliverPendingMailResult(_ result: VibeFeedbackDeliveryResult) {
    guard let completion = pendingMailCompletion else { return }
    pendingMailCompletion = nil
    completion(result)
  }

  private func finishMail(rawResult: Int, errorDescription: String?) {
    if let errorDescription {
      deliverPendingMailResult(.mailFailed(errorDescription))
    } else if rawResult == MFMailComposeResult.sent.rawValue {
      deliverPendingMailResult(.mailSent)
    } else if rawResult == MFMailComposeResult.saved.rawValue {
      deliverPendingMailResult(.mailSavedDraft)
    } else if rawResult == MFMailComposeResult.cancelled.rawValue {
      deliverPendingMailResult(.mailCancelled)
    } else {
      deliverPendingMailResult(.mailFailed(nil))
    }
  }

  nonisolated public func mailComposeController(
    _ controller: MFMailComposeViewController,
    didFinishWith result: MFMailComposeResult,
    error: Error?
  ) {
    let rawResult = result.rawValue
    let errorDescription = error?.localizedDescription
    Task { @MainActor [weak self] in
      controller.dismiss(animated: true)
      self?.finishMail(rawResult: rawResult, errorDescription: errorDescription)
    }
  }
}
