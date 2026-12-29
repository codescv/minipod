import AVFoundation
import Foundation
import UIKit
import WebKit
/// Full-screen, edge-to-edge `WKWebView` running the exact `@minipod/ui` + `@minipod/core` +
/// `CapacitorPlatformHost` bundle (`Resources/www`, the same `packages/host-android/www` the
/// Android APK ships) on the Capacitor 8 iOS bridge.
@MainActor
public final class MiniPodWebViewController: UIViewController, UIGestureRecognizerDelegate {
  /// MiniPod charcoal (`#1b2023`), the same window background as the Android `MainActivity`.
  public static let backgroundColor = UIColor(
    red: 0x1B / 255.0, green: 0x20 / 255.0, blue: 0x23 / 255.0, alpha: 1)

  public let bridge: CapacitorBridge
  public let schemeHandler: CapacitorSchemeHandler
  public let bundledAssets: CapacitorWebAssetResolver
  public let otaManager: VibeOtaManager
  public let otaLaunch: VibeOtaLaunchDecision
  public let otaWatchdog: VibeOtaWatchdog
  public let filesystem: CapacitorFilesystem
  public let miniPod: MiniPodPlugin
  public let ota: MiniPodOtaPlugin
  public let app: AppPlugin
  public private(set) var webView: WKWebView!
  private var observers: [NSObjectProtocol] = []
  private var lastInsets: UIEdgeInsets?

