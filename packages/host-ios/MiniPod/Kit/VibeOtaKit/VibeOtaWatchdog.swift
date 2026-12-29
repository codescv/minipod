import Foundation

/// Monotonic, foreground-only startup watchdog for unconfirmed OTA launches.
///
/// Tracks remaining budget with `ProcessInfo.processInfo.systemUptime` (immune to wall-clock
/// changes), pauses when the host resigns active or enters the background, rejects stale timer
/// callbacks via a monotonic generation token, and stays permanently disarmed after confirmation,
/// reset, or any timeout whose rollback does not require another confirmation cycle.
@MainActor
public final class VibeOtaWatchdog {
  /// Minimum budget preserved across foreground/background pauses so the WebView has time to boot
  /// and invoke `notifyAppReady()` after resuming.
  public static let defaultMinimumResumeSeconds: TimeInterval = 1.0

  /// Monotonic clock returning seconds since an arbitrary boot epoch.
  public typealias Clock = @MainActor () -> TimeInterval

  /// Cancels a previously scheduled watchdog callback.
  public typealias Cancel = @MainActor () -> Void

  /// Schedules `action` to execute on the main actor after `delay` seconds.
  public typealias Scheduler =
    @MainActor (_ delay: TimeInterval, _ action: @escaping @MainActor () -> Void) -> Cancel

  public static let monotonicUptimeClock: Clock = {
    ProcessInfo.processInfo.systemUptime
  }

  public static let mainQueueScheduler: Scheduler = { delay, action in
    let workItem = DispatchWorkItem {
      MainActor.assumeIsolated {
        action()
      }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: workItem)
    return {
      workItem.cancel()
    }
  }

  public let timeoutSeconds: TimeInterval
  public let minimumResumeSeconds: TimeInterval
  public var onTimeout: (@MainActor () -> Void)?

  public private(set) var isDisarmed: Bool
  public private(set) var remainingSeconds: TimeInterval
  public var isArmed: Bool { cancelPending != nil }

  private let clock: Clock
  private let scheduler: Scheduler
  private var armedAt: TimeInterval?
  private var cancelPending: Cancel?
  private var generation: UInt64 = 0

  public init(
    needsConfirmation: Bool,
    timeoutSeconds: TimeInterval,
    minimumResumeSeconds: TimeInterval = VibeOtaWatchdog.defaultMinimumResumeSeconds,
    clock: @escaping Clock = VibeOtaWatchdog.monotonicUptimeClock,
    scheduler: @escaping Scheduler = VibeOtaWatchdog.mainQueueScheduler,
    onTimeout: (@MainActor () -> Void)? = nil
  ) {
    let sanitizedTimeout = timeoutSeconds.isFinite && timeoutSeconds > 0 ? timeoutSeconds : 0
    let sanitizedMinimum =
      minimumResumeSeconds.isFinite && minimumResumeSeconds > 0 ? minimumResumeSeconds : 0
    self.timeoutSeconds = sanitizedTimeout
    self.minimumResumeSeconds = sanitizedMinimum
    self.clock = clock
    self.scheduler = scheduler
    self.onTimeout = onTimeout
    if needsConfirmation && sanitizedTimeout > 0 {
      self.isDisarmed = false
      self.remainingSeconds = sanitizedTimeout
    } else {
      self.isDisarmed = true
      self.remainingSeconds = 0
    }
  }

  /// Creates a watchdog bound directly to `VibeOtaManager.rollbackUnconfirmedLaunch(reason:)`.
  public convenience init(
    manager: VibeOtaManager,
    needsConfirmation: Bool,
    reason: String = "watchdog-timeout",
    minimumResumeSeconds: TimeInterval = VibeOtaWatchdog.defaultMinimumResumeSeconds,
    clock: @escaping Clock = VibeOtaWatchdog.monotonicUptimeClock,
    scheduler: @escaping Scheduler = VibeOtaWatchdog.mainQueueScheduler,
    onRollback: @escaping @MainActor (VibeOtaRollbackResult) -> Void
  ) {
    self.init(
      needsConfirmation: needsConfirmation,
      timeoutSeconds: manager.config.watchdogTimeoutSeconds,
      minimumResumeSeconds: minimumResumeSeconds,
      clock: clock,
      scheduler: scheduler
    )
    bindRollback(manager: manager, reason: reason, onRollback: onRollback)
  }

