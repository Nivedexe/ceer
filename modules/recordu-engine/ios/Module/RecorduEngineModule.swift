import AVFoundation
import ExpoModulesCore
import ReplayKit
import UIKit
import UserNotifications

public final class RecorduEngineModule: Module {
  private let compositor = RecorduCompositor()
  private var inAppWriter: AVAssetWriter?
  private var inAppVideoInput: AVAssetWriterInput?
  private var inAppAppAudioInput: AVAssetWriterInput?
  private var recordingStartedAt: Date?
  private var activeRecordingUrl: URL?

  private var isPausedState = false
  private var pauseStartedAt: Date?
  private var totalPausedSec: Double = 0.0

  private static let appGroupId = "group.com.recordu.shared"

  public func definition() -> ModuleDefinition {
    Name("RecorduEngine")

    Events("onExportProgress", "onRecordingStatus")

    Function("isAvailable") {
      true
    }

    AsyncFunction("requestIosNotificationPermission") { (promise: Promise) in
      UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
        promise.resolve(granted)
      }
    }

    AsyncFunction("canDrawOverlays") {
      // iOS uses Control Center / Dynamic Island ReplayKit Broadcast overlay automatically
      // (which iOS natively excludes from recorded ReplayKit sample buffers!)
      false
    }

    AsyncFunction("requestOverlayPermission") {
      false
    }

    AsyncFunction("setFloatingOverlayEnabled") { (_: Bool, _: Bool) in
      false
    }

    AsyncFunction("isFloatingOverlayEnabled") {
      false
    }

    AsyncFunction("requestPinHomeWidget") {
      false
    }

    AsyncFunction("consumeLaunchShortcutAction") { () -> String? in
      nil
    }

    AsyncFunction("presentIosBroadcastPicker") { (promise: Promise) in
      DispatchQueue.main.async {
        let bundleId =
          (Bundle.main.object(forInfoDictionaryKey: "RecorduBroadcastExtensionBundleId") as? String)
          ?? "com.recordu.mobile.BroadcastExtension"

        let picker = RPSystemBroadcastPickerView(frame: CGRect(x: 0, y: 0, width: 44, height: 44))
        picker.preferredExtension = bundleId
        picker.showsMicrophoneButton = true

        for subview in picker.subviews {
          if let button = subview as? UIButton {
            button.sendActions(for: .allTouchEvents)
            promise.resolve(true)
            return
          }
        }
        promise.resolve(false)
      }
    }

    AsyncFunction("checkPendingBroadcastRecording") { () -> String? in
      guard
        let container = FileManager.default.containerURL(
          forSecurityApplicationGroupIdentifier: Self.appGroupId
        )
      else {
        return nil
      }
      let defaults = UserDefaults(suiteName: Self.appGroupId)
      guard let lastRelPath = defaults?.string(forKey: "lastCompletedBroadcastFile") else {
        return nil
      }
      let fileUrl = container.appendingPathComponent(lastRelPath)
      if FileManager.default.fileExists(atPath: fileUrl.path) {
        defaults?.removeObject(forKey: "lastCompletedBroadcastFile")
        return fileUrl.absoluteString
      }
      return nil
    }

    AsyncFunction("startScreenRecording") { (configJson: String, promise: Promise) in
      let recorder = RPScreenRecorder.shared()
      guard recorder.isAvailable else {
        promise.reject("ERR_UNAVAILABLE", "ReplayKit screen recording is not available on this device.")
        return
      }

      if recorder.isRecording {
        promise.resolve(self.currentStatusMap())
        return
      }

      var enableMic = false
      if let data = configJson.data(using: .utf8),
         let cfg = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        enableMic = (cfg["recordMicrophone"] as? Bool) ?? false
      }
      recorder.isMicrophoneEnabled = enableMic
      self.isPausedState = false
      self.pauseStartedAt = nil
      self.totalPausedSec = 0.0

