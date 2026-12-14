import AVFoundation
import CoreVideo
import Foundation
import Metal

final class RecorduClipInstruction: NSObject, AVVideoCompositionInstructionProtocol {
  var timeRange: CMTimeRange
  var enablePostProcessing: Bool = false
  var containsTweening: Bool = true
  var requiredSourceTrackIDs: [NSValue]?
  var passthroughTrackID: CMPersistentTrackID = kCMPersistentTrackID_Invalid

  let sourceTrackID: CMPersistentTrackID
  let motionBlurStrength: Float
  let motionBlurFrames: Int
  let videoFadeInSec: Double
  let videoFadeOutSec: Double

  init(
    timeRange: CMTimeRange,
    sourceTrackID: CMPersistentTrackID,
    motionBlurStrength: Float,
    motionBlurFrames: Int,
    videoFadeInSec: Double,
    videoFadeOutSec: Double
  ) {
    self.timeRange = timeRange
    self.sourceTrackID = sourceTrackID
    self.requiredSourceTrackIDs = [NSNumber(value: sourceTrackID)]
    self.motionBlurStrength = motionBlurStrength
    self.motionBlurFrames = max(1, min(6, motionBlurFrames))
    self.videoFadeInSec = videoFadeInSec
    self.videoFadeOutSec = videoFadeOutSec
    super.init()
  }
}

private struct MetalBlurUniforms {
  var w0: Float
  var w1: Float
  var w2: Float
  var w3: Float
  var w4: Float
  var w5: Float
  var fadeFactor: Float
  var activeFrames: Int32
}

final class RecorduMetalVideoCompositor: NSObject, AVVideoCompositing {
  var sourcePixelBufferAttributes: [String: Any]? = [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
    kCVPixelBufferMetalCompatibilityKey as String: true
  ]

  var requiredPixelBufferAttributesForRenderContext: [String: Any] = [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
    kCVPixelBufferMetalCompatibilityKey as String: true
  ]

  private let renderQueue = DispatchQueue(label: "com.recordu.metal.compositor")
  private let device: MTLDevice? = MTLCreateSystemDefaultDevice()
  private var commandQueue: MTLCommandQueue?
  private var computePipeline: MTLComputePipelineState?
  private var textureCache: CVMetalTextureCache?
  private var historyRing: [MTLTexture] = []
  private var activeClipStartSec: Double = -1.0

  override init() {
    super.init()
    guard let dev = device else { return }
    commandQueue = dev.makeCommandQueue()
    CVMetalTextureCacheCreate(kCFAllocatorDefault, nil, dev, nil, &textureCache)

    if let library = try? dev.makeLibrary(source: Self.mslKernelSource, options: nil),
       let fn = library.makeFunction(name: "motionBlurAndFadeKernel") {
      computePipeline = try? dev.makeComputePipelineState(function: fn)
    }
  }

  func renderContextChanged(_ newRenderContext: AVVideoCompositionRenderContext) {}

