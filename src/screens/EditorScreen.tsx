import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import { useVideoPlayer, VideoView } from 'expo-video';
import * as DocumentPicker from 'expo-document-picker';
import * as Haptics from 'expo-haptics';
import * as ImagePicker from 'expo-image-picker';
import * as MediaLibrary from 'expo-media-library';
import * as Sharing from 'expo-sharing';
import {
  cancelGpuExport,
  exportTimelineWithGpu,
  subscribeExportProgress,
} from '../../modules/recordu-engine';
import { TouchSlider } from '../components/TouchSlider';
import { Colors, formatDurationMs } from '../theme/colors';
import {
  ExportProgressEvent,
  ExportSettings,
  TimelineClip,
  TimelineProject,
} from '../types/timeline';
import {
  buildNativeExportPayload,
  canUseLosslessFastPath,
  computeMotionBlurSampleFrames,
  createTimelineClip,
  evaluatePlayhead,
  getClipEffectiveDurationMs,
  getTimelineSpans,
  getTotalProjectDurationMs,
  mergeClipsIntoTimeline,
  removeClipFromTimeline,
  reorderTimelineClips,
  splitClipAtPlayhead,
  trimClip,
  updateClipEffects,
} from '../utils/timelineEngine';

type EditorTab = 'cut' | 'merge' | 'blur' | 'slowmo' | 'fade';

interface EditorScreenProps {
  project: TimelineProject;
  onUpdateClips: (clips: TimelineClip[]) => void;
  onUpdateExportSettings: (settings: ExportSettings) => void;
  onJumpToRecorder: () => void;
}

const SPEED_PRESETS = [0.25, 0.5, 0.75, 1.0, 1.5, 2.0];
const BLUR_PRESETS = [
  { label: 'Off', value: 0 },
  { label: 'Light 35%', value: 0.35 },
  { label: 'Cinema 65%', value: 0.65 },
  { label: 'Ultra 100%', value: 1.0 },
];