      let outDir = FileManager.default.temporaryDirectory.appendingPathComponent("recordings", isDirectory: true)
      try? FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)
      let outUrl = outDir.appendingPathComponent("recordu_ios_\(Int(Date().timeIntervalSince1970 * 1000)).mp4")
      try? FileManager.default.removeItem(at: outUrl)

      let screenBounds = UIScreen.main.nativeBounds
      let width = Int(screenBounds.width) & ~1
      let height = Int(screenBounds.height) & ~1

      do {
        let writer = try AVAssetWriter(outputURL: outUrl, fileType: .mp4)
        let videoSettings: [String: Any] = [
          AVVideoCodecKey: AVVideoCodecType.h264,
          AVVideoWidthKey: width,
          AVVideoHeightKey: height,
          AVVideoCompressionPropertiesKey: [
            AVVideoAverageBitRateKey: 16_000_000,
            AVVideoExpectedSourceFrameRateKey: 60
          ]
        ]
        let vIn = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
        vIn.expectsMediaDataInRealTime = true
        if writer.canAdd(vIn) { writer.add(vIn) }

        let audioSettings: [String: Any] = [
          AVFormatIDKey: kAudioFormatMPEG4AAC,
          AVSampleRateKey: 48_000,
          AVNumberOfChannelsKey: 2,
          AVEncoderBitRateKey: 192_000
        ]
        let appAIn = AVAssetWriterInput(mediaType: .audio, outputSettings: audioSettings)
        appAIn.expectsMediaDataInRealTime = true
        if writer.canAdd(appAIn) { writer.add(appAIn) }

        self.inAppWriter = writer
        self.inAppVideoInput = vIn
        self.inAppAppAudioInput = appAIn
        self.activeRecordingUrl = outUrl
        var sessionStarted = false

        recorder.startCapture(handler: { [weak self] sampleBuffer, bufferType, error in
          guard let self = self else { return }
          if error != nil || !CMSampleBufferDataIsReady(sampleBuffer) || self.isPausedState { return }

          let adjusted = Self.offsetSampleBuffer(sampleBuffer, byPausedSeconds: self.totalPausedSec) ?? sampleBuffer

          if writer.status == .unknown && bufferType == .video {
            writer.startWriting()
            writer.startSession(atSourceTime: CMSampleBufferGetPresentationTimeStamp(adjusted))
            sessionStarted = true
          }
          guard sessionStarted && writer.status == .writing else { return }

          switch bufferType {
          case .video:
            if vIn.isReadyForMoreMediaData { vIn.append(adjusted) }
          case .audioApp, .audioMic:
            if appAIn.isReadyForMoreMediaData { appAIn.append(adjusted) }
          @unknown default:
            break
          }
        }, completionHandler: { err in
          if let err = err {
            promise.reject("ERR_REPLAYKIT", err.localizedDescription)
          } else {
            self.recordingStartedAt = Date()
            let payload = self.currentStatusMap()
            self.sendEvent("onRecordingStatus", payload as [String: Any])
            promise.resolve(payload)
          }
        })
      } catch {
        promise.reject("ERR_WRITER", error.localizedDescription)
      }
    }

    AsyncFunction("pauseScreenRecording") { () -> [String: Any?] in
      if RPScreenRecorder.shared().isRecording && !self.isPausedState {
        self.isPausedState = true
        self.pauseStartedAt = Date()
        let payload = self.currentStatusMap()
        self.sendEvent("onRecordingStatus", payload as [String: Any])
        return payload
      }
      return self.currentStatusMap()
    }

    AsyncFunction("resumeScreenRecording") { () -> [String: Any?] in
      if RPScreenRecorder.shared().isRecording && self.isPausedState {
        if let pStart = self.pauseStartedAt {
          self.totalPausedSec += max(0.0, Date().timeIntervalSince(pStart))
        }
        self.pauseStartedAt = nil
        self.isPausedState = false
        let payload = self.currentStatusMap()
        self.sendEvent("onRecordingStatus", payload as [String: Any])
        return payload
      }
      return self.currentStatusMap()
    }

    AsyncFunction("stopScreenRecording") { (promise: Promise) in
      let recorder = RPScreenRecorder.shared()
      guard recorder.isRecording else {
        promise.resolve(["isRecording": false, "isPaused": false, "durationMs": 0])
        return
      }

      if self.isPausedState, let pStart = self.pauseStartedAt {
        self.totalPausedSec += max(0.0, Date().timeIntervalSince(pStart))
      }
      self.isPausedState = false
      self.pauseStartedAt = nil

      let totalWallSec = Date().timeIntervalSince(self.recordingStartedAt ?? Date())
      let elapsedMs = max(500, Int((totalWallSec - self.totalPausedSec) * 1000))

      recorder.stopCapture { [weak self] error in
        guard let self = self else { return }
        if let error = error {
          promise.reject("ERR_STOP", error.localizedDescription)
          return
        }
        self.inAppVideoInput?.markAsFinished()
        self.inAppAppAudioInput?.markAsFinished()
        let outUri = self.activeRecordingUrl?.absoluteString
        self.inAppWriter?.finishWriting {
          let payload: [String: Any?] = [
            "isRecording": false,
            "isPaused": false,
            "durationMs": elapsedMs,
            "outputUri": outUri
          ]
          self.sendEvent("onRecordingStatus", payload as [String: Any])
          promise.resolve(payload)
        }
      }
    }

    AsyncFunction("getRecordingStatus") { () -> [String: Any?] in
      self.currentStatusMap()
    }

    AsyncFunction("exportTimeline") { (payloadJson: String, promise: Promise) in
      self.compositor.exportTimeline(
        payloadJson: payloadJson,
        onProgress: { event in
          self.sendEvent("onExportProgress", event)
        },
        onComplete: { outputUri in
          promise.resolve(outputUri)
        },
        onError: { errMsg in
          promise.reject("ERR_GPU_EXPORT", errMsg)
        }
      )
    }

    AsyncFunction("cancelExport") { () -> Bool in
      self.compositor.cancel()
      return true
    }
  }

  private func currentStatusMap() -> [String: Any?] {
    let isRec = RPScreenRecorder.shared().isRecording
    if !isRec {
      return [
        "isRecording": false,
        "isPaused": false,
        "durationMs": 0,
        "outputUri": activeRecordingUrl?.absoluteString
      ]
    }
    let ongoingPause = (isPausedState && pauseStartedAt != nil) ? Date().timeIntervalSince(pauseStartedAt!) : 0.0
    let activeSec = max(0.0, Date().timeIntervalSince(recordingStartedAt ?? Date()) - totalPausedSec - ongoingPause)
    return [
      "isRecording": true,
      "isPaused": isPausedState,
      "durationMs": Int(activeSec * 1000.0),
      "outputUri": nil
    ]
  }

  private static func offsetSampleBuffer(
    _ sample: CMSampleBuffer,
    byPausedSeconds pausedSec: Double
  ) -> CMSampleBuffer? {
    guard pausedSec > 0.001 else { return sample }
    var count: CMItemCount = 0
    CMSampleBufferGetSampleTimingInfoArray(sample, entryCount: 0, arrayToFill: nil, entriesNeededOut: &count)
    guard count > 0 else { return sample }

    var timings = [CMSampleTimingInfo](
      repeating: CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: .invalid, decodeTimeStamp: .invalid),
      count: count
    )
    CMSampleBufferGetSampleTimingInfoArray(sample, entryCount: count, arrayToFill: &timings, entriesNeededOut: &count)
    let offset = CMTime(seconds: pausedSec, preferredTimescale: 600)

    for i in 0..<timings.count {
      timings[i].presentationTimeStamp = CMTimeSubtract(timings[i].presentationTimeStamp, offset)
      if timings[i].decodeTimeStamp.isValid {
        timings[i].decodeTimeStamp = CMTimeSubtract(timings[i].decodeTimeStamp, offset)
      }
    }

    var copy: CMSampleBuffer?
    CMSampleBufferCreateCopyWithNewTiming(
      allocator: kCFAllocatorDefault,
      sampleBuffer: sample,
      sampleTimingEntryCount: count,
      sampleTimingArray: &timings,
      sampleBufferOut: &copy
    )
    return copy
  }
}