  func startRequest(_ request: AVAsynchronousVideoCompositionRequest) {
    renderQueue.async { [weak self] in
      guard let self = self else {
        request.finishCancelledRequest()
        return
      }
      guard
        let instruction = request.videoCompositionInstruction as? RecorduClipInstruction,
        let srcBuffer = request.sourceFrame(byTrackID: instruction.sourceTrackID),
        let outBuffer = request.renderContext.newPixelBuffer(),
        let dev = self.device,
        let queue = self.commandQueue,
        let pipeline = self.computePipeline,
        let cache = self.textureCache
      else {
        request.finish(with: NSError(domain: "RecorduMetal", code: -1))
        return
      }

      let clipStart = CMTimeGetSeconds(instruction.timeRange.start)
      if abs(clipStart - self.activeClipStartSec) > 0.001 {
        self.historyRing.removeAll()
        self.activeClipStartSec = clipStart
      }

      let width = CVPixelBufferGetWidth(srcBuffer)
      let height = CVPixelBufferGetHeight(srcBuffer)

      var srcCvTex: CVMetalTexture?
      var dstCvTex: CVMetalTexture?
      CVMetalTextureCacheCreateTextureFromImage(
        kCFAllocatorDefault, cache, srcBuffer, nil, .bgra8Unorm, width, height, 0, &srcCvTex
      )
      CVMetalTextureCacheCreateTextureFromImage(
        kCFAllocatorDefault, cache, outBuffer, nil, .bgra8Unorm, width, height, 0, &dstCvTex
      )

      guard
        let sCv = srcCvTex, let srcTex = CVMetalTextureGetTexture(sCv),
        let dCv = dstCvTex, let dstTex = CVMetalTextureGetTexture(dCv),
        let cmdBuf = queue.makeCommandBuffer(),
        let encoder = cmdBuf.makeComputeCommandEncoder()
      else {
        request.finish(with: NSError(domain: "RecorduMetal", code: -2))
        return
      }

      // Compute smooth cosine S-curve video fade envelope
      let currentSec = CMTimeGetSeconds(request.compositionTime)
      let clipDurSec = max(0.001, CMTimeGetSeconds(instruction.timeRange.duration))
      let localSec = max(0.0, currentSec - clipStart)
      var fade: Double = 1.0

      if instruction.videoFadeInSec > 0.0 && localSec < instruction.videoFadeInSec {
        let t = min(1.0, max(0.0, localSec / instruction.videoFadeInSec))
        fade = min(fade, 0.5 - 0.5 * cos(Double.pi * t))
      }
      let remSec = max(0.0, clipDurSec - localSec)
      if instruction.videoFadeOutSec > 0.0 && remSec < instruction.videoFadeOutSec {
        let t = min(1.0, max(0.0, remSec / instruction.videoFadeOutSec))
        fade = min(fade, 0.5 - 0.5 * cos(Double.pi * t))
      }

      let maxSamples = instruction.motionBlurStrength > 0.02 ? instruction.motionBlurFrames : 1
      let usableHistory = min(maxSamples - 1, self.historyRing.count)
      let decay = min(0.92, max(0.2, 0.35 + 0.55 * instruction.motionBlurStrength))

      var rawWeights = [Float](repeating: 0, count: 6)
      rawWeights[0] = 1.0
      var wSum: Float = 1.0
      var running: Float = 1.0
      for idx in 0..<usableHistory {
        running *= decay
        rawWeights[idx + 1] = running
        wSum += running
      }
      for idx in 0..<6 {
        rawWeights[idx] /= wSum
      }

      var uniforms = MetalBlurUniforms(
        w0: rawWeights[0],
        w1: rawWeights[1],
        w2: rawWeights[2],
        w3: rawWeights[3],
        w4: rawWeights[4],
        w5: rawWeights[5],
        fadeFactor: Float(fade),
        activeFrames: Int32(1 + usableHistory)
      )

      encoder.setComputePipelineState(pipeline)
      encoder.setTexture(srcTex, index: 0)
      for hIdx in 0..<5 {
        let hTex = hIdx < usableHistory ? self.historyRing[hIdx] : srcTex
        encoder.setTexture(hTex, index: hIdx + 1)
      }
      encoder.setTexture(dstTex, index: 6)
      encoder.setBytes(&uniforms, length: MemoryLayout<MetalBlurUniforms>.stride, index: 0)

      let tgSize = MTLSize(width: 16, height: 16, depth: 1)
      let tgCount = MTLSize(
        width: (width + 15) / 16,
        height: (height + 15) / 16,
        depth: 1
      )
      encoder.dispatchThreadgroups(tgCount, threadsPerThreadgroup: tgSize)
      encoder.endEncoding()

      // Snapshot current texture into GPU ring buffer if motion blur is active
      if maxSamples > 1 {
        let desc = MTLTextureDescriptor.texture2DDescriptor(
          pixelFormat: .bgra8Unorm,
          width: width,
          height: height,
          mipmapped: false
        )
        desc.usage = [.shaderRead, .shaderWrite]
        if let copyTex = dev.makeTexture(descriptor: desc),
           let blit = cmdBuf.makeBlitCommandEncoder() {
          blit.copy(
            from: srcTex,
            sourceSlice: 0,
            sourceLevel: 0,
            sourceOrigin: MTLOrigin(x: 0, y: 0, z: 0),
            sourceSize: MTLSize(width: width, height: height, depth: 1),
            to: copyTex,
            destinationSlice: 0,
            destinationLevel: 0,
            destinationOrigin: MTLOrigin(x: 0, y: 0, z: 0)
          )
          blit.endEncoding()
          self.historyRing.insert(copyTex, at: 0)
          if self.historyRing.count > 5 {
            self.historyRing.removeLast()
          }
        }
      }

      cmdBuf.commit()
      cmdBuf.waitUntilCompleted()
      request.finish(withComposedVideoFrame: outBuffer)
    }
  }

