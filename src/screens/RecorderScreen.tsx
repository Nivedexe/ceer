import React, { useEffect, useRef, useState } from 'react';
import {
  Alert,
  AppState,
  PermissionsAndroid,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import * as ImagePicker from 'expo-image-picker';
import {
  checkPendingBroadcastRecording,
  getRecordingStatus,
  isNativeGpuEngineAvailable,
  presentIosBroadcastPicker,
  startScreenRecording,
  stopScreenRecording,
  subscribeRecordingStatus,
} from '../../modules/recordu-engine';
import { TouchSlider } from '../components/TouchSlider';
import { Colors, formatDurationMs } from '../theme/colors';
import {
  CaptureFps,
  CaptureResolution,
  RecordingConfig,
  TimelineClip,
} from '../types/timeline';
import { createTimelineClip } from '../utils/timelineEngine';

interface RecorderScreenProps {
  onClipReady: (clip: TimelineClip) => void;
  onOpenEditor: () => void;
  existingClipCount: number;
}

export const RecorderScreen: React.FC<RecorderScreenProps> = ({
  onClipReady,
  onOpenEditor,
  existingClipCount,
}) => {
  const [config, setConfig] = useState<RecordingConfig>({
    fps: 60,
    resolution: '1080p',
    recordSystemAudio: true,
    recordMicrophone: false,
    bitrateMbps: 16,
  });

  const [isRecording, setIsRecording] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const startedAtRef = useRef<number | null>(null);
  const handledOutputUriRef = useRef<string | null>(null);
  const nativeReady = isNativeGpuEngineAvailable();

  // Poll elapsed timer smoothly while active
  useEffect(() => {
    if (!isRecording) return;
    const timer = setInterval(() => {
      if (startedAtRef.current) {
        setElapsedMs(Date.now() - startedAtRef.current);
      }
    }, 100);
    return () => clearInterval(timer);
  }, [isRecording]);

  // Listen to native foreground service / ReplayKit events and foreground returns
  useEffect(() => {
    const sub = subscribeRecordingStatus((status) => {
      setIsRecording(status.isRecording);
      if (!status.isRecording && status.outputUri) {
        if (handledOutputUriRef.current !== status.outputUri) {
          handledOutputUriRef.current = status.outputUri;
          const clip = createTimelineClip({
            name: `Capture ${new Date().toLocaleTimeString()}`,
            sourceUri: status.outputUri,
            sourceDurationMs: Math.max(1000, status.durationMs || elapsedMs || 5000),
            fps: status.fps ?? config.fps,
            width: status.width,
            height: status.height,
          });
          onClipReady(clip);
        }
      }
    });

    const appStateSub = AppState.addEventListener('change', async (nextState) => {
      if (nextState === 'active') {
        if (Platform.OS === 'ios') {
          const pendingUri = await checkPendingBroadcastRecording();
          if (pendingUri && handledOutputUriRef.current !== pendingUri) {
            handledOutputUriRef.current = pendingUri;
            onClipReady(
              createTimelineClip({
                name: `iOS Broadcast ${new Date().toLocaleTimeString()}`,
                sourceUri: pendingUri,
                sourceDurationMs: 10_000,
                fps: config.fps,
              })
            );
          }
        }
        const status = await getRecordingStatus();
        setIsRecording(status.isRecording);
        if (!status.isRecording && status.outputUri && handledOutputUriRef.current !== status.outputUri) {
          handledOutputUriRef.current = status.outputUri;
          onClipReady(
            createTimelineClip({
              name: `Capture ${new Date().toLocaleTimeString()}`,
              sourceUri: status.outputUri,
              sourceDurationMs: Math.max(1000, status.durationMs || 5000),
              fps: status.fps ?? config.fps,
            })
          );
        }
      }
    });

    return () => {
      sub.remove();
      appStateSub.remove();
    };
  }, [config.fps, elapsedMs, onClipReady]);

  const requestAndroidRuntimePermissions = async () => {
    if (Platform.OS !== 'android') return true;
    try {
      const perms: (typeof PermissionsAndroid.PERMISSIONS)[keyof typeof PermissionsAndroid.PERMISSIONS][] = [];
      if (config.recordMicrophone) {
        perms.push(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
      }
      if (Number(Platform.Version) >= 33) {
        perms.push(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
      }
      if (perms.length > 0) {
        await PermissionsAndroid.requestMultiple(perms);
      }
      return true;
    } catch {
      return true;
    }
  };

  const handleToggleRecord = async () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});

    if (isRecording) {
      try {
        const res = await stopScreenRecording();
        setIsRecording(false);
        startedAtRef.current = null;
        if (res.outputUri && handledOutputUriRef.current !== res.outputUri) {
          handledOutputUriRef.current = res.outputUri;
          onClipReady(
            createTimelineClip({
              name: `Capture ${new Date().toLocaleTimeString()}`,
              sourceUri: res.outputUri,
              sourceDurationMs: Math.max(1000, res.durationMs || elapsedMs || 4000),
              fps: res.fps ?? config.fps,
              width: res.width,
              height: res.height,
            })
          );
        }
      } catch (err: any) {
        Alert.alert('Stop Failed', err?.message ?? 'Could not finalize screen recording.');
      }
      return;
    }

    try {
      await requestAndroidRuntimePermissions();
      const status = await startScreenRecording(config);
      if (status.isRecording) {
        startedAtRef.current = Date.now();
        setElapsedMs(0);
        setIsRecording(true);
      }
    } catch (err: any) {
      Alert.alert(
        'Screen Recording Unavailable',
        err?.message ??
          'Build the native Android APK or iOS Dev Client to enable hardware GPU screen recording.'
      );
    }
  };

  const handleIosSystemBroadcast = async () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    const opened = await presentIosBroadcastPicker();
    if (!opened) {
      Alert.alert(
        'iOS Broadcast Extension',
        'Compile the iOS target with the BroadcastExtension to record games and third-party apps across iOS.'
      );
    }
  };

  const handleImportFromGallery = async () => {
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      Alert.alert('Permission Needed', 'Grant media library permission to import video clips.');
      return;
    }

    const picked = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['videos'],
      allowsMultipleSelection: true,
      quality: 1,
    });

    if (!picked.canceled && picked.assets.length > 0) {
      picked.assets.forEach((asset, index) => {
        onClipReady(
          createTimelineClip({
            name: asset.fileName ?? `Imported Clip ${index + 1}`,
            sourceUri: asset.uri,
            sourceDurationMs: asset.duration && asset.duration > 0 ? asset.duration : 8000,
            width: asset.width,
            height: asset.height,
          })
        );
      });
    }
  };

  const gpuPipelineBadge =
    Platform.OS === 'ios'
      ? 'ReplayKit • VideoToolbox Hardware GPU'
      : 'MediaProjection • Zero-Copy MediaCodec GPU';

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      {/* Hardware Engine Banner */}
      <View style={styles.enginePill}>
        <View
          style={[
            styles.statusDot,
            { backgroundColor: nativeReady ? Colors.emerald : Colors.amber },
          ]}
        />
        <Text style={styles.engineText}>{gpuPipelineBadge}</Text>
      </View>

      {/* Hero Capture Dial */}
      <View style={styles.heroCard}>
        <Text style={styles.timerLabel}>
          {isRecording ? 'RECORDING LIVE ON GPU' : 'READY TO CAPTURE'}
        </Text>
        <Text style={[styles.timerDigits, isRecording && { color: Colors.recordRed }]}>
          {formatDurationMs(isRecording ? elapsedMs : 0)}
        </Text>

        <Pressable
          onPress={handleToggleRecord}
          style={({ pressed }) => [
            styles.recordOuterRing,
            isRecording && styles.recordOuterRingActive,
            pressed && { transform: [{ scale: 0.96 }] },
          ]}
        >
          <View style={[styles.recordInnerCore, isRecording && styles.recordInnerStop]} />
        </Pressable>

        <Text style={styles.recordHint}>
          {isRecording
            ? 'Tap square or use notification shade to stop & open in Editor'
            : Platform.OS === 'ios'
              ? 'Tap to record in-app, or launch System Broadcast below for games'
              : 'Tap to start zero-copy Android GPU screen + internal audio capture'}
        </Text>

        {Platform.OS === 'ios' && !isRecording && (
          <Pressable style={styles.iosBroadcastBtn} onPress={handleIosSystemBroadcast}>
            <Text style={styles.iosBroadcastText}>
              Launch System-Wide iOS Screen & Game Broadcast
            </Text>
          </Pressable>
        )}
      </View>

      {/* Capture Speed / FPS & Resolution */}
      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Capture Speed & Quality</Text>

        <Text style={styles.subLabel}>Frame Rate (Higher FPS = Smoother Motion Blur & Slow-Mo)</Text>
        <View style={styles.pillRow}>
          {([30, 60, 120] as CaptureFps[]).map((fpsOpt) => {
            const active = config.fps === fpsOpt;
            return (
              <Pressable
                key={fpsOpt}
                disabled={isRecording}
                onPress={() => setConfig((c) => ({ ...c, fps: fpsOpt }))}
                style={[styles.optionPill, active && styles.optionPillActive]}
              >
                <Text style={[styles.optionPillText, active && styles.optionPillTextActive]}>
                  {fpsOpt === 120 ? '120 FPS Pro' : `${fpsOpt} FPS`}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <Text style={styles.subLabel}>Output Resolution</Text>
        <View style={styles.pillRow}>
          {(['720p', '1080p', 'native'] as CaptureResolution[]).map((resOpt) => {
            const active = config.resolution === resOpt;
            return (
              <Pressable
                key={resOpt}
                disabled={isRecording}
                onPress={() => setConfig((c) => ({ ...c, resolution: resOpt }))}
                style={[styles.optionPill, active && styles.optionPillActive]}
              >
                <Text style={[styles.optionPillText, active && styles.optionPillTextActive]}>
                  {resOpt.toUpperCase()}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <View style={{ marginTop: 8 }}>
          <TouchSlider
            label="Hardware Encoder Bitrate"
            valueLabel={`${config.bitrateMbps} Mbps`}
            value={config.bitrateMbps}
            min={6}
            max={36}
            step={2}
            accentColor={Colors.cyan}
            onChange={(bitrateMbps) => setConfig((c) => ({ ...c, bitrateMbps }))}
          />
        </View>
      </View>

      {/* Dual Audio Capture Matrix */}
      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Audio Sources</Text>

        <View style={styles.switchRow}>
          <View style={{ flex: 1, paddingRight: 12 }}>
            <Text style={styles.switchTitle}>Internal Device & Game Audio</Text>
            <Text style={styles.switchDesc}>
              Captures crisp digital app/game sound directly without speaker echo
            </Text>
          </View>
          <Switch
            disabled={isRecording}
            value={config.recordSystemAudio}
            onValueChange={(recordSystemAudio) =>
              setConfig((c) => ({ ...c, recordSystemAudio }))
            }
            trackColor={{ false: Colors.surfaceHighlight, true: Colors.cyan }}
          />
        </View>

        <View style={[styles.switchRow, { borderBottomWidth: 0, paddingBottom: 0 }]}>
          <View style={{ flex: 1, paddingRight: 12 }}>
            <Text style={styles.switchTitle}>Microphone Voiceover</Text>
            <Text style={styles.switchDesc}>
              Mixes live commentary alongside internal system audio in hardware AAC
            </Text>
          </View>
          <Switch
            disabled={isRecording}
            value={config.recordMicrophone}
            onValueChange={(recordMicrophone) =>
              setConfig((c) => ({ ...c, recordMicrophone }))
            }
            trackColor={{ false: Colors.surfaceHighlight, true: Colors.recordRed }}
          />
        </View>
      </View>

      {/* Quick Actions to Mini-CapCut Editor */}
      <View style={styles.bottomActions}>
        <Pressable style={styles.secondaryActionBtn} onPress={handleImportFromGallery}>
          <Text style={styles.secondaryActionText}>+ Import Video Clips to Edit</Text>
        </Pressable>

        {existingClipCount > 0 && (
          <Pressable style={styles.primaryEditorBtn} onPress={onOpenEditor}>
            <Text style={styles.primaryEditorText}>
              Open Timeline Studio ({existingClipCount} {existingClipCount === 1 ? 'Clip' : 'Clips'}) →
            </Text>
          </Pressable>
        )}
      </View>
    </ScrollView>
  );
};

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: Colors.bg,
  },
  content: {
    padding: 16,
    paddingBottom: 36,
  },
  enginePill: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'center',
    backgroundColor: Colors.surfaceElevated,
    borderWidth: 1,
    borderColor: Colors.border,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    marginBottom: 14,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    marginRight: 8,
  },
  engineText: {
    color: Colors.textSecondary,
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.3,
  },
  heroCard: {
    backgroundColor: Colors.surface,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: Colors.border,
    paddingVertical: 24,
    paddingHorizontal: 18,
    alignItems: 'center',
    marginBottom: 14,
  },
  timerLabel: {
    color: Colors.textMuted,
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 1.2,
  },
  timerDigits: {
    color: Colors.textPrimary,
    fontSize: 40,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
    marginVertical: 8,
  },
  recordOuterRing: {
    width: 88,
    height: 88,
    borderRadius: 44,
    borderWidth: 4,
    borderColor: Colors.textPrimary,
    alignItems: 'center',
    justifyContent: 'center',
    marginVertical: 10,
  },
  recordOuterRingActive: {
    borderColor: Colors.recordRed,
    backgroundColor: Colors.recordRedSoft,
  },
  recordInnerCore: {
    width: 66,
    height: 66,
    borderRadius: 33,
    backgroundColor: Colors.recordRed,
  },
  recordInnerStop: {
    width: 34,
    height: 34,
    borderRadius: 8,
    backgroundColor: Colors.recordRed,
  },
  recordHint: {
    color: Colors.textSecondary,
    fontSize: 12,
    textAlign: 'center',
    marginTop: 6,
    lineHeight: 17,
  },
  iosBroadcastBtn: {
    marginTop: 14,
    backgroundColor: Colors.cyanSoft,
    borderWidth: 1,
    borderColor: Colors.cyan,
    borderRadius: 12,
    paddingVertical: 10,
    paddingHorizontal: 16,
  },
  iosBroadcastText: {
    color: Colors.cyan,
    fontSize: 12,
    fontWeight: '700',
  },
  card: {
    backgroundColor: Colors.surface,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: Colors.border,
    padding: 16,
    marginBottom: 14,
  },
  sectionTitle: {
    color: Colors.textPrimary,
    fontSize: 14,
    fontWeight: '800',
    marginBottom: 12,
  },
  subLabel: {
    color: Colors.textSecondary,
    fontSize: 12,
    fontWeight: '600',
    marginBottom: 8,
  },
  pillRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 14,
  },
  optionPill: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: Colors.surfaceElevated,
    borderWidth: 1,
    borderColor: Colors.border,
    alignItems: 'center',
  },
  optionPillActive: {
    backgroundColor: Colors.cyanSoft,
    borderColor: Colors.cyan,
  },
  optionPillText: {
    color: Colors.textSecondary,
    fontSize: 12,
    fontWeight: '700',
  },
  optionPillTextActive: {
    color: Colors.cyan,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: Colors.border,
  },
  switchTitle: {
    color: Colors.textPrimary,
    fontSize: 13,
    fontWeight: '700',
  },
  switchDesc: {
    color: Colors.textMuted,
    fontSize: 11,
    marginTop: 2,
  },
  bottomActions: {
    gap: 10,
    marginTop: 4,
  },
  secondaryActionBtn: {
    backgroundColor: Colors.surfaceElevated,
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
  },
  secondaryActionText: {
    color: Colors.textPrimary,
    fontSize: 13,
    fontWeight: '700',
  },
  primaryEditorBtn: {
    backgroundColor: Colors.cyan,
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
  },
  primaryEditorText: {
    color: '#041017',
    fontSize: 14,
    fontWeight: '800',
  },
});