  /// Builds the bridge with every plugin the web bundle uses.
  /// - Parameter integratesWithSystem: `false` keeps the media engine off `AVAudioSession`,
  ///   Now Playing and remote commands (unit tests).
  public init(
    bundles: [Bundle]? = nil, dataRoot: URL? = nil, defaults: UserDefaults = .standard,
    integratesWithSystem: Bool = true, otaManager: VibeOtaManager? = nil,
    secretStore: MiniPodSecretStore = KeychainMiniPodSecretStore()
  ) {
    var searchBundles = bundles ?? [Bundle.main, Bundle(for: CapacitorBridge.self)]
    if searchBundles.isEmpty { searchBundles = [Bundle.main] }
    let bundled = CapacitorWebAssetResolver(bundles: searchBundles)
    let filesystem: CapacitorFilesystem
    if let fs = try? CapacitorFilesystem(dataRoot: dataRoot) {
      filesystem = fs
    } else {
      // Application Support unavailable (should not happen): fall back to tmp so the UI loads.
      filesystem = try! CapacitorFilesystem(
        dataRoot: FileManager.default.temporaryDirectory.appendingPathComponent("MiniPodData"))
    }
    let resolvedOtaManager =
      otaManager
      ?? MiniPodOtaConfig.makeManager(otaRoot: MiniPodOtaConfig.defaultOtaRoot(dataRoot: dataRoot))
    let launchDecision = resolvedOtaManager.prepareLaunch()
    // Keep `native-bridge.js` on the signed App Bundle (`bundled`), while isolating OTA web assets
    // strictly to the verified OTA directory (never mixing new/old Vite chunks).
    let schemeAssets: CapacitorWebAssetResolver =
      launchDecision.otaDirectory.map {
        CapacitorWebAssetResolver(roots: [$0], flatFallbackBundles: [])
      } ?? bundled

    self.bundledAssets = bundled
    self.otaManager = resolvedOtaManager
    self.otaLaunch = launchDecision
    self.otaWatchdog = VibeOtaWatchdog(
      needsConfirmation: launchDecision.needsConfirmation,
      timeoutSeconds: resolvedOtaManager.config.watchdogTimeoutSeconds)
    self.filesystem = filesystem
    self.bridge = CapacitorBridge(assets: bundled)
    self.schemeHandler = CapacitorSchemeHandler(
      assets: schemeAssets, dataRoot: filesystem.dataRoot)
    self.app = AppPlugin()
    self.miniPod = MiniPodPlugin(
      dataRoot: filesystem.dataRoot, defaults: defaults, integratesWithSystem: integratesWithSystem,
      secretStore: secretStore)
    self.ota = MiniPodOtaPlugin(manager: resolvedOtaManager)
    super.init(nibName: nil, bundle: nil)

    self.ota.onDisarmWatchdog = { [weak self] in
      self?.otaWatchdog.disarm()
    }
    self.otaWatchdog.bindRollback(manager: resolvedOtaManager) { [weak self] rb in
      self?.applyOtaRollback(rb)
    }

    MiniPodWebViewController.registerPlugins(
      on: bridge, filesystem: filesystem, app: app, miniPod: miniPod, ota: ota, defaults: defaults,
      secretStore: secretStore)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  isolated deinit {
    otaWatchdog.disarm()
    observers.forEach { NotificationCenter.default.removeObserver($0) }
  }

  public func invalidate() {
    otaWatchdog.disarm()
    observers.forEach { NotificationCenter.default.removeObserver($0) }
    observers.removeAll()
    miniPod.invalidate()
  }

  private func applyOtaRollback(_ rb: VibeOtaRollbackResult) {
    bridge.clearAllPluginListeners()
    schemeHandler.assets =
      rb.targetDirectory.map {
        CapacitorWebAssetResolver(roots: [$0], flatFallbackBundles: [])
      } ?? bundledAssets
    if let url = URL(string: CapacitorServer.serverURL + "/") {
      webView?.load(VibeOtaHostHelpers.makeNoCacheReloadRequest(url: url))
    }
  }

  /// `MiniPod`, `MiniPodOta`, `App`, `Preferences`, `Filesystem`, `CapacitorCookies`.
  /// `CapacitorHttp` is intentionally omitted because all app HTTP goes through `MiniPod.http`.
  public static func registerPlugins(
    on bridge: CapacitorBridge, filesystem: CapacitorFilesystem, app: AppPlugin,
    miniPod: MiniPodPlugin, ota: MiniPodOtaPlugin? = nil, defaults: UserDefaults = .standard,
    secretStore: MiniPodSecretStore = KeychainMiniPodSecretStore()
  ) {
    bridge.register(miniPod)
    if let ota { bridge.register(ota) }
    bridge.register(app)
    bridge.register(PreferencesPlugin(defaults: defaults, secretStore: secretStore))
    bridge.register(FilesystemPlugin(filesystem: filesystem))
    bridge.register(CapacitorCookiesPlugin())
  }

  public override func loadView() {
    let config = bridge.makeConfiguration(schemeHandler: schemeHandler)
    let initialBounds = CGRect(x: 0, y: 0, width: 390, height: 844)
    let webView = WKWebView(frame: initialBounds, configuration: config)
    webView.isOpaque = false
    webView.backgroundColor = MiniPodWebViewController.backgroundColor
    webView.scrollView.backgroundColor = MiniPodWebViewController.backgroundColor
    webView.scrollView.contentInsetAdjustmentBehavior = .never
    webView.scrollView.bounces = false
    webView.scrollView.alwaysBounceVertical = false
    webView.allowsBackForwardNavigationGestures = false
    webView.allowsLinkPreview = false
    if #available(iOS 16.4, *) { webView.isInspectable = true }
    webView.uiDelegate = bridge
    webView.navigationDelegate = bridge
    bridge.webView = webView
    bridge.viewController = self
    self.webView = webView
    let container = UIView(frame: initialBounds)
    container.backgroundColor = MiniPodWebViewController.backgroundColor
    webView.frame = container.bounds
    webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    container.addSubview(webView)
    view = container
  }

  public override func viewDidLoad() {
    super.viewDidLoad()
    // Spoken-word playback keeps running with the screen locked (`UIBackgroundModes: audio`).
    try? AVAudioSession.sharedInstance().setCategory(
      .playback, mode: .spokenAudio, policy: .longFormAudio)
    let center = NotificationCenter.default
    for name in [
      UIResponder.keyboardDidShowNotification, UIResponder.keyboardDidHideNotification,
      UIResponder.keyboardDidChangeFrameNotification,
    ] {
      observers.append(
        center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
          MainActor.assumeIsolated { self?.syncSafeArea() }
        })
    }
    observers.append(
      center.addObserver(
        forName: UIApplication.willResignActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.otaWatchdog.pause() }
      })
    observers.append(
      center.addObserver(
        forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.otaWatchdog.pause() }
      })
    observers.append(
      center.addObserver(
        forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated {
          self?.syncSafeArea(force: true)
          self?.otaWatchdog.armIfNeeded()
        }
      })
    // Android system Back ≙ left-edge swipe: `window.__minipodHandleBack()` closes sheets /
    // pops the in-app route stack.
    let edge = UIScreenEdgePanGestureRecognizer(
      target: self, action: #selector(handleBackSwipe(_:)))
    edge.edges = .left
    edge.delegate = self
    view.addGestureRecognizer(edge)

    otaWatchdog.armIfNeeded()
    webView.load(URLRequest(url: URL(string: CapacitorServer.serverURL + "/")!))
  }

  @objc private func handleBackSwipe(_ gesture: UIScreenEdgePanGestureRecognizer) {
    guard gesture.state == .ended else { return }
    webView.evaluateJavaScript(MiniPodWebViewController.backJS, completionHandler: nil)
  }

  public func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
  ) -> Bool { true }

  nonisolated static let backJS =
    "(function(){try{return typeof window.__minipodHandleBack==='function'?Boolean(window.__minipodHandleBack()):false;}catch(e){return false;}})()"

  public override func viewSafeAreaInsetsDidChange() {
    super.viewSafeAreaInsetsDidChange()
    syncSafeArea()
  }

  public override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    syncSafeArea()
  }

  public override func viewWillTransition(
    to size: CGSize, with coordinator: any UIViewControllerTransitionCoordinator
  ) {
    super.viewWillTransition(to: size, with: coordinator)
    coordinator.animate(alongsideTransition: nil) { [weak self] _ in
      self?.syncSafeArea(force: true)
    }
  }

  /// Pushes the current safe-area insets into `--m-safe-*` / `--safe-area-inset-*` (Android
  /// `MainActivity.syncSafeAreaCssVars`); the CSS falls back to `env(safe-area-inset-*)`.
  public func syncSafeArea(force: Bool = false) {
    guard isViewLoaded, let webView else { return }
    var insets = view.safeAreaInsets
    if insets == .zero { insets = webView.safeAreaInsets }
    if !force, insets == lastInsets, !webView.isLoading { return }
    lastInsets = insets
    webView.evaluateJavaScript(
      CapacitorBridgeScript.safeAreaJS(
        top: insets.top, right: insets.right, bottom: insets.bottom, left: insets.left),
      completionHandler: nil)
  }

  /// Dark text in Light appearance, light text in Dark (the web UI follows `color-scheme`).
  public override var preferredStatusBarStyle: UIStatusBarStyle { .default }

  // MARK: - Deep links

  /// Routes an opened URL (podcast schemes, OPML files) into the web layer.
  public func open(url: URL) {
    miniPod.handleOpenURL(url)
  }
}