  func cancelAllPendingVideoCompositionRequests() {
    renderQueue.sync {
      historyRing.removeAll()
    }
  }

  private static let mslKernelSource = """
  #include <metal_stdlib>
  using namespace metal;

  struct MetalBlurUniforms {
      float w0; float w1; float w2; float w3; float w4; float w5;
      float fadeFactor;
      int activeFrames;
  };

  kernel void motionBlurAndFadeKernel(
      texture2d<float, access::read> tex0 [[texture(0)]],
      texture2d<float, access::read> hist0 [[texture(1)]],
      texture2d<float, access::read> hist1 [[texture(2)]],
      texture2d<float, access::read> hist2 [[texture(3)]],
      texture2d<float, access::read> hist3 [[texture(4)]],
      texture2d<float, access::read> hist4 [[texture(5)]],
      texture2d<float, access::write> outTex [[texture(6)]],
      constant MetalBlurUniforms &u [[buffer(0)]],
      uint2 gid [[thread_position_in_grid]]
  ) {
      if (gid.x >= outTex.get_width() || gid.y >= outTex.get_height()) return;
      float4 accum = tex0.read(gid) * u.w0;
      if (u.activeFrames > 1) accum += hist0.read(gid) * u.w1;
      if (u.activeFrames > 2) accum += hist1.read(gid) * u.w2;
      if (u.activeFrames > 3) accum += hist2.read(gid) * u.w3;
      if (u.activeFrames > 4) accum += hist3.read(gid) * u.w4;
      if (u.activeFrames > 5) accum += hist4.read(gid) * u.w5;
      outTex.write(float4(accum.rgb * u.fadeFactor, accum.a), gid);
  }
  """
}

final class RecorduCompositor {
  private var activeSession: AVAssetExportSession?
  private var progressTimer: Timer?

