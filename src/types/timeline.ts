export type CaptureFps = 30 | 60 | 120;
export type CaptureResolution = '720p' | '1080p' | 'native';
export type CountdownSeconds = 0 | 3 | 5;

export interface RecordingConfig {
  fps: CaptureFps;
  resolution: CaptureResolution;
  recordSystemAudio: boolean;
  recordMicrophone: boolean;
  bitrateMbps: number;
  countdownSec?: CountdownSeconds;
  autoMinimizeOnStart?: boolean;
  hideOverlayDuringRecord?: boolean;
  shakeToStop?: boolean;
}

export interface RecordingStatus {
  isRecording: boolean;
  isPaused?: boolean;
  isCountdown?: boolean;
  countdownRemaining?: number;
  durationMs: number;
  outputUri?: string;
  fps?: number;
  width?: number;
  height?: number;
}

export interface TimelineClip {
  id: string;
  name: string;
  sourceUri: string;
  mediaType: 'video' | 'audio';
  sourceDurationMs: number;
  trimStartMs: number;
  trimEndMs: number;
  /** Playback speed multiplier: < 1.0 = Slow-Mo (e.g., 0.25x, 0.5x), > 1.0 = Fast-Forward */
  speed: number;
  /** GPU temporal frame-blending shutter strength: 0.0 (off) to 1.0 (ultra cinematic blur) */
  motionBlur: number;
  /** Video fade-in duration in output timeline milliseconds (0 - 5000ms) */
  videoFadeInMs: number;
  /** Video fade-out duration in output timeline milliseconds (0 - 5000ms) */
  videoFadeOutMs: number;
  /** Audio fade-in duration in output timeline milliseconds (0 - 5000ms) */
  audioFadeInMs: number;
  /** Audio fade-out duration in output timeline milliseconds (0 - 5000ms) */
  audioFadeOutMs: number;
  /** Linear audio gain multiplier: 0.0 to 2.0 (1.0 = 100%) */
  volume: number;
  muted: boolean;
  width?: number;
  height?: number;
  fps?: number;
}

export interface TimelineSpan {
  clip: TimelineClip;
  clipIndex: number;
  timelineStartMs: number;
  timelineEndMs: number;
  effectiveDurationMs: number;
}

export interface PlayheadEvaluation {
  clip: TimelineClip;
  clipIndex: number;
  localOffsetMs: number;
  sourcePositionMs: number;
  liveVideoOpacity: number;
  liveAudioGain: number;
}

export interface ExportSettings {
  targetFps: 30 | 60;
  resolution: '720p' | '1080p' | 'source';
  codec: 'h264' | 'hevc';
  bitrateMbps: number;
}

export interface TimelineProject {
  id: string;
  title: string;
  clips: TimelineClip[];
  audioOverlays: TimelineClip[];
  exportSettings: ExportSettings;
}

export interface NativeExportPayload {
  projectId: string;
  useLosslessTransmux: boolean;
  exportSettings: ExportSettings;
  clips: {
    id: string;
    sourceUri: string;
    trimStartMs: number;
    trimEndMs: number;
    effectiveDurationMs: number;
    speed: number;
    motionBlur: number;
    motionBlurFrames: number;
    videoFadeInMs: number;
    videoFadeOutMs: number;
    audioFadeInMs: number;
    audioFadeOutMs: number;
    volume: number;
    muted: boolean;
  }[];
  audioOverlays: {
    id: string;
    sourceUri: string;
    trimStartMs: number;
    trimEndMs: number;
    audioFadeInMs: number;
    audioFadeOutMs: number;
    volume: number;
  }[];
}

export interface ExportProgressEvent {
  progress: number; // 0.0 to 1.0
  phase: 'preparing' | 'rendering_gpu' | 'muxing' | 'completed' | 'error';
  outputUri?: string;
  elapsedMs?: number;
  errorMessage?: string;
}
