import UIKit
/// MiniPod ("Podcasts") iOS: a Capacitor 8 shell around the shared `@minipod/ui` web app (the
/// same bundle as the Android APK and the Web build), so discovery, subscriptions, queue,
/// downloads, sync and settings match Android exactly; playback, downloads, documents and
/// HTTP run natively through the `MiniPod` plugin.
@main
final class MiniPodAppDelegate: UIResponder, UIApplicationDelegate {
  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    application.beginReceivingRemoteControlEvents()
    return true
  }

  func application(
    _ application: UIApplication,
    configurationForConnecting connectingSceneSession: UISceneSession,
    options: UIScene.ConnectionOptions
  ) -> UISceneConfiguration {
    let config = UISceneConfiguration(
      name: "Default Configuration", sessionRole: connectingSceneSession.role)
    config.delegateClass = MiniPodSceneDelegate.self
    return config
  }
}
