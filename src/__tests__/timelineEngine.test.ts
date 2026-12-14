import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildNativeExportPayload,
  canUseLosslessFastPath,
  computeMotionBlurSampleFrames,
  createTimelineClip,
  evaluatePlayhead,
  evaluateSmoothFadeEnvelope,
  getClipEffectiveDurationMs,
  getTotalProjectDurationMs,
  mergeClipsIntoTimeline,
  removeClipFromTimeline,
  reorderTimelineClips,
  splitClipAtPlayhead,
  trimClip,
  updateClipEffects,
} from '../utils/timelineEngine.ts';
import type { TimelineProject } from '../types/timeline.ts';

test('Slow-Mo (0.5x and 0.25x) stretches effective clip duration accurately', () => {
  const base = createTimelineClip({
    id: 'c1',
    name: 'Gameplay 120fps',
    sourceUri: 'file:///capture1.mp4',
    sourceDurationMs: 4000,
  });

  assert.equal(getClipEffectiveDurationMs(base), 4000);

  const [halfSpeed] = updateClipEffects([base], 'c1', { speed: 0.5 });
  assert.equal(getClipEffectiveDurationMs(halfSpeed), 8000);

  const [quarterSpeed] = updateClipEffects([base], 'c1', { speed: 0.25 });
  assert.equal(getClipEffectiveDurationMs(quarterSpeed), 16000);
});

test('Split at playhead divides clip cleanly and preserves outer fades', () => {
  let clips = [
    createTimelineClip({
      id: 'c1',
      name: 'Demo',
      sourceUri: 'file:///demo.mp4',
      sourceDurationMs: 10_000,
    }),
  ];
  clips = updateClipEffects(clips, 'c1', {
    videoFadeInMs: 1000,
    videoFadeOutMs: 1200,
    audioFadeInMs: 800,
    audioFadeOutMs: 1500,
  });

  const split = splitClipAtPlayhead(clips, 4000, () => 'c1_right');
  assert.equal(split.length, 2);

  // Left half: 0..4000ms, keeps fade-in, clears internal split fade-out
  assert.equal(split[0].trimStartMs, 0);
  assert.equal(split[0].trimEndMs, 4000);
  assert.equal(split[0].videoFadeInMs, 1000);
  assert.equal(split[0].videoFadeOutMs, 0);
  assert.equal(split[0].audioFadeInMs, 800);
  assert.equal(split[0].audioFadeOutMs, 0);

  // Right half: 4000..10000ms, clears internal split fade-in, keeps fade-out
  assert.equal(split[1].id, 'c1_right');
  assert.equal(split[1].trimStartMs, 4000);
  assert.equal(split[1].trimEndMs, 10_000);
  assert.equal(split[1].videoFadeInMs, 0);
  assert.equal(split[1].videoFadeOutMs, 1200);
  assert.equal(split[1].audioFadeInMs, 0);
  assert.equal(split[1].audioFadeOutMs, 1500);
});

test('Merge + Add Media inserts after selected clip, reorders, and removes cleanly', () => {
  const c1 = createTimelineClip({
    id: 'c1',
    name: 'Part 1',
    sourceUri: 'file:///1.mp4',
    sourceDurationMs: 3000,
  });
  const c3 = createTimelineClip({
    id: 'c3',
    name: 'Part 3',
    sourceUri: 'file:///3.mp4',
    sourceDurationMs: 5000,
  });
  const c2 = createTimelineClip({
    id: 'c2',
    name: 'Inserted Part 2',
    sourceUri: 'file:///2.mp4',
    sourceDurationMs: 2000,
  });

  let sequence = mergeClipsIntoTimeline([c1, c3], [c2], 'c1');
  assert.deepEqual(
    sequence.map((c) => c.id),
    ['c1', 'c2', 'c3']
  );
  assert.equal(getTotalProjectDurationMs(sequence), 10_000);

  sequence = reorderTimelineClips(sequence, 2, 0);
  assert.deepEqual(
    sequence.map((c) => c.id),
    ['c3', 'c1', 'c2']
  );

  sequence = removeClipFromTimeline(sequence, 'c1');
  assert.deepEqual(
    sequence.map((c) => c.id),
    ['c3', 'c2']
  );
  assert.equal(getTotalProjectDurationMs(sequence), 7000);
});

