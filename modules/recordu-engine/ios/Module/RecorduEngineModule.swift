import AVFoundation
import ExpoModulesCore
import ReplayKit
import UIKit

public final class RecorduEngineModule: Module {
  private let compositor = RecorduCompositor()
  private var inAppWriter: AVAssetWriter?
  private var inAppVideoInput: AVAssetWriterInput?
  private var inAppMicInput: AVAssetWriterInput?
  private var inAppAppAudioInput: AVAssetWriterInput?
  private var recordingStartedAt: Date?
  private var activeRecordingUrl: URL?

  private static let appGroupId = "group.com.recordu.shared"

  public func definition() -> ModuleDefinition {
    Name("RecorduEngine")

    Events("onExportProgress", "onRecordingStatus")

    Function("isAvailable") {
      true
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
        promise.resolve([
          "isRecording": true,
          "durationMs": Int((Date().timeIntervalSince(self.recordingStartedAt ?? Date())) * 1000)
        ])
        return
      }

      var enableMic = false
      if let data = configJson.data(using: .utf8),
         let cfg = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        enableMic = (cfg["recordMicrophone"] as? Bool) ?? false
      }
      recorder.isMicrophoneEnabled = enableMic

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

        recorder.startCapture(handler: { sampleBuffer, bufferType, error in
          if error != nil || !CMSampleBufferDataIsReady(sampleBuffer) { return }
          if writer.status == .unknown && bufferType == .video {
            writer.startWriting()
            writer.startSession(atSourceTime: CMSampleBufferGetPresentationTimeStamp(sampleBuffer))
            sessionStarted = true
          }
          guard sessionStarted && writer.status == .writing else { return }

          switch bufferType {
          case .video:
            if vIn.isReadyForMoreMediaData { vIn.append(sampleBuffer) }
          case .audioApp, .audioMic:
            if appAIn.isReadyForMoreMediaData { appAIn.append(sampleBuffer) }
          @unknown default:
            break
          }
        }, completionHandler: { err in
          if let err = err {
            promise.reject("ERR_REPLAYKIT", err.localizedDescription)
          } else {
            self.recordingStartedAt = Date()
            self.sendEvent("onRecordingStatus", ["isRecording": true, "durationMs": 0])
            promise.resolve(["isRecording": true, "durationMs": 0])
          }
        })
      } catch {
        promise.reject("ERR_WRITER", error.localizedDescription)
      }
    }

    AsyncFunction("stopScreenRecording") { (promise: Promise) in
      let recorder = RPScreenRecorder.shared()
      guard recorder.isRecording else {
        promise.resolve(["isRecording": false, "durationMs": 0])
        return
      }

      let elapsedMs = Int(Date().timeIntervalSince(self.recordingStartedAt ?? Date()) * 1000)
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
            "durationMs": elapsedMs,
            "outputUri": outUri
          ]
          self.sendEvent("onRecordingStatus", payload as [String: Any])
          promise.resolve(payload)
        }
      }
    }

    AsyncFunction("getRecordingStatus") { () -> [String: Any?] in
      let isRec = RPScreenRecorder.shared().isRecording
      let dur = isRec ? Int(Date().timeIntervalSince(self.recordingStartedAt ?? Date()) * 1000) : 0
      return [
        "isRecording": isRec,
        "durationMs": dur,
        "outputUri": self.activeRecordingUrl?.absoluteString
      ]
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
}