export const EditorScreen: React.FC<EditorScreenProps> = ({
  project,
  onUpdateClips,
  onUpdateExportSettings,
  onJumpToRecorder,
}) => {
  const { clips, exportSettings } = project;
  const [selectedClipId, setSelectedClipId] = useState<string | null>(clips[0]?.id ?? null);
  const [playheadMs, setPlayheadMs] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [activeTab, setActiveTab] = useState<EditorTab>('cut');
  const [insertMode, setInsertMode] = useState<'after' | 'end'>('after');

  const [exportModalVisible, setExportModalVisible] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [exportEvent, setExportEvent] = useState<ExportProgressEvent | null>(null);

  const spans = useMemo(() => getTimelineSpans(clips), [clips]);
  const totalDurationMs = useMemo(() => getTotalProjectDurationMs(clips), [clips]);
  const losslessReady = useMemo(() => canUseLosslessFastPath(clips), [clips]);
  const effectivePlayheadMs = Math.min(playheadMs, totalDurationMs);

  const playheadState = useMemo(
    () => evaluatePlayhead(clips, effectivePlayheadMs),
    [clips, effectivePlayheadMs]
  );

  const selectedClip = useMemo(
    () => clips.find((c) => c.id === selectedClipId) ?? playheadState?.clip ?? clips[0] ?? null,
    [clips, playheadState?.clip, selectedClipId]
  );

  const activeSourceUri = playheadState?.clip.sourceUri ?? null;
  const loadedUriRef = useRef<string | null>(null);

  const player = useVideoPlayer(activeSourceUri, (p) => {
    p.loop = false;
    p.preservesPitch = true;
  });
  const playerRef = useRef(player);
  useEffect(() => {
    playerRef.current = player;
  }, [player]);

  // Switch source URI seamlessly when playhead crosses into another merged clip
  useEffect(() => {
    if (!activeSourceUri) {
      loadedUriRef.current = null;
      return;
    }
    if (loadedUriRef.current !== activeSourceUri) {
      loadedUriRef.current = activeSourceUri;
      playerRef.current
        .replaceAsync(activeSourceUri)
        .then(() => {
          const p = playerRef.current;
          if (playheadState) {
            p.currentTime = playheadState.sourcePositionMs / 1000;
            p.playbackRate = playheadState.clip.speed;
            p.muted = playheadState.clip.muted;
            p.volume = Math.min(1, playheadState.liveAudioGain);
            if (isPlaying) {
              p.play();
            }
          }
        })
        .catch(() => {});
    }
  }, [activeSourceUri, isPlaying, playheadState]);

  // Apply real-time Slow-Mo speed & Audio Fade In/Out envelope during playback
  useEffect(() => {
    if (!playheadState) return;
    try {
      const p = playerRef.current;
      p.preservesPitch = true;
      p.playbackRate = playheadState.clip.speed;
      p.muted = playheadState.clip.muted;
      p.volume = Math.min(1, Math.max(0, playheadState.liveAudioGain));
    } catch {
      // Safe guard if player is mid-transition
    }
  }, [playheadState]);

  // Advance multi-clip timeline playhead at 30 Hz while playing
  useEffect(() => {
    if (!isPlaying || clips.length === 0) return;
    let lastTick = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      const dt = now - lastTick;
      lastTick = now;

      setPlayheadMs((prev) => {
        const next = prev + dt;
        if (next >= totalDurationMs) {
          setIsPlaying(false);
          try {
            playerRef.current.pause();
          } catch {}
          return totalDurationMs;
        }
        return next;
      });
    }, 33);

    return () => clearInterval(timer);
  }, [clips.length, isPlaying, totalDurationMs]);

  // Subscribe to native Media3 / Metal GPU export progress events
  useEffect(() => {
    const sub = subscribeExportProgress((evt) => {
      setExportEvent(evt);
    });
    return () => sub.remove();
  }, []);

  const seekToTimelineMs = useCallback(
    (targetMs: number) => {
      const clamped = Math.max(0, Math.min(totalDurationMs, Math.round(targetMs)));
      setPlayheadMs(clamped);
      const state = evaluatePlayhead(clips, clamped);
      if (state) {
        setSelectedClipId(state.clip.id);
        try {
          if (loadedUriRef.current === state.clip.sourceUri) {
            playerRef.current.currentTime = state.sourcePositionMs / 1000;
          }
        } catch {}
      }
    },
    [clips, totalDurationMs]
  );

  const togglePlayback = () => {
    if (clips.length === 0) return;
    Haptics.selectionAsync().catch(() => {});
    if (isPlaying) {
      setIsPlaying(false);
      try {
        playerRef.current.pause();
      } catch {}
    } else {
      if (effectivePlayheadMs >= totalDurationMs - 40) {
        seekToTimelineMs(0);
      }
      setIsPlaying(true);
      try {
        playerRef.current.play();
      } catch {}
    }
  };

  const handleSplitAtPlayhead = () => {
    if (clips.length === 0) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    const nextClips = splitClipAtPlayhead(clips, effectivePlayheadMs);
    if (nextClips.length === clips.length) {
      Alert.alert(
        'Move Playhead Inside Clip',
        'Move the playhead at least 0.2s away from the clip start or end edge to split.'
      );
      return;
    }
    onUpdateClips(nextClips);
  };

  const handleDeleteSelected = () => {
    if (!selectedClip) return;
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
    const remaining = removeClipFromTimeline(clips, selectedClip.id);
    onUpdateClips(remaining);
  };

  const handleMoveSelected = (delta: -1 | 1) => {
    if (!selectedClip) return;
    const idx = clips.findIndex((c) => c.id === selectedClip.id);
    const target = idx + delta;
    if (idx >= 0 && target >= 0 && target < clips.length) {
      Haptics.selectionAsync().catch(() => {});
      onUpdateClips(reorderTimelineClips(clips, idx, target));
    }
  };

  const handleAddFromGallery = async () => {
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      Alert.alert('Permission Required', 'Allow photo/video library access to merge clips.');
      return;
    }
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['videos'],
      allowsMultipleSelection: true,
      quality: 1,
    });
    if (!res.canceled && res.assets.length > 0) {
      const incoming = res.assets.map((asset, i) =>
        createTimelineClip({
          name: asset.fileName ?? `Gallery Clip ${clips.length + i + 1}`,
          sourceUri: asset.uri,
          sourceDurationMs: asset.duration && asset.duration > 0 ? asset.duration : 8000,
          width: asset.width,
          height: asset.height,
        })
      );
      const anchor = insertMode === 'after' ? selectedClip?.id : null;
      onUpdateClips(mergeClipsIntoTimeline(clips, incoming, anchor));
    }
  };

  const handleAddFromFiles = async () => {
    const res = await DocumentPicker.getDocumentAsync({
      type: ['video/*'],
      multiple: true,
      copyToCacheDirectory: true,
    });
    if (!res.canceled && res.assets.length > 0) {
      const incoming = res.assets.map((doc, i) =>
        createTimelineClip({
          name: doc.name || `File Clip ${clips.length + i + 1}`,
          sourceUri: doc.uri,
          sourceDurationMs: 10_000,
        })
      );
      const anchor = insertMode === 'after' ? selectedClip?.id : null;
      onUpdateClips(mergeClipsIntoTimeline(clips, incoming, anchor));
    }
  };

  const handleStartGpuExport = async () => {
    if (clips.length === 0) return;
    setIsPlaying(false);
    try {
      playerRef.current.pause();
    } catch {}

    setExportModalVisible(true);
    setIsExporting(true);
    setExportEvent({ progress: 0.01, phase: 'preparing' });

    try {
      const payload = buildNativeExportPayload(project);
      const outputUri = await exportTimelineWithGpu(payload);
      setExportEvent({
        progress: 1.0,
        phase: 'completed',
        outputUri,
      });
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    } catch (err: any) {
      setExportEvent({
        progress: 0,
        phase: 'error',
        errorMessage:
          err?.message ??
          'Native GPU export requires a compiled Android APK (Media3) or iOS build (AVFoundation + Metal).',
      });
    } finally {
      setIsExporting(false);
    }
  };

  const handleSaveExportToGallery = async () => {
    const outUri = exportEvent?.outputUri;
    if (!outUri) return;
    const perm = await MediaLibrary.requestPermissionsAsync();
    if (!perm.granted) {
      Alert.alert('Permission Needed', 'Grant gallery write access to save your MP4.');
      return;
    }
    try {
      await MediaLibrary.Asset.create(outUri);
      Alert.alert('Saved to Gallery', 'Your GPU-rendered MP4 is ready in your phone Photos/Gallery!');
    } catch (err: any) {
      Alert.alert('Save Error', err?.message ?? 'Unable to save video to gallery.');
    }
  };

  const handleShareExport = async () => {
    const outUri = exportEvent?.outputUri;
    if (!outUri) return;
    if (await Sharing.isAvailableAsync()) {
      await Sharing.shareAsync(outUri);
    }
  };

  if (clips.length === 0) {
    return (
      <View style={styles.emptyContainer}>
        <Text style={styles.emptyTitle}>No Clips on Timeline Yet</Text>
        <Text style={styles.emptyDesc}>
          Record your screen at 60/120 FPS or add existing clips from your phone gallery to cut,
          merge, add GPU motion blur, slow-mo, and video/audio fades.
        </Text>
        <View style={styles.emptyBtnRow}>
          <Pressable style={styles.recordJumpBtn} onPress={onJumpToRecorder}>
            <Text style={styles.recordJumpText}>● Record Screen</Text>
          </Pressable>
          <Pressable style={styles.galleryJumpBtn} onPress={handleAddFromGallery}>
            <Text style={styles.galleryJumpText}>+ Add From Gallery</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  const liveDarknessOverlay = 1 - (playheadState?.liveVideoOpacity ?? 1);
  const selectedEffectiveMs = selectedClip ? getClipEffectiveDurationMs(selectedClip) : 0;

  return (
    <View style={styles.container}>
      {/* Top Studio Header */}
      <View style={styles.headerBar}>
        <View style={styles.pipelineTag}>
          <View
            style={[
              styles.tagDot,
              { backgroundColor: losslessReady ? Colors.emerald : Colors.cyan },
            ]}
          />
          <Text style={styles.pipelineTagText}>
            {losslessReady
              ? 'FAST TRANSMUX (NO RE-ENCODE)'
              : Platform.OS === 'ios'
                ? 'METAL GPU COMPOSITOR'
                : 'MEDIA3 + OPENGL ES GPU'}
          </Text>
        </View>

        <Pressable style={styles.exportTopBtn} onPress={() => setExportModalVisible(true)}>
          <Text style={styles.exportTopBtnText}>Export MP4 ↑</Text>
        </Pressable>
      </View>

      {/* Hardware Video Preview Viewport with Live Fade & Motion Blur HUD */}
      <View style={styles.previewBox}>
        <VideoView
          player={player}
          style={styles.videoView}
          contentFit="contain"
          nativeControls={false}
        />

        {/* Real-time Video Fade In / Fade Out black overlay */}
        {liveDarknessOverlay > 0.01 && (
          <View
            pointerEvents="none"
            style={[styles.fadePreviewOverlay, { opacity: liveDarknessOverlay }]}
          />
        )}

        {/* Active FX HUD Pills */}
        <View style={styles.hudTopLeft} pointerEvents="none">
          {playheadState && Math.abs(playheadState.clip.speed - 1.0) > 0.01 && (
            <View style={[styles.hudBadge, { backgroundColor: Colors.violetSoft }]}>
              <Text style={[styles.hudBadgeText, { color: Colors.violet }]}>
                {playheadState.clip.speed}x {playheadState.clip.speed < 1 ? 'SLOW-MO' : 'FAST'}
              </Text>
            </View>
          )}
          {playheadState && playheadState.clip.motionBlur > 0.02 && (
            <View style={[styles.hudBadge, { backgroundColor: Colors.cyanSoft }]}>
              <Text style={[styles.hudBadgeText, { color: Colors.cyan }]}>
                BLUR {Math.round(playheadState.clip.motionBlur * 100)}% (
                {computeMotionBlurSampleFrames(playheadState.clip.motionBlur)}F GPU)
              </Text>
            </View>
          )}
        </View>
      </View>

      {/* Transport & Global Scrubber */}
      <View style={styles.transportRow}>
        <Pressable style={styles.playBtn} onPress={togglePlayback}>
          <Text style={styles.playBtnText}>{isPlaying ? '❚❚' : '▶'}</Text>
        </Pressable>

        <Text style={styles.timecodeText}>
          {formatDurationMs(effectivePlayheadMs)}{' '}
          <Text style={{ color: Colors.textMuted }}>/ {formatDurationMs(totalDurationMs)}</Text>
        </Text>

        <View style={styles.quickToolsRow}>
          <Pressable style={styles.miniIconBtn} onPress={handleSplitAtPlayhead}>
            <Text style={styles.miniIconText}>✂ Split</Text>
          </Pressable>
          <Pressable style={styles.miniIconBtn} onPress={handleAddFromGallery}>
            <Text style={[styles.miniIconText, { color: Colors.cyan }]}>+ Add</Text>
          </Pressable>
        </View>
      </View>

      {/* Timeline Playhead Scrubber */}
      <View style={styles.scrubberWrap}>
        <TouchSlider
          label="Timeline Playhead"
          valueLabel={`${clips.length} ${clips.length === 1 ? 'clip' : 'clips merged'}`}
          value={effectivePlayheadMs}
          min={0}
          max={Math.max(100, totalDurationMs)}
          step={20}
          accentColor={Colors.cyan}
          onChange={(ms) => {
            if (isPlaying) {
              setIsPlaying(false);
              try {
                playerRef.current.pause();
              } catch {}
            }
            seekToTimelineMs(ms);
          }}
        />
      </View>

      {/* Multi-Clip Visual Track (CapCut-style proportional blocks) */}
      <View style={styles.trackContainer}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.trackScrollContent}
        >
          {spans.map(({ clip, clipIndex, timelineStartMs, effectiveDurationMs }) => {
            const isSelected = clip.id === selectedClip?.id;
            const blockWidth = Math.max(96, Math.min(260, Math.round(effectiveDurationMs / 45)));
            const fadeInRatio = Math.min(0.48, clip.videoFadeInMs / Math.max(1, effectiveDurationMs));
            const fadeOutRatio = Math.min(
              0.48,
              clip.videoFadeOutMs / Math.max(1, effectiveDurationMs)
            );

            return (
              <Pressable
                key={clip.id}
                onPress={() => {
                  setSelectedClipId(clip.id);
                  seekToTimelineMs(timelineStartMs + 10);
                }}
                style={[
                  styles.clipBlock,
                  { width: blockWidth },
                  isSelected && styles.clipBlockSelected,
                ]}
              >
                {/* Visual Fade-In / Fade-Out Indicators */}
                {fadeInRatio > 0 && (
                  <View
                    style={[styles.fadeWedgeLeft, { width: Math.max(8, blockWidth * fadeInRatio) }]}
                  />
                )}
                {fadeOutRatio > 0 && (
                  <View
                    style={[
                      styles.fadeWedgeRight,
                      { width: Math.max(8, blockWidth * fadeOutRatio) },
                    ]}
                  />
                )}

                <Text numberOfLines={1} style={styles.clipTitle}>
                  {clipIndex + 1}. {clip.name}
                </Text>
                <View style={styles.clipMetaRow}>
                  <Text style={styles.clipDurationTag}>
                    {formatDurationMs(effectiveDurationMs, false)}
                  </Text>
                  {Math.abs(clip.speed - 1) > 0.01 && (
                    <Text style={styles.clipFxBadge}>{clip.speed}x</Text>
                  )}
                  {clip.motionBlur > 0.02 && (
                    <Text style={[styles.clipFxBadge, { color: Colors.cyan }]}>
                      MB {Math.round(clip.motionBlur * 100)}%
                    </Text>
                  )}
                </View>
              </Pressable>
            );
          })}

          <Pressable style={styles.addTrackTile} onPress={handleAddFromGallery}>
            <Text style={styles.addTrackPlus}>＋</Text>
          </Pressable>
        </ScrollView>
      </View>

      {/* Active Tool Inspector Panel */}
      <ScrollView style={styles.inspectorScroll} contentContainerStyle={styles.inspectorContent}>
        {selectedClip && activeTab === 'cut' && (
          <View>
            <View style={styles.inspectorActionRow}>
              <Pressable style={styles.actionChip} onPress={handleSplitAtPlayhead}>
                <Text style={styles.actionChipText}>✂ Split at Playhead</Text>
              </Pressable>
              <Pressable style={styles.actionChip} onPress={() => handleMoveSelected(-1)}>
                <Text style={styles.actionChipText}>◀ Move Left</Text>
              </Pressable>
              <Pressable style={styles.actionChip} onPress={() => handleMoveSelected(1)}>
                <Text style={styles.actionChipText}>Move Right ▶</Text>
              </Pressable>
              <Pressable
                style={[styles.actionChip, { borderColor: Colors.recordRed }]}
                onPress={handleDeleteSelected}
              >
                <Text style={[styles.actionChipText, { color: Colors.recordRed }]}>🗑 Delete</Text>
              </Pressable>
            </View>

            <TouchSlider
              label={`Trim In Point (${selectedClip.name})`}
              valueLabel={formatDurationMs(selectedClip.trimStartMs)}
              value={selectedClip.trimStartMs}
              min={0}
              max={Math.max(0, selectedClip.trimEndMs - 200)}
              step={50}
              accentColor={Colors.amber}
              onChange={(newStart) =>
                onUpdateClips(trimClip(clips, selectedClip.id, newStart, selectedClip.trimEndMs))
              }
            />

            <TouchSlider
              label="Trim Out Point"
              valueLabel={formatDurationMs(selectedClip.trimEndMs)}
              value={selectedClip.trimEndMs}
              min={Math.min(selectedClip.sourceDurationMs, selectedClip.trimStartMs + 200)}
              max={selectedClip.sourceDurationMs}
              step={50}
              accentColor={Colors.amber}
              onChange={(newEnd) =>
                onUpdateClips(trimClip(clips, selectedClip.id, selectedClip.trimStartMs, newEnd))
              }
            />
          </View>
        )}

        {activeTab === 'merge' && (
          <View>
            <Text style={styles.panelSubtitle}>
              Merge Extra Clips onto Sequence ({clips.length} active)
            </Text>
            <View style={styles.pillRow}>
              <Pressable
                style={[styles.smallPill, insertMode === 'after' && styles.smallPillActive]}
                onPress={() => setInsertMode('after')}
              >
                <Text
                  style={[
                    styles.smallPillText,
                    insertMode === 'after' && styles.smallPillTextActive,
                  ]}
                >
                  Insert After Selected
                </Text>
              </Pressable>
              <Pressable
                style={[styles.smallPill, insertMode === 'end' && styles.smallPillActive]}
                onPress={() => setInsertMode('end')}
              >
                <Text
                  style={[styles.smallPillText, insertMode === 'end' && styles.smallPillTextActive]}
                >
                  Append to End
                </Text>
              </Pressable>
            </View>

            <View style={styles.mergeBtnGroup}>
              <Pressable style={styles.mergeActionBtn} onPress={handleAddFromGallery}>
                <Text style={styles.mergeActionTitle}>+ Add Video from Phone Gallery</Text>
                <Text style={styles.mergeActionDesc}>Pick 1 or multiple recordings to merge</Text>
              </Pressable>
              <Pressable style={styles.mergeActionBtn} onPress={handleAddFromFiles}>
                <Text style={styles.mergeActionTitle}>+ Add Video from Files</Text>
                <Text style={styles.mergeActionDesc}>Import MP4 / MOV from device storage</Text>
              </Pressable>
              <Pressable style={styles.mergeActionBtn} onPress={onJumpToRecorder}>
                <Text style={[styles.mergeActionTitle, { color: Colors.recordRed }]}>
                  ● Record Another Take & Merge
                </Text>
                <Text style={styles.mergeActionDesc}>
                  Captures a new screen clip and appends it right here
                </Text>
              </Pressable>
            </View>
          </View>
        )}

        {selectedClip && activeTab === 'blur' && (
          <View>
            <Text style={styles.panelSubtitle}>
              GPU Temporal Frame-Blending Motion Blur (0 CPU Copy)
            </Text>
            <View style={styles.pillRow}>
              {BLUR_PRESETS.map((preset) => {
                const active = Math.abs(selectedClip.motionBlur - preset.value) < 0.04;
                return (
                  <Pressable
                    key={preset.label}
                    style={[styles.smallPill, active && styles.smallPillActive]}
                    onPress={() =>
                      onUpdateClips(
                        updateClipEffects(clips, selectedClip.id, { motionBlur: preset.value })
                      )
                    }
                  >
                    <Text style={[styles.smallPillText, active && styles.smallPillTextActive]}>
                      {preset.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <TouchSlider
              label="Shutter Blend Intensity"
              valueLabel={`${Math.round(selectedClip.motionBlur * 100)}% (${computeMotionBlurSampleFrames(
                selectedClip.motionBlur
              )} GPU frames)`}
              value={selectedClip.motionBlur}
              min={0}
              max={1}
              step={0.05}
              accentColor={Colors.cyan}
              onChange={(motionBlur) =>
                onUpdateClips(updateClipEffects(clips, selectedClip.id, { motionBlur }))
              }
            />
          </View>
        )}

        {selectedClip && activeTab === 'slowmo' && (
          <View>
            <Text style={styles.panelSubtitle}>
              Slow-Mo & Speed Ramp (Pitch-Preserved Audio Sync)
            </Text>
            <View style={styles.pillRow}>
              {SPEED_PRESETS.map((spd) => {
                const active = Math.abs(selectedClip.speed - spd) < 0.02;
                return (
                  <Pressable
                    key={spd}
                    style={[styles.smallPill, active && styles.smallPillViolet]}
                    onPress={() =>
                      onUpdateClips(updateClipEffects(clips, selectedClip.id, { speed: spd }))
                    }
                  >
                    <Text style={[styles.smallPillText, active && { color: Colors.violet }]}>
                      {spd}x
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <TouchSlider
              label="Clip Speed Multiplier (< 1.0x = Slow-Mo)"
              valueLabel={`${selectedClip.speed.toFixed(2)}x → ${formatDurationMs(selectedEffectiveMs)}`}
              value={selectedClip.speed}
              min={0.25}
              max={3.0}
              step={0.05}
              accentColor={Colors.violet}
              onChange={(speed) =>
                onUpdateClips(updateClipEffects(clips, selectedClip.id, { speed }))
              }
            />
          </View>
        )}

        {selectedClip && activeTab === 'fade' && (
          <View>
            <View style={styles.fadeHeaderRow}>
              <Text style={styles.panelSubtitle}>Video & Audio Fade In / Fade Out</Text>
              <Pressable
                onPress={() =>
                  onUpdateClips(
                    updateClipEffects(clips, selectedClip.id, {
                      audioFadeInMs: selectedClip.videoFadeInMs,
                      audioFadeOutMs: selectedClip.videoFadeOutMs,
                    })
                  )
                }
              >
                <Text style={styles.syncLinkText}>Sync Audio = Video</Text>
              </Pressable>
            </View>

            <TouchSlider
              label="Video Fade In"
              valueLabel={`${(selectedClip.videoFadeInMs / 1000).toFixed(1)}s`}
              value={selectedClip.videoFadeInMs}
              min={0}
              max={Math.min(5000, selectedEffectiveMs)}
              step={100}
              accentColor={Colors.cyan}
              onChange={(videoFadeInMs) =>
                onUpdateClips(updateClipEffects(clips, selectedClip.id, { videoFadeInMs }))
              }
            />

            <TouchSlider
              label="Video Fade Out"
              valueLabel={`${(selectedClip.videoFadeOutMs / 1000).toFixed(1)}s`}
              value={selectedClip.videoFadeOutMs}
              min={0}
              max={Math.min(5000, selectedEffectiveMs)}
              step={100}
              accentColor={Colors.cyan}
              onChange={(videoFadeOutMs) =>
                onUpdateClips(updateClipEffects(clips, selectedClip.id, { videoFadeOutMs }))
              }
            />

            <TouchSlider
              label="Audio Fade In"
              valueLabel={`${(selectedClip.audioFadeInMs / 1000).toFixed(1)}s`}
              value={selectedClip.audioFadeInMs}
              min={0}
              max={Math.min(5000, selectedEffectiveMs)}
              step={100}
              accentColor={Colors.emerald}
              onChange={(audioFadeInMs) =>
                onUpdateClips(updateClipEffects(clips, selectedClip.id, { audioFadeInMs }))
              }
            />

            <TouchSlider
              label="Audio Fade Out"
              valueLabel={`${(selectedClip.audioFadeOutMs / 1000).toFixed(1)}s`}
              value={selectedClip.audioFadeOutMs}
              min={0}
              max={Math.min(5000, selectedEffectiveMs)}
              step={100}
              accentColor={Colors.emerald}
              onChange={(audioFadeOutMs) =>
                onUpdateClips(updateClipEffects(clips, selectedClip.id, { audioFadeOutMs }))
              }
            />

            <TouchSlider
              label="Clip Audio Volume"
              valueLabel={selectedClip.muted ? 'MUTED' : `${Math.round(selectedClip.volume * 100)}%`}
              value={selectedClip.volume}
              min={0}
              max={2.0}
              step={0.05}
              accentColor={Colors.amber}
              onChange={(volume) =>
                onUpdateClips(
                  updateClipEffects(clips, selectedClip.id, { volume, muted: false })
                )
              }
            />

            <View style={styles.muteRow}>
              <Text style={styles.muteText}>Mute Clip Audio</Text>
              <Switch
                value={selectedClip.muted}
                onValueChange={(muted) =>
                  onUpdateClips(updateClipEffects(clips, selectedClip.id, { muted }))
                }
                trackColor={{ false: Colors.surfaceHighlight, true: Colors.recordRed }}
              />
            </View>
          </View>
        )}
      </ScrollView>

      {/* CapCut-Style Bottom 5-Tool Dock */}
      <View style={styles.bottomDock}>
        {(
          [
            { key: 'cut', icon: '✂', label: 'Cut' },
            { key: 'merge', icon: '＋', label: 'Add/Merge' },
            { key: 'blur', icon: '≋', label: 'Motion Blur' },
            { key: 'slowmo', icon: '◔', label: 'Slow-Mo' },
            { key: 'fade', icon: '◐', label: 'Fades' },
          ] as { key: EditorTab; icon: string; label: string }[]
        ).map((tab) => {
          const active = activeTab === tab.key;
          return (
            <Pressable
              key={tab.key}
              style={[styles.dockTab, active && styles.dockTabActive]}
              onPress={() => setActiveTab(tab.key)}
            >
              <Text style={[styles.dockIcon, active && { color: Colors.cyan }]}>{tab.icon}</Text>
              <Text style={[styles.dockLabel, active && { color: Colors.cyan }]}>{tab.label}</Text>
            </Pressable>
          );
        })}
      </View>

      {/* Hardware GPU Export Modal */}
      <Modal
        visible={exportModalVisible}
        transparent
        animationType="slide"
        onRequestClose={() => {
          if (!isExporting) {
            setExportModalVisible(false);
          }
        }}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Hardware GPU Export</Text>
            <Text style={styles.modalSubtitle}>
              {losslessReady
                ? 'Lossless stream transmux ready (zero quality loss, ultra-fast)'
                : Platform.OS === 'ios'
                  ? 'AVFoundation + Zero-Copy Metal Compute Shader'
                  : 'Jetpack Media3 Transformer + OpenGL ES GPU Shader'}
            </Text>

            <Text style={styles.subLabel}>Export Resolution</Text>
            <View style={styles.pillRow}>
              {(['720p', '1080p', 'source'] as const).map((res) => {
                const active = exportSettings.resolution === res;
                return (
                  <Pressable
                    key={res}
                    disabled={isExporting}
                    style={[styles.smallPill, active && styles.smallPillActive]}
                    onPress={() => onUpdateExportSettings({ ...exportSettings, resolution: res })}
                  >
                    <Text style={[styles.smallPillText, active && styles.smallPillTextActive]}>
                      {res.toUpperCase()}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <Text style={styles.subLabel}>Frame Rate & Codec</Text>
            <View style={styles.pillRow}>
              {([30, 60] as const).map((fps) => {
                const active = exportSettings.targetFps === fps;
                return (
                  <Pressable
                    key={fps}
                    disabled={isExporting}
                    style={[styles.smallPill, active && styles.smallPillActive]}
                    onPress={() => onUpdateExportSettings({ ...exportSettings, targetFps: fps })}
                  >
                    <Text style={[styles.smallPillText, active && styles.smallPillTextActive]}>
                      {fps} FPS
                    </Text>
                  </Pressable>
                );
              })}
              {(['h264', 'hevc'] as const).map((codec) => {
                const active = exportSettings.codec === codec;
                return (
                  <Pressable
                    key={codec}
                    disabled={isExporting}
                    style={[styles.smallPill, active && styles.smallPillActive]}
                    onPress={() => onUpdateExportSettings({ ...exportSettings, codec })}
                  >
                    <Text style={[styles.smallPillText, active && styles.smallPillTextActive]}>
                      {codec.toUpperCase()}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {exportEvent && (
              <View style={styles.progressBox}>
                <View style={styles.progressTrack}>
                  <View
                    style={[
                      styles.progressFill,
                      { width: `${Math.round((exportEvent.progress || 0) * 100)}%` },
                    ]}
                  />
                </View>
                <Text style={styles.progressCaption}>
                  {exportEvent.phase === 'completed'
                    ? `Completed in ${((exportEvent.elapsedMs ?? 0) / 1000).toFixed(1)}s`
                    : exportEvent.phase === 'error'
                      ? exportEvent.errorMessage
                      : `Rendering on GPU... ${Math.round((exportEvent.progress || 0) * 100)}%`}
                </Text>
              </View>
            )}

            {exportEvent?.phase === 'completed' && exportEvent.outputUri ? (
              <View style={styles.exportDoneActions}>
                <Pressable style={styles.saveGalleryBtn} onPress={handleSaveExportToGallery}>
                  <Text style={styles.saveGalleryText}>Save to Phone Gallery</Text>
                </Pressable>
                <Pressable style={styles.shareBtn} onPress={handleShareExport}>
                  <Text style={styles.shareBtnText}>Share Video</Text>
                </Pressable>
              </View>
            ) : (
              <Pressable
                disabled={isExporting}
                style={[styles.renderNowBtn, isExporting && { opacity: 0.6 }]}
                onPress={handleStartGpuExport}
              >
                <Text style={styles.renderNowText}>
                  {isExporting ? 'Rendering on Mobile GPU...' : 'Start Fast GPU Export'}
                </Text>
              </Pressable>
            )}

            <Pressable
              style={styles.closeModalBtn}
              onPress={async () => {
                if (isExporting) {
                  await cancelGpuExport();
                  setIsExporting(false);
                }
                setExportModalVisible(false);
                setExportEvent(null);
              }}
            >
              <Text style={styles.closeModalText}>
                {isExporting ? 'Cancel Render' : 'Close'}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: Colors.bg,
  },
  emptyContainer: {
    flex: 1,
    backgroundColor: Colors.bg,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 28,
  },
  emptyTitle: {
    color: Colors.textPrimary,
    fontSize: 20,
    fontWeight: '800',
    marginBottom: 8,
  },
  emptyDesc: {
    color: Colors.textSecondary,
    fontSize: 13,
    textAlign: 'center',
    lineHeight: 19,
    marginBottom: 22,
  },
  emptyBtnRow: {
    flexDirection: 'row',
    gap: 12,
  },
  recordJumpBtn: {
    backgroundColor: Colors.recordRed,
    paddingVertical: 12,
    paddingHorizontal: 18,
    borderRadius: 12,
  },
  recordJumpText: {
    color: Colors.textPrimary,
    fontWeight: '800',
    fontSize: 13,
  },
  galleryJumpBtn: {
    backgroundColor: Colors.surfaceElevated,
    borderWidth: 1,
    borderColor: Colors.cyan,
    paddingVertical: 12,
    paddingHorizontal: 18,
    borderRadius: 12,
  },
  galleryJumpText: {
    color: Colors.cyan,
    fontWeight: '800',
    fontSize: 13,
  },
  headerBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  pipelineTag: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.surfaceElevated,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  tagDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
    marginRight: 6,
  },
  pipelineTagText: {
    color: Colors.textSecondary,
    fontSize: 10,
    fontWeight: '800',
  },
  exportTopBtn: {
    backgroundColor: Colors.cyan,
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
  },
  exportTopBtnText: {
    color: '#041017',
    fontSize: 12,
    fontWeight: '800',
  },
  previewBox: {
    height: 210,
    marginHorizontal: 14,
    borderRadius: 14,
    backgroundColor: '#000',
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: Colors.border,
  },
  videoView: {
    flex: 1,
  },
  fadePreviewOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: '#000',
  },
  hudTopLeft: {
    position: 'absolute',
    top: 8,
    left: 8,
    flexDirection: 'row',
    gap: 6,
  },
  hudBadge: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
  },
  hudBadgeText: {
    fontSize: 10,
    fontWeight: '800',
  },
  transportRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingTop: 10,
    paddingBottom: 4,
    justifyContent: 'space-between',
  },
  playBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: Colors.surfaceElevated,
    borderWidth: 1,
    borderColor: Colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playBtnText: {
    color: Colors.textPrimary,
    fontSize: 13,
    fontWeight: '800',
  },
  timecodeText: {
    color: Colors.textPrimary,
    fontSize: 13,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  quickToolsRow: {
    flexDirection: 'row',
    gap: 8,
  },
  miniIconBtn: {
    backgroundColor: Colors.surfaceElevated,
    borderWidth: 1,
    borderColor: Colors.border,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  miniIconText: {
    color: Colors.textPrimary,
    fontSize: 11,
    fontWeight: '700',
  },
  scrubberWrap: {
    paddingHorizontal: 14,
  },
  trackContainer: {
    height: 66,
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.surface,
  },
  trackScrollContent: {
    alignItems: 'center',
    paddingHorizontal: 14,
    gap: 6,
  },
  clipBlock: {
    height: 50,
    borderRadius: 10,
    backgroundColor: Colors.surfaceElevated,
    borderWidth: 1.5,
    borderColor: Colors.border,
    paddingHorizontal: 10,
    justifyContent: 'center',
    overflow: 'hidden',
  },
  clipBlockSelected: {
    borderColor: Colors.cyan,
    backgroundColor: '#1B273D',
  },
  fadeWedgeLeft: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    backgroundColor: 'rgba(0, 229, 255, 0.16)',
  },
  fadeWedgeRight: {
    position: 'absolute',
    right: 0,
    top: 0,
    bottom: 0,
    backgroundColor: 'rgba(16, 185, 129, 0.16)',
  },
  clipTitle: {
    color: Colors.textPrimary,
    fontSize: 11,
    fontWeight: '700',
  },
  clipMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 3,
  },
  clipDurationTag: {
    color: Colors.textMuted,
    fontSize: 10,
    fontWeight: '600',
  },
  clipFxBadge: {
    color: Colors.violet,
    fontSize: 10,
    fontWeight: '800',
  },
  addTrackTile: {
    width: 46,
    height: 50,
    borderRadius: 10,
    backgroundColor: Colors.surfaceElevated,
    borderWidth: 1,
    borderColor: Colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  addTrackPlus: {
    color: Colors.cyan,
    fontSize: 18,
    fontWeight: '800',
  },
  inspectorScroll: {
    flex: 1,
  },
  inspectorContent: {
    padding: 14,
  },
  inspectorActionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 14,
  },
  actionChip: {
    backgroundColor: Colors.surfaceElevated,
    borderWidth: 1,
    borderColor: Colors.border,
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderRadius: 8,
  },
  actionChipText: {
    color: Colors.textPrimary,
    fontSize: 11,
    fontWeight: '700',
  },
  panelSubtitle: {
    color: Colors.textPrimary,
    fontSize: 13,
    fontWeight: '800',
    marginBottom: 10,
  },
  pillRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 14,
  },
  smallPill: {
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 8,
    backgroundColor: Colors.surfaceElevated,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  smallPillActive: {
    borderColor: Colors.cyan,
    backgroundColor: Colors.cyanSoft,
  },
  smallPillViolet: {
    borderColor: Colors.violet,
    backgroundColor: Colors.violetSoft,
  },
  smallPillText: {
    color: Colors.textSecondary,
    fontSize: 11,
    fontWeight: '700',
  },
  smallPillTextActive: {
    color: Colors.cyan,
  },
  mergeBtnGroup: {
    gap: 8,
  },
  mergeActionBtn: {
    backgroundColor: Colors.surface,
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: 12,
    padding: 12,
  },
  mergeActionTitle: {
    color: Colors.cyan,
    fontSize: 13,
    fontWeight: '800',
  },
  mergeActionDesc: {
    color: Colors.textMuted,
    fontSize: 11,
    marginTop: 2,
  },
  fadeHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  syncLinkText: {
    color: Colors.cyan,
    fontSize: 11,
    fontWeight: '700',
    marginBottom: 10,
  },
  muteRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 4,
  },
  muteText: {
    color: Colors.textSecondary,
    fontSize: 12,
    fontWeight: '700',
  },
  bottomDock: {
    flexDirection: 'row',
    backgroundColor: Colors.surface,
    borderTopWidth: 1,
    borderTopColor: Colors.border,
    paddingVertical: 8,
    paddingHorizontal: 6,
  },
  dockTab: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 4,
    borderRadius: 8,
  },
  dockTabActive: {
    backgroundColor: Colors.surfaceElevated,
  },
  dockIcon: {
    color: Colors.textSecondary,
    fontSize: 15,
    fontWeight: '700',
  },
  dockLabel: {
    color: Colors.textSecondary,
    fontSize: 10,
    fontWeight: '700',
    marginTop: 2,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.72)',
    justifyContent: 'flex-end',
  },
  modalCard: {
    backgroundColor: Colors.surface,
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    borderWidth: 1,
    borderColor: Colors.border,
    padding: 20,
  },
  modalTitle: {
    color: Colors.textPrimary,
    fontSize: 18,
    fontWeight: '800',
  },
  modalSubtitle: {
    color: Colors.textSecondary,
    fontSize: 12,
    marginTop: 4,
    marginBottom: 16,
  },
  subLabel: {
    color: Colors.textSecondary,
    fontSize: 11,
    fontWeight: '700',
    marginBottom: 8,
  },
  progressBox: {
    marginVertical: 12,
  },
  progressTrack: {
    height: 8,
    borderRadius: 4,
    backgroundColor: Colors.surfaceHighlight,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    backgroundColor: Colors.cyan,
  },
  progressCaption: {
    color: Colors.textSecondary,
    fontSize: 11,
    marginTop: 6,
  },
  exportDoneActions: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 8,
  },
  saveGalleryBtn: {
    flex: 1,
    backgroundColor: Colors.emerald,
    paddingVertical: 13,
    borderRadius: 12,
    alignItems: 'center',
  },
  saveGalleryText: {
    color: '#04130E',
    fontWeight: '800',
    fontSize: 13,
  },
  shareBtn: {
    flex: 1,
    backgroundColor: Colors.cyan,
    paddingVertical: 13,
    borderRadius: 12,
    alignItems: 'center',
  },
  shareBtnText: {
    color: '#041017',
    fontWeight: '800',
    fontSize: 13,
  },
  renderNowBtn: {
    backgroundColor: Colors.cyan,
    paddingVertical: 14,
    borderRadius: 12,
    alignItems: 'center',
    marginTop: 6,
  },
  renderNowText: {
    color: '#041017',
    fontSize: 14,
    fontWeight: '800',
  },
  closeModalBtn: {
    marginTop: 12,
    paddingVertical: 10,
    alignItems: 'center',
  },
  closeModalText: {
    color: Colors.textSecondary,
    fontSize: 13,
    fontWeight: '700',
  },
});