test('Trimming shorter than fadeIn + fadeOut proportionally normalizes fades', () => {
  let clips = [
    createTimelineClip({
      id: 'c1',
      name: 'Shortening',
      sourceUri: 'file:///short.mp4',
      sourceDurationMs: 10_000,
    }),
  ];
  clips = updateClipEffects(clips, 'c1', {
    videoFadeInMs: 3000,
    videoFadeOutMs: 3000,
  });

  // Trim clip down to 2000ms total
  clips = trimClip(clips, 'c1', 1000, 3000);
  assert.equal(getClipEffectiveDurationMs(clips[0]), 2000);
  assert.ok(clips[0].videoFadeInMs + clips[0].videoFadeOutMs <= 2000);
  assert.equal(clips[0].videoFadeInMs, 1000);
  assert.equal(clips[0].videoFadeOutMs, 1000);
});

test('Smooth cosine Video & Audio Fade In/Out envelope evaluates boundaries and midpoints', () => {
  // At 0ms of a 1000ms fade-in -> 0.0
  assert.equal(evaluateSmoothFadeEnvelope(0, 5000, 1000, 1000), 0);
  // At 500ms (halfway through 1000ms cosine S-curve fade-in) -> ~0.5
  const midIn = evaluateSmoothFadeEnvelope(500, 5000, 1000, 1000);
  assert.ok(Math.abs(midIn - 0.5) < 0.001);
  // At plateau (2500ms) -> 1.0
  assert.equal(evaluateSmoothFadeEnvelope(2500, 5000, 1000, 1000), 1);
  // At exact end (5000ms) of 1000ms fade-out -> 0.0
  assert.equal(evaluateSmoothFadeEnvelope(5000, 5000, 1000, 1000), 0);
});

test('Playhead evaluation maps across merged clips with live fade opacity and audio gain', () => {
  let c1 = createTimelineClip({
    id: 'c1',
    name: 'Intro',
    sourceUri: 'file:///intro.mp4',
    sourceDurationMs: 2000,
  });
  let c2 = createTimelineClip({
    id: 'c2',
    name: 'Slow Action',
    sourceUri: 'file:///action.mp4',
    sourceDurationMs: 2000,
  });
  [c2] = updateClipEffects([c2], 'c2', {
    speed: 0.5, // 4000ms effective duration (timeline 2000..6000ms)
    videoFadeOutMs: 1000,
    audioFadeOutMs: 1000,
  });

  // Playhead at 4000ms is 2000ms into c2 -> sourcePositionMs = 2000 * 0.5 = 1000ms
  const midEval = evaluatePlayhead([c1, c2], 4000);
  assert.ok(midEval);
  assert.equal(midEval.clip.id, 'c2');
  assert.equal(midEval.sourcePositionMs, 1000);
  assert.equal(midEval.liveVideoOpacity, 1);

  // Playhead at 5500ms is 500ms before end of c2's 1000ms fade-out -> 0.5 opacity & gain
  const endFadeEval = evaluatePlayhead([c1, c2], 5500);
  assert.ok(endFadeEval);
  assert.ok(Math.abs(endFadeEval.liveVideoOpacity - 0.5) < 0.01);
  assert.ok(Math.abs(endFadeEval.liveAudioGain - 0.5) < 0.01);
});

test('Lossless transmux detection switches off as soon as Motion Blur, Slow-Mo, or Fades are active', () => {
  const c1 = createTimelineClip({
    id: 'c1',
    name: 'Raw Cut',
    sourceUri: 'file:///raw.mp4',
    sourceDurationMs: 6000,
  });
  const trimmedOnly = trimClip([c1], 'c1', 500, 4500);
  assert.equal(canUseLosslessFastPath(trimmedOnly), true);

  const withBlur = updateClipEffects(trimmedOnly, 'c1', { motionBlur: 0.65 });
  assert.equal(canUseLosslessFastPath(withBlur), false);
  assert.equal(computeMotionBlurSampleFrames(0.65), 6);

  const project: TimelineProject = {
    id: 'proj_1',
    title: 'Test Export',
    clips: withBlur,
    audioOverlays: [],
    exportSettings: {
      targetFps: 60,
      resolution: '1080p',
      codec: 'h264',
      bitrateMbps: 16,
    },
  };

  const payload = buildNativeExportPayload(project);
  assert.equal(payload.useLosslessTransmux, false);
  assert.equal(payload.clips[0].motionBlurFrames, 6);
  assert.equal(payload.clips[0].effectiveDurationMs, 4000);
});