  isolated deinit {
    cancelPendingWork()
  }

  /// Binds `onTimeout` to roll back an unconfirmed launch via `manager`.
  ///
  /// When `rollbackUnconfirmedLaunch(reason:)` reports `rolledBack == false`, the watchdog stays
  /// permanently disarmed so subsequent foreground activations never re-arm a zombie timer. When
  /// `rolledBack == true`, `onRollback` runs and the watchdog re-arms only if the rollback target
  /// still requires confirmation.
  public func bindRollback(
    manager: VibeOtaManager,
    reason: String = "watchdog-timeout",
    onRollback: @escaping @MainActor (VibeOtaRollbackResult) -> Void
  ) {
    onTimeout = { [weak self] in
      let result = manager.rollbackUnconfirmedLaunch(reason: reason)
      guard result.rolledBack else { return }
      onRollback(result)
      if result.needsConfirmation {
        self?.rearm(timeoutSeconds: manager.config.watchdogTimeoutSeconds)
      }
    }
  }

  /// Arms the watchdog for the remaining budget if it is active and not already scheduled.
  public func armIfNeeded() {
    guard !isDisarmed, remainingSeconds > 0, cancelPending == nil else { return }
    generation &+= 1
    let expectedGeneration = generation
    let delay = remainingSeconds
    armedAt = clock()
    let cancel = scheduler(delay) { [weak self] in
      self?.handleTimerFired(expectedGeneration: expectedGeneration)
    }
    if generation == expectedGeneration {
      cancelPending = cancel
    } else {
      cancel()
    }
  }

  /// Pauses an armed watchdog and deducts monotonic foreground elapsed time from the remaining
  /// budget.
  public func pause() {
    guard cancelPending != nil else { return }
    let elapsed: TimeInterval
    if let armedAt {
      let delta = clock() - armedAt
      elapsed = delta.isFinite ? max(0, delta) : 0
    } else {
      elapsed = 0
    }
    let floor = min(minimumResumeSeconds, remainingSeconds)
    remainingSeconds = max(floor, remainingSeconds - elapsed)
    cancelPendingWork()
  }

  /// Permanently cancels the watchdog and clears any remaining budget so future `armIfNeeded()`
  /// calls become no-ops unless `rearm(timeoutSeconds:)` is invoked explicitly.
  public func disarm() {
    isDisarmed = true
    remainingSeconds = 0
    cancelPendingWork()
  }

  /// Resets the watchdog with a fresh budget and arms it immediately (e.g. after rolling back to a
  /// previous OTA bundle that still needs confirmation).
  public func rearm(timeoutSeconds overrideTimeout: TimeInterval? = nil) {
    let nextTimeout = overrideTimeout ?? timeoutSeconds
    cancelPendingWork()
    guard nextTimeout.isFinite, nextTimeout > 0 else {
      isDisarmed = true
      remainingSeconds = 0
      return
    }
    isDisarmed = false
    remainingSeconds = nextTimeout
    armIfNeeded()
  }

  private func cancelPendingWork() {
    generation &+= 1
    armedAt = nil
    let cancel = cancelPending
    cancelPending = nil
    cancel?()
  }

  private func handleTimerFired(expectedGeneration: UInt64) {
    guard !isDisarmed, generation == expectedGeneration else { return }
    generation &+= 1
    cancelPending = nil
    armedAt = nil
    remainingSeconds = 0
    isDisarmed = true
    onTimeout?()
  }
}