  func exportTimeline(
    payloadJson: String,
    onProgress: @escaping ([String: Any]) -> Void,
    onComplete: @escaping (String) -> Void,
    onError: @escaping (String) -> Void
  ) {
    guard
      let data = payloadJson.data(using: .utf8),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let clips = root["clips"] as? [[String: Any]],
      !clips.isEmpty
    else {
      onError("Invalid or empty timeline export payload.")
      return
    }

    let useLossless = (root["useLosslessTransmux"] as? Bool) ?? false
    let settings = (root["exportSettings"] as? [String: Any]) ?? [:]
    let targetFps = (settings["targetFps"] as? Int) ?? 60

    let composition = AVMutableComposition()
    guard
      let compVideoTrack = composition.addMutableTrack(
        withMediaType: .video,
        preferredTrackID: kCMPersistentTrackID_Invalid
      )
    else {
      onError("Unable to create video track in AVMutableComposition.")
      return
    }
    let compAudioTrack = composition.addMutableTrack(
      withMediaType: .audio,
      preferredTrackID: kCMPersistentTrackID_Invalid
    )

    var cursor = CMTime.zero
    var instructions: [RecorduClipInstruction] = []
    let audioParams = AVMutableAudioMixInputParameters(track: compAudioTrack)
    var hasCustomAudioMix = false
    var renderSize = CGSize(width: 1080, height: 1920)

    for clip in clips {
      guard
        let uriStr = clip["sourceUri"] as? String,
        let url = URL(string: uriStr) ?? Optional(URL(fileURLWithPath: uriStr))
      else { continue }

      let asset = AVURLAsset(url: url)
      guard let srcVideo = asset.tracks(withMediaType: .video).first else { continue }
      if cursor == .zero {
        let transformed = srcVideo.naturalSize.applying(srcVideo.preferredTransform)
        renderSize = CGSize(width: abs(transformed.width), height: abs(transformed.height))
      }

      let trimStartMs = (clip["trimStartMs"] as? Double) ?? 0
      let trimEndMs = (clip["trimEndMs"] as? Double) ?? (CMTimeGetSeconds(asset.duration) * 1000.0)
      let speed = max(0.25, min(4.0, (clip["speed"] as? Double) ?? 1.0))
      let motionBlur = Float((clip["motionBlur"] as? Double) ?? 0.0)
      let motionBlurFrames = (clip["motionBlurFrames"] as? Int) ?? 1
      let vFadeInSec = ((clip["videoFadeInMs"] as? Double) ?? 0.0) / 1000.0
      let vFadeOutSec = ((clip["videoFadeOutMs"] as? Double) ?? 0.0) / 1000.0
      let aFadeInSec = ((clip["audioFadeInMs"] as? Double) ?? 0.0) / 1000.0
      let aFadeOutSec = ((clip["audioFadeOutMs"] as? Double) ?? 0.0) / 1000.0
      let volume = Float((clip["volume"] as? Double) ?? 1.0)
      let muted = (clip["muted"] as? Bool) ?? false

      let srcStart = CMTime(seconds: trimStartMs / 1000.0, preferredTimescale: 600)
      let srcDur = CMTime(seconds: max(0.05, (trimEndMs - trimStartMs) / 1000.0), preferredTimescale: 600)
      let srcRange = CMTimeRange(start: srcStart, duration: srcDur)

      do {
        try compVideoTrack.insertTimeRange(srcRange, of: srcVideo, at: cursor)
      } catch {
        onError("Failed inserting video clip: \(error.localizedDescription)")
        return
      }

      if !muted, let srcAudio = asset.tracks(withMediaType: .audio).first, let cAudio = compAudioTrack {
        try? cAudio.insertTimeRange(srcRange, of: srcAudio, at: cursor)
      }

      let scaledDuration = CMTime(
        seconds: CMTimeGetSeconds(srcDur) / speed,
        preferredTimescale: 600
      )

      if abs(speed - 1.0) > 0.005 {
        let insertedRange = CMTimeRange(start: cursor, duration: srcDur)
        compVideoTrack.scaleTimeRange(insertedRange, toDuration: scaledDuration)
        compAudioTrack?.scaleTimeRange(insertedRange, toDuration: scaledDuration)
      }

      let finalClipRange = CMTimeRange(start: cursor, duration: scaledDuration)
      instructions.append(
        RecorduClipInstruction(
          timeRange: finalClipRange,
          sourceTrackID: compVideoTrack.trackID,
          motionBlurStrength: motionBlur,
          motionBlurFrames: motionBlurFrames,
          videoFadeInSec: vFadeInSec,
          videoFadeOutSec: vFadeOutSec
        )
      )

      if muted {
        audioParams.setVolume(0.0, at: cursor)
        hasCustomAudioMix = true
      } else {
        if aFadeInSec > 0.0 {
          let fadeInDur = CMTime(seconds: min(aFadeInSec, CMTimeGetSeconds(scaledDuration)), preferredTimescale: 600)
          audioParams.setVolumeRamp(
            fromStartVolume: 0.0,
            toEndVolume: volume,
            timeRange: CMTimeRange(start: cursor, duration: fadeInDur)
          )
          hasCustomAudioMix = true
        } else if abs(volume - 1.0) > 0.01 {
          audioParams.setVolume(volume, at: cursor)
          hasCustomAudioMix = true
        }

        if aFadeOutSec > 0.0 {
          let clipSec = CMTimeGetSeconds(scaledDuration)
          let actualOut = min(aFadeOutSec, clipSec)
          let fadeOutStart = CMTimeAdd(cursor, CMTime(seconds: clipSec - actualOut, preferredTimescale: 600))
          let fadeOutDur = CMTime(seconds: actualOut, preferredTimescale: 600)
          audioParams.setVolumeRamp(
            fromStartVolume: volume,
            toEndVolume: 0.0,
            timeRange: CMTimeRange(start: fadeOutStart, duration: fadeOutDur)
          )
          hasCustomAudioMix = true
        }
      }

      cursor = CMTimeAdd(cursor, scaledDuration)
    }

    let preset = useLossless ? AVAssetExportPresetPassthrough : AVAssetExportPresetHighestQuality
    guard let exporter = AVAssetExportSession(asset: composition, presetName: preset) else {
      onError("Failed to initialize AVAssetExportSession.")
      return
    }

    let outDir = FileManager.default.temporaryDirectory.appendingPathComponent("exports", isDirectory: true)
    try? FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)
    let outUrl = outDir.appendingPathComponent("recordu_\(Int(Date().timeIntervalSince1970 * 1000)).mp4")
    try? FileManager.default.removeItem(at: outUrl)

