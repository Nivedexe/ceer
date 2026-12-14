import type {
  ExportSettings,
  NativeExportPayload,
  PlayheadEvaluation,
  TimelineClip,
  TimelineProject,
  TimelineSpan,
} from '../types/timeline';

export const MIN_CLIP_SOURCE_MS = 200;
export const MIN_SPEED = 0.25;
export const MAX_SPEED = 4.0;
export const MAX_FADE_MS = 5000;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Computes the post-speed duration of a clip on the output timeline.
 * Slow-Mo (e.g. 0.5x) doubles the effective duration on the timeline.
 */
export function getClipEffectiveDurationMs(clip: TimelineClip): number {
  const safeSpeed = clamp(clip.speed, MIN_SPEED, MAX_SPEED);
  const rawSpanMs = Math.max(MIN_CLIP_SOURCE_MS, clip.trimEndMs - clip.trimStartMs);
  return Math.max(50, Math.round(rawSpanMs / safeSpeed));
}

/**
 * Ensures fade-in + fade-out never exceed the clip's effective output duration.
 */
export function normalizeClipFades(clip: TimelineClip): TimelineClip {
  const effectiveDurationMs = getClipEffectiveDurationMs(clip);
  let videoFadeInMs = clamp(Math.round(clip.videoFadeInMs), 0, Math.min(MAX_FADE_MS, effectiveDurationMs));
  let videoFadeOutMs = clamp(Math.round(clip.videoFadeOutMs), 0, Math.min(MAX_FADE_MS, effectiveDurationMs));

  if (videoFadeInMs + videoFadeOutMs > effectiveDurationMs && effectiveDurationMs > 0) {
    const scale = effectiveDurationMs / (videoFadeInMs + videoFadeOutMs);
    videoFadeInMs = Math.floor(videoFadeInMs * scale);
    videoFadeOutMs = Math.floor(videoFadeOutMs * scale);
  }

  let audioFadeInMs = clamp(Math.round(clip.audioFadeInMs), 0, Math.min(MAX_FADE_MS, effectiveDurationMs));
  let audioFadeOutMs = clamp(Math.round(clip.audioFadeOutMs), 0, Math.min(MAX_FADE_MS, effectiveDurationMs));

  if (audioFadeInMs + audioFadeOutMs > effectiveDurationMs && effectiveDurationMs > 0) {
    const scale = effectiveDurationMs / (audioFadeInMs + audioFadeOutMs);
    audioFadeInMs = Math.floor(audioFadeInMs * scale);
    audioFadeOutMs = Math.floor(audioFadeOutMs * scale);
  }

  return {
    ...clip,
    videoFadeInMs,
    videoFadeOutMs,
    audioFadeInMs,
    audioFadeOutMs,
  };
}

