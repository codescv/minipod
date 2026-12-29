// Copyright 2026 Google LLC

import Foundation

/// Single-language UI locale supported across all Vibe iOS apps.
public enum VibeFeedbackLang: String, CaseIterable, Codable, Hashable, Sendable {
  case zh
  case en
  case ja

  /// Resolves an explicit language code (`"zh"`, `"zh-Hans"`, `"ja"`, `"en"`, etc.).
  public static func from(code: String?) -> VibeFeedbackLang {
    let lower = (code ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if lower.hasPrefix("zh") { return .zh }
    if lower.hasPrefix("ja") { return .ja }
    if lower.hasPrefix("en") { return .en }
    return resolve()
  }

  /// Resolves system preferred languages (`zh*` -> `.zh`, `ja*` -> `.ja`, else `.en`).
  public static func resolve(
    preferredLanguages: [String] = Locale.preferredLanguages
  ) -> VibeFeedbackLang {
    guard let first = preferredLanguages.first?.lowercased() else { return .en }
    if first.hasPrefix("zh") { return .zh }
    if first.hasPrefix("ja") { return .ja }
    return .en
  }
}

/// String keys for shared Vibe Agent Feedback UI and delivery banners.
public enum VibeFeedbackStringKey: String, CaseIterable, Sendable {
  case sheetTitle
  case cancel
  case send
  case sending
  case recipientSectionHeader
  case recipientFooter
  case recipientInvalidError
  case titleSectionHeader
  case titlePlaceholder
  case detailsSectionHeader
  case detailsPlaceholder
  case attachmentsSectionHeader
  case addScreenshots
  case removeScreenshotAccessibility
  case attachmentsFooter
  case includeLogsToggle
  case includeLogsFooter
  case subjectPreviewHeader
  case contentRequiredHint
  case gmailPreShareHint
  case gmailShareBanner
  case gmailShareToastShort
  case mailSentBanner
  case mailSavedDraftBanner
  case mailFailedBanner
  case noMailAppBanner
  case defaultSummary
  case attachmentOnlySummary
}

/// Strict single-language (`zh` / `en` / `ja`) localized strings for `VibeFeedbackKit`.
public enum VibeFeedbackStrings {
  /// Non-localized placeholder email shown in recipient fields (never a personal email).
  public static let placeholderEmail = "agent@example.com"