    exporter.outputURL = outUrl
    exporter.outputFileType = .mp4
    exporter.shouldOptimizeForNetworkUse = true

    if !useLossless {
      let videoComp = AVMutableVideoComposition()
      videoComp.customVideoCompositorClass = RecorduMetalVideoCompositor.self
      videoComp.renderSize = renderSize
      videoComp.frameDuration = CMTime(value: 1, timescale: CMTimeScale(targetFps))
      videoComp.instructions = instructions
      exporter.videoComposition = videoComp

      if hasCustomAudioMix {
        let mix = AVMutableAudioMix()
        mix.inputParameters = [audioParams]
        exporter.audioMix = mix
      }
    }

    activeSession = exporter
    let startedAt = Date()
    onProgress(["progress": 0.02, "phase": "preparing"])

    DispatchQueue.main.async {
      self.progressTimer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in
        let p = Double(exporter.progress)
        onProgress([
          "progress": min(0.99, p),
          "phase": p > 0.92 ? "muxing" : "rendering_gpu",
          "elapsedMs": Int(Date().timeIntervalSince(startedAt) * 1000.0)
        ])
      }
    }

    exporter.exportAsynchronously { [weak self] in
      DispatchQueue.main.async {
        self?.progressTimer?.invalidate()
        self?.progressTimer = nil
      }
      self?.activeSession = nil

      switch exporter.status {
      case .completed:
        let uri = outUrl.absoluteString
        onProgress([
          "progress": 1.0,
          "phase": "completed",
          "outputUri": uri,
          "elapsedMs": Int(Date().timeIntervalSince(startedAt) * 1000.0)
        ])
        onComplete(uri)
      case .cancelled:
        onError("Export cancelled.")
      default:
        let err = exporter.error?.localizedDescription ?? "AVFoundation Metal export failed."
        onProgress(["progress": 0.0, "phase": "error", "errorMessage": err])
        onError(err)
      }
    }
  }

  func cancel() {
    progressTimer?.invalidate()
    progressTimer = nil
    activeSession?.cancelExport()
    activeSession = nil
  }
}