export function createTimelineClip(params: {
  id?: string;
  name: string;
  sourceUri: string;
  sourceDurationMs: number;
  mediaType?: 'video' | 'audio';
  width?: number;
  height?: number;
  fps?: number;
}): TimelineClip {
  const duration = Math.max(MIN_CLIP_SOURCE_MS, Math.round(params.sourceDurationMs));
  return {
    id: params.id ?? `clip_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    name: params.name,
    sourceUri: params.sourceUri,
    mediaType: params.mediaType ?? 'video',
    sourceDurationMs: duration,
    trimStartMs: 0,
    trimEndMs: duration,
    speed: 1.0,
    motionBlur: 0,
    videoFadeInMs: 0,
    videoFadeOutMs: 0,
    audioFadeInMs: 0,
    audioFadeOutMs: 0,
    volume: 1.0,
    muted: false,
    width: params.width,
    height: params.height,
    fps: params.fps,
  };
}

export function getTimelineSpans(clips: TimelineClip[]): TimelineSpan[] {
  let cursorMs = 0;
  return clips.map((clip, clipIndex) => {
    const effectiveDurationMs = getClipEffectiveDurationMs(clip);
    const span: TimelineSpan = {
      clip,
      clipIndex,
      timelineStartMs: cursorMs,
      timelineEndMs: cursorMs + effectiveDurationMs,
      effectiveDurationMs,
    };
    cursorMs += effectiveDurationMs;
    return span;
  });
}

export function getTotalProjectDurationMs(clips: TimelineClip[]): number {
  const spans = getTimelineSpans(clips);
  return spans.length > 0 ? spans[spans.length - 1].timelineEndMs : 0;
}

/**
 * Smooth cosine S-curve (0.0 -> 1.0) matching cinematic video/audio fade envelopes.
 */
export function evaluateSmoothFadeEnvelope(
  localOffsetMs: number,
  effectiveDurationMs: number,
  fadeInMs: number,
  fadeOutMs: number
): number {
  if (effectiveDurationMs <= 0) return 1.0;
  let factor = 1.0;

  if (fadeInMs > 0 && localOffsetMs < fadeInMs) {
    const t = clamp(localOffsetMs / fadeInMs, 0, 1);
    factor = Math.min(factor, 0.5 - 0.5 * Math.cos(Math.PI * t));
  }

  const remainingMs = effectiveDurationMs - localOffsetMs;
  if (fadeOutMs > 0 && remainingMs < fadeOutMs) {
    const t = clamp(remainingMs / fadeOutMs, 0, 1);
    factor = Math.min(factor, 0.5 - 0.5 * Math.cos(Math.PI * t));
  }

  return clamp(factor, 0, 1);
}

/**
 * Evaluates which clip sits under the global timeline playhead, plus real-time
 * video fade opacity and audio fade gain for live 60fps mobile preview.
 */
export function evaluatePlayhead(
  clips: TimelineClip[],
  playheadMs: number
): PlayheadEvaluation | null {
  const spans = getTimelineSpans(clips);
  if (spans.length === 0) return null;

  const totalMs = spans[spans.length - 1].timelineEndMs;
  const clampedPlayhead = clamp(playheadMs, 0, totalMs);

  const activeSpan =
    spans.find(
      (s, idx) =>
        clampedPlayhead >= s.timelineStartMs &&
        (clampedPlayhead < s.timelineEndMs || idx === spans.length - 1)
    ) ?? spans[spans.length - 1];

  const { clip, clipIndex, timelineStartMs, effectiveDurationMs } = activeSpan;
  const localOffsetMs = clamp(clampedPlayhead - timelineStartMs, 0, effectiveDurationMs);
  const sourcePositionMs = clamp(
    clip.trimStartMs + Math.round(localOffsetMs * clip.speed),
    clip.trimStartMs,
    clip.trimEndMs
  );

  const liveVideoOpacity = evaluateSmoothFadeEnvelope(
    localOffsetMs,
    effectiveDurationMs,
    clip.videoFadeInMs,
    clip.videoFadeOutMs
  );

  const audioEnvelope = evaluateSmoothFadeEnvelope(
    localOffsetMs,
    effectiveDurationMs,
    clip.audioFadeInMs,
    clip.audioFadeOutMs
  );
  const liveAudioGain = clip.muted ? 0 : clamp(clip.volume * audioEnvelope, 0, 2.0);

  return {
    clip,
    clipIndex,
    localOffsetMs,
    sourcePositionMs,
    liveVideoOpacity,
    liveAudioGain,
  };
}

/**
 * Splits the clip located at `playheadMs` into two consecutive clips (CapCut Split tool).
 */
export function splitClipAtPlayhead(
  clips: TimelineClip[],
  playheadMs: number,
  generateId?: () => string
): TimelineClip[] {
  const evalResult = evaluatePlayhead(clips, playheadMs);
  if (!evalResult) return clips;

  const { clip, clipIndex, sourcePositionMs } = evalResult;
  const leftSpanMs = sourcePositionMs - clip.trimStartMs;
  const rightSpanMs = clip.trimEndMs - sourcePositionMs;

  if (leftSpanMs < MIN_CLIP_SOURCE_MS || rightSpanMs < MIN_CLIP_SOURCE_MS) {
    // Too close to clip boundary to split cleanly
    return clips;
  }

  const nextId =
    generateId?.() ?? `${clip.id}_part_${Math.random().toString(36).slice(2, 6)}`;

  const leftClip = normalizeClipFades({
    ...clip,
    name: `${clip.name} (1)`,
    trimEndMs: sourcePositionMs,
    videoFadeOutMs: 0,
    audioFadeOutMs: 0,
  });

  const rightClip = normalizeClipFades({
    ...clip,
    id: nextId,
    name: `${clip.name} (2)`,
    trimStartMs: sourcePositionMs,
    videoFadeInMs: 0,
    audioFadeInMs: 0,
  });

  const updated = [...clips];
  updated.splice(clipIndex, 1, leftClip, rightClip);
  return updated;
}

/**
 * Trims a clip's in/out handles safely within its underlying source media bounds.
 */
export function trimClip(
  clips: TimelineClip[],
  clipId: string,
  newTrimStartMs: number,
  newTrimEndMs: number
): TimelineClip[] {
  return clips.map((clip) => {
    if (clip.id !== clipId) return clip;
    const clampedStart = clamp(
      Math.round(newTrimStartMs),
      0,
      Math.max(0, clip.sourceDurationMs - MIN_CLIP_SOURCE_MS)
    );
    const clampedEnd = clamp(
      Math.round(newTrimEndMs),
      clampedStart + MIN_CLIP_SOURCE_MS,
      clip.sourceDurationMs
    );
    return normalizeClipFades({
      ...clip,
      trimStartMs: clampedStart,
      trimEndMs: clampedEnd,
    });
  });
}

/**
 * Merges / adds one or more newly recorded or gallery-imported clips onto the timeline.
 */
export function mergeClipsIntoTimeline(
  clips: TimelineClip[],
  incomingClips: TimelineClip[],
  insertAfterClipId?: string | null
): TimelineClip[] {
  if (incomingClips.length === 0) return clips;
  const normalizedIncoming = incomingClips.map(normalizeClipFades);
  if (!insertAfterClipId) {
    return [...clips, ...normalizedIncoming];
  }
  const idx = clips.findIndex((c) => c.id === insertAfterClipId);
  if (idx === -1) {
    return [...clips, ...normalizedIncoming];
  }
  const updated = [...clips];
  updated.splice(idx + 1, 0, ...normalizedIncoming);
  return updated;
}

export function removeClipFromTimeline(clips: TimelineClip[], clipId: string): TimelineClip[] {
  return clips.filter((c) => c.id !== clipId);
}

export function reorderTimelineClips(
  clips: TimelineClip[],
  fromIndex: number,
  toIndex: number
): TimelineClip[] {
  if (
    fromIndex < 0 ||
    fromIndex >= clips.length ||
    toIndex < 0 ||
    toIndex >= clips.length ||
    fromIndex === toIndex
  ) {
    return clips;
  }
  const updated = [...clips];
  const [moved] = updated.splice(fromIndex, 1);
  updated.splice(toIndex, 0, moved);
  return updated;
}

export function updateClipEffects(
  clips: TimelineClip[],
  clipId: string,
  patch: Partial<
    Pick<
      TimelineClip,
      | 'speed'
      | 'motionBlur'
      | 'videoFadeInMs'
      | 'videoFadeOutMs'
      | 'audioFadeInMs'
      | 'audioFadeOutMs'
      | 'volume'
      | 'muted'
    >
  >
): TimelineClip[] {
  return clips.map((clip) => {
    if (clip.id !== clipId) return clip;
    const nextSpeed =
      patch.speed !== undefined ? clamp(Number(patch.speed.toFixed(2)), MIN_SPEED, MAX_SPEED) : clip.speed;
    const nextBlur =
      patch.motionBlur !== undefined ? clamp(Number(patch.motionBlur.toFixed(2)), 0, 1) : clip.motionBlur;
    const nextVolume =
      patch.volume !== undefined ? clamp(Number(patch.volume.toFixed(2)), 0, 2) : clip.volume;

    return normalizeClipFades({
      ...clip,
      ...patch,
      speed: nextSpeed,
      motionBlur: nextBlur,
      volume: nextVolume,
    });
  });
}

/**
 * Maps 0.0 - 1.0 shutter strength to GPU ring-buffer sample count (1 = disabled, up to 8 frames).
 */
export function computeMotionBlurSampleFrames(motionBlur: number): number {
  if (motionBlur <= 0.02) return 1;
  return clamp(Math.round(2 + motionBlur * 6), 2, 8);
}

/**
 * Checks if we can bypass GPU re-encoding completely using Media3 transmuxing /
 * AVAssetExportSessionPassthrough (LosslessCut-style instant mobile export).
 */
export function canUseLosslessFastPath(
  clips: TimelineClip[],
  audioOverlays: TimelineClip[] = []
): boolean {
  if (clips.length === 0 || audioOverlays.length > 0) return false;
  return clips.every(
    (c) =>
      Math.abs(c.speed - 1.0) < 0.001 &&
      c.motionBlur <= 0.02 &&
      c.videoFadeInMs === 0 &&
      c.videoFadeOutMs === 0 &&
      c.audioFadeInMs === 0 &&
      c.audioFadeOutMs === 0 &&
      Math.abs(c.volume - 1.0) < 0.001 &&
      !c.muted
  );
}

export function buildNativeExportPayload(
  project: TimelineProject,
  overrideSettings?: Partial<ExportSettings>
): NativeExportPayload {
  const exportSettings: ExportSettings = {
    ...project.exportSettings,
    ...overrideSettings,
  };

  return {
    projectId: project.id,
    useLosslessTransmux: canUseLosslessFastPath(project.clips, project.audioOverlays),
    exportSettings,
    clips: project.clips.map((c) => ({
      id: c.id,
      sourceUri: c.sourceUri,
      trimStartMs: c.trimStartMs,
      trimEndMs: c.trimEndMs,
      effectiveDurationMs: getClipEffectiveDurationMs(c),
      speed: c.speed,
      motionBlur: c.motionBlur,
      motionBlurFrames: computeMotionBlurSampleFrames(c.motionBlur),
      videoFadeInMs: c.videoFadeInMs,
      videoFadeOutMs: c.videoFadeOutMs,
      audioFadeInMs: c.audioFadeInMs,
      audioFadeOutMs: c.audioFadeOutMs,
      volume: c.volume,
      muted: c.muted,
    })),
    audioOverlays: project.audioOverlays.map((a) => ({
      id: a.id,
      sourceUri: a.sourceUri,
      trimStartMs: a.trimStartMs,
      trimEndMs: a.trimEndMs,
      audioFadeInMs: a.audioFadeInMs,
      audioFadeOutMs: a.audioFadeOutMs,
      volume: a.volume,
    })),
  };
}
