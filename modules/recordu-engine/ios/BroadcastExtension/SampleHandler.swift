import AVFoundation
import ReplayKit

/// System-wide iOS Broadcast Upload Extension (`RPBroadcastSampleHandler`) allowing RECORDu
/// to record games, home screen, and any third-party app at 60/120 FPS via hardware VideoToolbox.
final class SampleHandler: RPBroadcastSampleHandler {
  private static let appGroupId = "group.com.recordu.shared"

  private var assetWriter: AVAssetWriter?
  private var videoInput: AVAssetWriterInput?
  private var appAudioInput: AVAssetWriterInput?
  private var micAudioInput: AVAssetWriterInput?
  private var sessionStarted = false
  private var relativeOutputPath: String?
  private var isBroadcastPaused = false
  private var pauseStartedAt: Date?
  private var totalPausedSec: Double = 0.0

  override func broadcastStarted(withSetupInfo setupInfo: [String: NSObject]?) {
    guard
      let container = FileManager.default.containerURL(
        forSecurityApplicationGroupIdentifier: Self.appGroupId
      )
    else {
      finishBroadcastWithError(
        NSError(
          domain: "RecorduBroadcast",
          code: -1,
          userInfo: [NSLocalizedDescriptionKey: "Shared App Group container unavailable."]
        )
      )
      return
    }

    let recDir = container.appendingPathComponent("recordings", isDirectory: true)
    try? FileManager.default.createDirectory(at: recDir, withIntermediateDirectories: true)

    let filename = "broadcast_\(Int(Date().timeIntervalSince1970 * 1000)).mp4"
    let relPath = "recordings/\(filename)"
    let outputUrl = container.appendingPathComponent(relPath)
    try? FileManager.default.removeItem(at: outputUrl)
    relativeOutputPath = relPath

    let bounds = UIScreen.main.nativeBounds
    let width = Int(bounds.width) & ~1
    let height = Int(bounds.height) & ~1

    do {
      let writer = try AVAssetWriter(outputURL: outputUrl, fileType: .mp4)

      let videoSettings: [String: Any] = [
        AVVideoCodecKey: AVVideoCodecType.h264,
        AVVideoWidthKey: width,
        AVVideoHeightKey: height,
        AVVideoCompressionPropertiesKey: [
          AVVideoAverageBitRateKey: 16_000_000,
          AVVideoExpectedSourceFrameRateKey: 60,
          AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel
        ]
      ]
      let vInput = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
      vInput.expectsMediaDataInRealTime = true
      if writer.canAdd(vInput) { writer.add(vInput) }

      let audioSettings: [String: Any] = [
        AVFormatIDKey: kAudioFormatMPEG4AAC,
        AVSampleRateKey: 48_000,
        AVNumberOfChannelsKey: 2,
        AVEncoderBitRateKey: 192_000
      ]
      let sysAInput = AVAssetWriterInput(mediaType: .audio, outputSettings: audioSettings)
      sysAInput.expectsMediaDataInRealTime = true
      if writer.canAdd(sysAInput) { writer.add(sysAInput) }

      let micAInput = AVAssetWriterInput(mediaType: .audio, outputSettings: audioSettings)
      micAInput.expectsMediaDataInRealTime = true
      if writer.canAdd(micAInput) { writer.add(micAInput) }

      assetWriter = writer
      videoInput = vInput
      appAudioInput = sysAInput
      micAudioInput = micAInput
      sessionStarted = false
    } catch {
      finishBroadcastWithError(error)
    }
  }

  override func broadcastPaused() {
    isBroadcastPaused = true
    pauseStartedAt = Date()
  }

  override func broadcastResumed() {
    if let pStart = pauseStartedAt {
      totalPausedSec += max(0.0, Date().timeIntervalSince(pStart))
    }
    pauseStartedAt = nil
    isBroadcastPaused = false
  }

  override func processSampleBuffer(
    _ sampleBuffer: CMSampleBuffer,
    with sampleBufferType: RPSampleBufferType
  ) {
    guard !isBroadcastPaused, CMSampleBufferDataIsReady(sampleBuffer), let writer = assetWriter else { return }

    if writer.status == .unknown && sampleBufferType == .video {
      writer.startWriting()
      writer.startSession(atSourceTime: CMSampleBufferGetPresentationTimeStamp(sampleBuffer))
      sessionStarted = true
    }

    guard sessionStarted && writer.status == .writing else { return }

    switch sampleBufferType {
    case .video:
      if videoInput?.isReadyForMoreMediaData == true {
        videoInput?.append(sampleBuffer)
      }
    case .audioApp:
      if appAudioInput?.isReadyForMoreMediaData == true {
        appAudioInput?.append(sampleBuffer)
      }
    case .audioMic:
      if micAudioInput?.isReadyForMoreMediaData == true {
        micAudioInput?.append(sampleBuffer)
      }
    @unknown default:
      break
    }
  }

  override func broadcastFinished() {
    let semaphore = DispatchSemaphore(value: 0)
    videoInput?.markAsFinished()
    appAudioInput?.markAsFinished()
    micAudioInput?.markAsFinished()

    assetWriter?.finishWriting { [weak self] in
      if let rel = self?.relativeOutputPath {
        let defaults = UserDefaults(suiteName: Self.appGroupId)
        defaults?.set(rel, forKey: "lastCompletedBroadcastFile")
        defaults?.synchronize()
      }
      semaphore.signal()
    }
    _ = semaphore.wait(timeout: .now() + 4.0)
  }
}