  /// Returns the localized string for `key` strictly in `lang`.
  public static func tr(_ key: VibeFeedbackStringKey, lang: VibeFeedbackLang) -> String {
    switch key {
    case .sheetTitle:
      switch lang {
      case .zh: return "发送反馈给 Agent"
      case .en: return "Send Feedback to Agent"
      case .ja: return "Agent へフィードバックを送信"
      }
    case .cancel:
      switch lang {
      case .zh: return "取消"
      case .en: return "Cancel"
      case .ja: return "キャンセル"
      }
    case .send:
      switch lang {
      case .zh: return "发送"
      case .en: return "Send"
      case .ja: return "送信"
      }
    case .sending:
      switch lang {
      case .zh: return "正在准备…"
      case .en: return "Preparing…"
      case .ja: return "準備中…"
      }
    case .recipientSectionHeader:
      switch lang {
      case .zh: return "接收邮箱"
      case .en: return "Recipient Email"
      case .ja: return "送信先メールアドレス"
      }
    case .recipientFooter:
      switch lang {
      case .zh: return "仅保存在本机，用于发送反馈邮件。"
      case .en: return "Saved locally on this device for sending feedback emails."
      case .ja: return "フィードバック送信のため、この端末内にのみ保存されます。"
      }
    case .recipientInvalidError:
      switch lang {
      case .zh: return "请输入有效的邮箱地址。"
      case .en: return "Please enter a valid email address."
      case .ja: return "有効なメールアドレスを入力してください。"
      }
    case .titleSectionHeader:
      switch lang {
      case .zh: return "标题"
      case .en: return "Title"
      case .ja: return "タイトル"
      }
    case .titlePlaceholder:
      switch lang {
      case .zh: return "简要描述问题或建议"
      case .en: return "Briefly summarize the issue or suggestion"
      case .ja: return "問題や提案を簡潔に入力"
      }
    case .detailsSectionHeader:
      switch lang {
      case .zh: return "详细说明"
      case .en: return "Details"
      case .ja: return "詳細"
      }
    case .detailsPlaceholder:
      switch lang {
      case .zh: return "补充复现步骤、期望行为或其他上下文…"
      case .en: return "Add steps to reproduce, expected behavior, or extra context…"
      case .ja: return "再現手順、期待される動作、補足情報などを入力…"
      }
    case .attachmentsSectionHeader:
      switch lang {
      case .zh: return "截图附件"
      case .en: return "Screenshots"
      case .ja: return "スクリーンショット"
      }
    case .addScreenshots:
      switch lang {
      case .zh: return "添加截图"
      case .en: return "Add Screenshots"
      case .ja: return "スクリーンショットを追加"
      }
    case .removeScreenshotAccessibility:
      switch lang {
      case .zh: return "移除截图"
      case .en: return "Remove screenshot"
      case .ja: return "スクリーンショットを削除"
      }
    case .attachmentsFooter:
      switch lang {
      case .zh: return "最多附加 6 张截图，发送时将随邮件一起附带。"
      case .en: return "Attach up to 6 screenshots to include with your feedback."
      case .ja: return "スクリーンショットは最大6枚まで添付できます。"
      }
    case .includeLogsToggle:
      switch lang {
      case .zh: return "附带最近约 10 分钟诊断日志"
      case .en: return "Attach recent ~10 min diagnostic logs"
      case .ja: return "直近約10分間の診断ログを添付"
      }
    case .includeLogsFooter:
      switch lang {
      case .zh: return "日志仅暂存于内存，日常不写入磁盘；发送时会自动脱敏密码与令牌。"
      case .en:
        return
          "Logs stay in memory with zero routine disk writes; passwords and tokens are automatically redacted."
      case .ja: return "ログはメモリ内にのみ保持され通常時はディスクに書き込まれません。パスワードやトークンは自動的にマスクされます。"
      }
    case .subjectPreviewHeader:
      switch lang {
      case .zh: return "邮件主题预览"
      case .en: return "Subject Preview"
      case .ja: return "件名プレビュー"
      }
    case .contentRequiredHint:
      switch lang {
      case .zh: return "请先输入标题、详细说明或添加截图。"
      case .en: return "Enter a title, details, or attach a screenshot first."
      case .ja: return "タイトル、詳細、またはスクリーンショットを入力してください。"
      }
    case .gmailPreShareHint:
      switch lang {
      case .zh: return "未配置系统邮箱，发送时将自动复制接收邮箱并打开分享面板：请选择 Gmail，粘贴收件人并确认主题。"
      case .en:
        return
          "Apple Mail is not configured. Tapping Send copies the recipient email and opens the share sheet — select Gmail, paste To:, and confirm Subject."
      case .ja: return "標準メールが未設定のため、送信時に送信先メールアドレスをコピーして共有シートを開きます。Gmail を選び、宛先に貼り付けて件名を確認してください。"
      }
    case .gmailShareBanner:
      switch lang {
      case .zh: return "已复制接收邮箱，请在分享面板中选择 Gmail，粘贴收件人并确认主题。"
      case .en:
        return
          "Recipient email copied — select Gmail in the share sheet, paste To:, and confirm Subject."
      case .ja: return "送信先メールアドレスをコピーしました。共有シートで Gmail を選び、宛先に貼り付けて件名を確認してください。"
      }
    case .gmailShareToastShort:
      switch lang {
      case .zh: return "已复制接收邮箱，请在 Gmail 中粘贴收件人。"
      case .en: return "Recipient email copied — paste into To: in Gmail."
      case .ja: return "送信先メールアドレスをコピーしました。Gmail の宛先に貼り付けてください。"
      }
    case .mailSentBanner:
      switch lang {
      case .zh: return "反馈已发送。"
      case .en: return "Feedback sent."
      case .ja: return "フィードバックを送信しました。"
      }
    case .mailSavedDraftBanner:
      switch lang {
      case .zh: return "反馈已保存为草稿。"
      case .en: return "Feedback saved as draft."
      case .ja: return "フィードバックを下書きに保存しました。"
      }
    case .mailFailedBanner:
      switch lang {
      case .zh: return "邮件发送失败，请重试。"
      case .en: return "Failed to send email. Please try again."
      case .ja: return "メールの送信に失敗しました。もう一度お試しください。"
      }
    case .noMailAppBanner:
      switch lang {
      case .zh: return "未能打开邮件应用，请安装 Gmail 或配置系统邮箱。"
      case .en: return "Could not open an email app. Please install Gmail or configure Apple Mail."
      case .ja: return "メールアプリを開けませんでした。Gmail をインストールするか、標準メールを設定してください。"
      }
    case .defaultSummary:
      switch lang {
      case .zh: return "应用反馈"
      case .en: return "App Feedback"
      case .ja: return "アプリフィードバック"
      }
    case .attachmentOnlySummary:
      switch lang {
      case .zh: return "截图反馈"
      case .en: return "Screenshot Feedback"
      case .ja: return "スクリーンショットフィードバック"
      }
    }
  }
}
