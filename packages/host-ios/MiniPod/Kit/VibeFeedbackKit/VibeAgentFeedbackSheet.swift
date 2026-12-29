// Copyright 2026 Google LLC

import Foundation
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Configuration for `VibeAgentFeedbackSheet` (used by apps without a custom theme sheet, such as
/// `ios/delta`).
public struct VibeAgentFeedbackConfig: Sendable {
  public let appName: String
  public let appSlug: String
  public let projectAlias: String
  public let appVersion: String
  public let appBuild: String
  public let lang: VibeFeedbackLang
  public let stateLinesProvider: @Sendable () -> [String]
  public let extraSectionsProvider: @Sendable () -> [VibeDiagnosticExtraSection]

  public init(
    appName: String,
    appSlug: String,
    projectAlias: String? = nil,
    appVersion: String,
    appBuild: String = "",
    lang: VibeFeedbackLang = .resolve(),
    stateLinesProvider: @escaping @Sendable () -> [String] = { [] },
    extraSectionsProvider: @escaping @Sendable () -> [VibeDiagnosticExtraSection] = { [] }
  ) {
    self.appName = appName
    self.appSlug = appSlug
    let alias = (projectAlias ?? appSlug).trimmingCharacters(in: .whitespacesAndNewlines)
    self.projectAlias = alias.isEmpty ? appSlug : alias
    self.appVersion = appVersion
    self.appBuild = appBuild
    self.lang = lang
    self.stateLinesProvider = stateLinesProvider
    self.extraSectionsProvider = extraSectionsProvider
  }
}

private struct VibePickedScreenshot: Identifiable {
  let id = UUID()
  let data: Data
  let mimeType: String
  let fileExtension: String
  let thumbnail: UIImage
}

/// Native SwiftUI grouped-`Form` Agent Feedback sheet with recipient persistence, live subject
/// preview, multi-screenshot `PhotosPicker`, default-ON 10-minute diagnostic log toggle, and
/// pre-share Gmail recipient-copied hint banner.
public struct VibeAgentFeedbackSheet: View {
  public static let maxScreenshots = 6

  private let config: VibeAgentFeedbackConfig
  private let accentColor: Color
  private let onSaveEmail: @MainActor (String) -> Void
  private let diagnosticLog: VibeDiagnosticLog
  private let presenter: VibeFeedbackPresenter
  private let onComplete: (@MainActor (VibeFeedbackDeliveryResult) -> Void)?

  @Environment(\.dismiss) private var dismiss

  @State private var email: String
  @State private var titleText = ""
  @State private var detailsText = ""
  @State private var includeLogs = true
  @State private var pickerItems: [PhotosPickerItem] = []
  @State private var screenshots: [VibePickedScreenshot] = []
  @State private var loadingImages = false
  @State private var isSending = false
  @State private var statusBanner: String?
  @State private var statusIsError = false

  public init(
    config: VibeAgentFeedbackConfig,
    initialEmail: String = "",
    accentColor: Color = .accentColor,
    onSaveEmail: @escaping @MainActor (String) -> Void = { _ in },
    diagnosticLog: VibeDiagnosticLog = .shared,
    presenter: VibeFeedbackPresenter = .shared,
    onComplete: (@MainActor (VibeFeedbackDeliveryResult) -> Void)? = nil
  ) {
    self.config = config
    self.accentColor = accentColor
    self.onSaveEmail = onSaveEmail
    self.diagnosticLog = diagnosticLog
    self.presenter = presenter
    self.onComplete = onComplete
    _email = State(initialValue: initialEmail)
  }

  private var normalizedEmail: String {
    VibeFeedbackPresenter.normalizeEmail(email)
  }

  private var emailValid: Bool {
    VibeFeedbackPresenter.isValidEmail(normalizedEmail)
  }

  /// Toggling diagnostic logs ON intentionally does NOT satisfy the user-content gate.
  private var hasContent: Bool {
    !titleText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      || !detailsText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      || !screenshots.isEmpty
  }

  private var subjectPreview: String {
    VibeFeedbackPresenter.buildSubject(
      projectAlias: config.projectAlias,
      appVersion: config.appVersion,
      title: titleText,
      details: detailsText,
      hasAttachment: !screenshots.isEmpty,
      lang: config.lang
    )
  }

  /// Predicate determining whether the persistent pre-share Gmail hint should be displayed inside
  /// the sheet before tapping Send.
  public nonisolated static func shouldShowPreShareHint(
    canSendMail: Bool,
    includeLogs: Bool,
    screenshotCount: Int
  ) -> Bool {
    !canSendMail && (includeLogs || screenshotCount > 0)
  }

  private var willUseShareSheet: Bool {
    Self.shouldShowPreShareHint(
      canSendMail: presenter.canSendMail,
      includeLogs: includeLogs,
      screenshotCount: screenshots.count
    )
  }

  private func tr(_ key: VibeFeedbackStringKey) -> String {
    VibeFeedbackStrings.tr(key, lang: config.lang)
  }

  public var body: some View {
    NavigationStack {
      Form {
        if let banner = statusBanner {
          Section {
            HStack(alignment: .top, spacing: 10) {
              Image(
                systemName: statusIsError
                  ? "exclamationmark.triangle.fill" : "doc.on.clipboard.fill"
              )
              .foregroundStyle(statusIsError ? Color.red : accentColor)
              .padding(.top, 2)
              Text(banner)
                .font(.footnote)
                .foregroundStyle(.primary)
            }
            .padding(.vertical, 2)
          }
        } else if willUseShareSheet {
          Section {
            HStack(alignment: .top, spacing: 10) {
              Image(systemName: "square.and.arrow.up.on.square")
                .foregroundStyle(accentColor)
                .padding(.top, 2)
              Text(tr(.gmailPreShareHint))
                .font(.footnote)
                .foregroundStyle(.secondary)
            }
            .padding(.vertical, 2)
          }
        }

        Section {
          TextField(VibeFeedbackStrings.placeholderEmail, text: $email)
            .keyboardType(.emailAddress)
            .textContentType(.emailAddress)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .onSubmit(persistEmailIfValid)
        } header: {
          Text(tr(.recipientSectionHeader))
        } footer: {
          if !normalizedEmail.isEmpty && !emailValid {
            Text(tr(.recipientInvalidError))
              .foregroundStyle(.red)
          } else {
            Text(tr(.recipientFooter))
          }
        }

        Section(tr(.titleSectionHeader)) {
          TextField(tr(.titlePlaceholder), text: $titleText)
        }

        Section(tr(.detailsSectionHeader)) {
          TextField(tr(.detailsPlaceholder), text: $detailsText, axis: .vertical)
            .lineLimit(5...12)
        }

        Section {
          let addScreenshotsTitle = tr(.addScreenshots)
          let isLoadingImages = loadingImages
          let pickerAccent = accentColor
          PhotosPicker(
            selection: $pickerItems,
            maxSelectionCount: max(1, Self.maxScreenshots - screenshots.count),
            matching: .images
          ) {
            HStack {
              Label(addScreenshotsTitle, systemImage: "photo.badge.plus")
                .foregroundStyle(pickerAccent)
              Spacer()
              if isLoadingImages {
                ProgressView()
              }
            }
          }
          .disabled(screenshots.count >= Self.maxScreenshots)

          if !screenshots.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
              HStack(spacing: 10) {
                ForEach(screenshots) { shot in
                  ZStack(alignment: .topTrailing) {
                    Image(uiImage: shot.thumbnail)
                      .resizable()
                      .scaledToFill()
                      .frame(width: 72, height: 72)
                      .clipShape(.rect(cornerRadius: 10, style: .continuous))
                    Button {
                      screenshots.removeAll { $0.id == shot.id }
                    } label: {
                      Image(systemName: "xmark.circle.fill")
                        .symbolRenderingMode(.palette)
                        .foregroundStyle(.white, .black.opacity(0.65))
                        .font(.system(size: 20))
                    }
                    .buttonStyle(.plain)
                    .padding(3)
                    .accessibilityLabel(tr(.removeScreenshotAccessibility))
                  }
                }
              }
              .padding(.vertical, 4)
            }
          }
        } header: {
          Text(tr(.attachmentsSectionHeader))
        } footer: {
          Text(tr(.attachmentsFooter))
        }

        Section {
          Toggle(tr(.includeLogsToggle), isOn: $includeLogs)
            .tint(accentColor)
        } footer: {
          Text(tr(.includeLogsFooter))
        }

        Section {
          Text(subjectPreview)
            .font(.caption.monospaced())
            .foregroundStyle(.secondary)
            .textSelection(.enabled)
        } header: {
          Text(tr(.subjectPreviewHeader))
        } footer: {
          if !hasContent {
            Text(tr(.contentRequiredHint))
          }
        }
      }
      .navigationTitle(tr(.sheetTitle))
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(tr(.cancel)) {
            persistEmailIfValid()
            dismiss()
          }
        }
        ToolbarItem(placement: .confirmationAction) {
          Button {
            Task { await sendFeedback() }
          } label: {
            if isSending {
              ProgressView()
            } else {
              Text(tr(.send)).fontWeight(.semibold)
            }
          }
          .tint(accentColor)
          .disabled(!emailValid || !hasContent || loadingImages || isSending)
        }
      }
      .onChange(of: pickerItems) { _, items in
        guard !items.isEmpty else { return }
        Task { await loadPickedImages(items) }
      }
    }
  }

  private func persistEmailIfValid() {
    let clean = normalizedEmail
    if clean.isEmpty || VibeFeedbackPresenter.isValidEmail(clean) {
      onSaveEmail(clean)
    }
  }

  private func loadPickedImages(_ items: [PhotosPickerItem]) async {
    loadingImages = true
    defer {
      loadingImages = false
      pickerItems = []
    }
    let jpegMime = UTType.jpeg.preferredMIMEType ?? "image/jpeg"
    let jpegExt = UTType.jpeg.preferredFilenameExtension ?? "jpg"

    for item in items {
      guard screenshots.count < Self.maxScreenshots else { break }
      guard let rawData = try? await item.loadTransferable(type: Data.self) else { continue }
      let processed: (Data, UIImage)? = await Task.detached(priority: .userInitiated) {
        guard let image = UIImage(data: rawData) else { return nil }
        let jpeg = image.jpegData(compressionQuality: 0.82) ?? rawData
        let thumb = image.preparingThumbnail(of: CGSize(width: 160, height: 160)) ?? image
        return (jpeg, thumb)
      }.value
      if let processed {
        screenshots.append(
          VibePickedScreenshot(
            data: processed.0,
            mimeType: jpegMime,
            fileExtension: jpegExt,
            thumbnail: processed.1
          )
        )
      }
    }
  }

  private func buildEmailBody() -> String {
    var parts: [String] = []
    let cleanTitle = titleText.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanDetails = detailsText.trimmingCharacters(in: .whitespacesAndNewlines)
    if !cleanTitle.isEmpty {
      parts.append("Title: \(cleanTitle)")
    }
    if !cleanDetails.isEmpty {
      parts.append(cleanDetails)
    }

    var meta: [String] = [
      "---",
      "Project: \(config.projectAlias)",
      "App: \(config.appName) v\(config.appVersion)\(config.appBuild.isEmpty ? "" : " (\(config.appBuild))")",
      "Device: \(VibeDiagnosticLog.hardwareModelIdentifier()) (\(ProcessInfo.processInfo.operatingSystemVersionString))",
    ]
    for stateLine in config.stateLinesProvider() {
      let clean = stateLine.trimmingCharacters(in: .whitespacesAndNewlines)
      if !clean.isEmpty {
        meta.append(VibeLogRedactor.redact(clean))
      }
    }
    parts.append(meta.joined(separator: "\n"))
    return parts.joined(separator: "\n\n")
  }

  private func sendFeedback() async {
    let cleanEmail = normalizedEmail
    guard VibeFeedbackPresenter.isValidEmail(cleanEmail) else {
      statusIsError = true
      statusBanner = tr(.recipientInvalidError)
      return
    }
    onSaveEmail(cleanEmail)
    isSending = true
    defer { isSending = false }

    let subject = subjectPreview
    let body = buildEmailBody()

    var attachments: [VibeFeedbackAttachment] = screenshots.enumerated().map { index, shot in
      VibeFeedbackAttachment(
        data: shot.data,
        mimeType: shot.mimeType,
        fileName: "screenshot-\(index + 1).\(shot.fileExtension)"
      )
    }

    if includeLogs {
      let exportContext = VibeDiagnosticExportContext(
        appName: config.appName,
        appSlug: config.appSlug,
        projectAlias: config.projectAlias,
        appVersion: config.appVersion,
        appBuild: config.appBuild,
        subject: subject,
        userTitle: titleText,
        userDescription: detailsText,
        stateLines: config.stateLinesProvider(),
        extraSections: config.extraSectionsProvider()
      )
      let logText = await diagnosticLog.exportRecentLogAsync(context: exportContext)
      let plainMime = UTType.plainText.preferredMIMEType ?? "text/plain"
      let logFileName = VibeDiagnosticLog.makeLogFileName(appSlug: config.appSlug)
      attachments.append(
        VibeFeedbackAttachment(
          data: Data(logText.utf8),
          mimeType: plainMime,
          fileName: logFileName
        )
      )
    }

    // Show the recipient-copied + Gmail share-sheet hint inline BEFORE presenting the share sheet
    // when Apple Mail is not configured and attachments are present.
    if !presenter.canSendMail && !attachments.isEmpty {
      statusIsError = false
      statusBanner = tr(.gmailShareBanner)
    }

    let payload = VibeFeedbackPayload(
      recipient: cleanEmail,
      projectAlias: config.projectAlias,
      subject: subject,
      body: body,
      attachments: attachments
    )
    let result = await presenter.present(payload)
    handleDeliveryResult(result)
  }

  private func handleDeliveryResult(_ result: VibeFeedbackDeliveryResult) {
    onComplete?(result)
    switch result {
    case .mailSent:
      statusIsError = false
      statusBanner = tr(.mailSentBanner)
      dismiss()
    case .mailSavedDraft:
      statusIsError = false
      statusBanner = tr(.mailSavedDraftBanner)
    case .mailCancelled:
      break
    case .mailFailed:
      statusIsError = true
      statusBanner = tr(.mailFailedBanner)
    case .sharedViaActivitySheet:
      statusIsError = false
      statusBanner = tr(.gmailShareBanner)
    case .openedGmailCompose, .openedMailto:
      dismiss()
    case .noEmailAppAvailable:
      statusIsError = true
      statusBanner = tr(.noMailAppBanner)
    case .invalidRecipient:
      statusIsError = true
      statusBanner = tr(.recipientInvalidError)
    }
  }
}
