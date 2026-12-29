import UIKit
/// Window scene delegate for MiniPod ("Podcasts"), adopting the `UIScene` lifecycle required by the
/// iOS 27 SDK (Xcode 27+) while remaining compatible with iOS 17+.
@MainActor
@objc(MiniPodSceneDelegate)
final class MiniPodSceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?
  private var controller: MiniPodWebViewController?

  func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene else { return }
    VibeDiagnosticLog.shared.installCrashHandler(storageSubdir: "MiniPod")
    let appInfo = AppPlugin.info()
    let version = (appInfo["version"] as? String) ?? AppPlugin.fallbackVersion
    let build = (appInfo["build"] as? String) ?? AppPlugin.fallbackBuild
    VibeDiagnosticLog.shared.log("APP", "Scene willConnect v\(version) (\(build))")
    let controller = MiniPodWebViewController()
    self.controller = controller
    if let url = connectionOptions.urlContexts.first?.url {
      controller.app.launchURL = url
    }
    let window = UIWindow(windowScene: windowScene)
    window.backgroundColor = MiniPodWebViewController.backgroundColor
    window.rootViewController = controller
    window.makeKeyAndVisible()
    self.window = window
    for context in connectionOptions.urlContexts {
      controller.open(url: context.url)
    }
  }

  func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
    for context in URLContexts {
      controller?.open(url: context.url)
    }
  }

  func sceneDidBecomeActive(_ scene: UIScene) {
    controller?.syncSafeArea(force: true)
  }
}
