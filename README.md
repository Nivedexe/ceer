# RECORDu Mobile (Android & iOS)

Ultra-fast mobile screen recorder + touch-first **Mini-CapCut** studio built strictly for **Android and iOS** using zero-copy hardware GPU pipelines (no slow CPU FFmpeg encoding).

## Hardware Architecture

- **Shared Touch UI (`src/`):** React Native + TypeScript non-destructive multi-clip timeline adapted from `OpenCut`'s timeline model:
  - **Cut & Split:** Touch trim handles + instant playhead split (`splitClipAtPlayhead`)
  - **Merge + Add Media:** Append or insert multiple screen recordings and phone gallery/files clips
  - **GPU Motion Blur:** Adjustable `0%–100%` temporal shutter blend (`2–8` GPU ring-buffer frames)
  - **Slow-Mo:** `0.25x–3.0x` speed control with pitch-preserved audio sync
  - **Video & Audio Fades:** Independent smooth cosine S-curve **Video Fade In/Out** and **Audio Fade In/Out** (`0.0s–5.0s`)
  - **Lossless Fast-Path:** Automatically switches to stream transmuxing (no re-encode) when only cuts are used.
- **Android Native Engine (`modules/recordu-engine/android/`):**
  - `ScreenRecordService.kt`: Android 10–16 `MediaProjection` Foreground Service + `VirtualDisplay` -> zero-copy hardware `MediaCodec` surface (30/60/120 FPS) + internal system/game audio (`AudioPlaybackCaptureConfiguration`) mixed with Microphone in hardware AAC.
  - `RecorduTransformer.kt`: Jetpack `Media3 Transformer` (`1.9.1`) composition builder.
  - `MotionBlurAndFadeGlEffect.kt`: OpenGL ES GPU ring-buffer shader blending up to 6 recent GPU frame textures with 0 CPU readback + cosine video fade envelope.
  - `FadeAudioProcessor.kt`: Sample-accurate 16-bit PCM cosine audio fade & volume processor.
- **iOS Native Engine (`modules/recordu-engine/ios/`):**
  - `BroadcastExtension/SampleHandler.swift`: System-wide `ReplayKit` `RPBroadcastSampleHandler` writing full-device video, internal game/app audio, and mic audio via hardware `VideoToolbox` `AVAssetWriter` into `group.com.recordu.shared`.
  - `Module/RecorduCompositor.swift` & `MotionBlurFade.metal`: `AVMutableComposition` + `CVMetalTextureCache` zero-copy `Metal` compute shader for temporal motion blur & video fades + `AVMutableAudioMixInputParameters` audio fade ramps.

## Development & Verification

```bash
# Run TypeScript compiler check
npm run typecheck

# Run timeline engine automated tests
npm test

# Generate native android/ and ios/ directories
npx expo prebuild

# Build Android APK locally
cd android && ./gradlew assembleDebug
```
