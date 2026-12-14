import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  AppState,
  Linking,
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
  canDrawOverlays,
  checkPendingBroadcastRecording,
  getRecordingStatus,
  isFloatingOverlayEnabled,
  isNativeGpuEngineAvailable,
  pauseScreenRecording,
  presentIosBroadcastPicker,
  requestIosNotificationPermission,
  requestOverlayPermission,
  requestPinHomeWidget,
  resumeScreenRecording,
  setFloatingOverlayEnabled,
  startScreenRecording,
  stopScreenRecording,
  subscribeRecordingStatus,
} from '../../modules/recordu-engine';
import { TouchSlider } from '../components/TouchSlider';
import { Colors, formatDurationMs } from '../theme/colors';
import {
  CaptureFps,
  CaptureResolution,
  CountdownSeconds,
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
    countdownSec: 3,
    autoMinimizeOnStart: true,
    hideOverlayDuringRecord: true,
    shakeToStop: false,
  });

  const [isRecording, setIsRecording] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [isCountdown, setIsCountdown] = useState(false);
  const [countdownRem, setCountdownRem] = useState(0);
  const [elapsedMs, setElapsedMs] = useState(0);

  const [notifGranted, setNotifGranted] = useState<boolean>(true);
  const [overlayPermGranted, setOverlayPermGranted] = useState<boolean>(false);
  const [overlayBubbleActive, setOverlayBubbleActive] = useState<boolean>(false);
  const wantOverlayOnReturnRef = useRef(false);

  const handledOutputUriRef = useRef<string | null>(null);
  const nativeReady = isNativeGpuEngineAvailable();

  // 1. Ask Notification Permission FIRST on initial launch + check Overlay state
  const ensureNotificationPermissionFirst = useCallback(async (openSettingsIfBlocked = false) => {
    if (Platform.OS === 'android') {
      if (Number(Platform.Version) < 33) {
        setNotifGranted(true);
        return true;
      }
      try {
        const already = await PermissionsAndroid.check(
          PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS
        );
        if (already) {
          setNotifGranted(true);
          return true;
        }
        const res = await PermissionsAndroid.request(
          PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS
        );
        const granted = res === PermissionsAndroid.RESULTS.GRANTED;
        setNotifGranted(granted);
        if (!granted && openSettingsIfBlocked) {
          Linking.openSettings().catch(() => {});
        }
        return granted;
      } catch {
        return false;
      }
    } else if (Platform.OS === 'ios') {
      const granted = await requestIosNotificationPermission();
      setNotifGranted(granted);
      if (!granted && openSettingsIfBlocked) {
        Linking.openSettings().catch(() => {});
      }
      return granted;
    }
    return true;
  }, []);

  const syncOverlayAndRecorderState = useCallback(async () => {
    if (Platform.OS === 'android') {
      const canDraw = await canDrawOverlays();
      setOverlayPermGranted(canDraw);

      if (canDraw && wantOverlayOnReturnRef.current) {
        wantOverlayOnReturnRef.current = false;
        const started = await setFloatingOverlayEnabled(
          true,
          config.hideOverlayDuringRecord ?? true
        );
        setOverlayBubbleActive(started);
      } else {
        const running = await isFloatingOverlayEnabled();
        setOverlayBubbleActive(running);
      }

      if (Number(Platform.Version) >= 33) {
        const hasNotif = await PermissionsAndroid.check(
          PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS
        );
        setNotifGranted(hasNotif);
      }
    }

    const status = await getRecordingStatus();
    setIsRecording(status.isRecording);
    setIsPaused(Boolean(status.isPaused));
    setIsCountdown(Boolean(status.isCountdown));
    setCountdownRem(status.countdownRemaining ?? 0);
    if (status.isRecording) {
      setElapsedMs(status.durationMs || 0);
    }
    if (!status.isRecording && status.outputUri && handledOutputUriRef.current !== status.outputUri) {
      handledOutputUriRef.current = status.outputUri;
      onClipReady(
        createTimelineClip({
          name: `Capture ${new Date().toLocaleTimeString()}`,
          sourceUri: status.outputUri,
          sourceDurationMs: Math.max(1000, status.durationMs || 5000),
          fps: status.fps ?? config.fps,
          width: status.width,
          height: status.height,
        })
      );
    }
  }, [config.fps, config.hideOverlayDuringRecord, onClipReady]);

  useEffect(() => {
    let mounted = true;
    const timer = setTimeout(async () => {
      if (!mounted) return;
      await ensureNotificationPermissionFirst(false);
      if (mounted) {
        await syncOverlayAndRecorderState();
      }
    }, 50);
    return () => {
      mounted = false;
      clearTimeout(timer);
    };
  }, [ensureNotificationPermissionFirst, syncOverlayAndRecorderState]);

  // Poll live pause-aware duration from native service while recording
  useEffect(() => {
    if (!isRecording && !isCountdown) return;
    const timer = setInterval(async () => {
      const status = await getRecordingStatus();
      setIsRecording(status.isRecording);
      setIsPaused(Boolean(status.isPaused));
      setIsCountdown(Boolean(status.isCountdown));
      setCountdownRem(status.countdownRemaining ?? 0);
      if (status.isRecording) {
        setElapsedMs(status.durationMs || 0);
      }
    }, 200);
    return () => clearInterval(timer);
  }, [isCountdown, isRecording]);

  // Subscribe to native foreground service events and foreground AppState returns
  useEffect(() => {
    const sub = subscribeRecordingStatus((status) => {
      setIsRecording(status.isRecording);
      setIsPaused(Boolean(status.isPaused));
      setIsCountdown(Boolean(status.isCountdown));
      setCountdownRem(status.countdownRemaining ?? 0);
      if (status.isRecording) {
        setElapsedMs(status.durationMs || 0);
      }
      if (!status.isRecording && !status.isCountdown && status.outputUri) {
        if (handledOutputUriRef.current !== status.outputUri) {
          handledOutputUriRef.current = status.outputUri;
          onClipReady(
            createTimelineClip({
              name: `Capture ${new Date().toLocaleTimeString()}`,
              sourceUri: status.outputUri,
              sourceDurationMs: Math.max(1000, status.durationMs || elapsedMs || 5000),
              fps: status.fps ?? config.fps,
              width: status.width,
              height: status.height,
            })
          );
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
        await syncOverlayAndRecorderState();
      }
    });

    return () => {
      sub.remove();
      appStateSub.remove();
    };
  }, [config.fps, elapsedMs, onClipReady, syncOverlayAndRecorderState]);

  const requestPreCapturePermissions = async () => {
    // Always ask Notification permission first so Pause/Stop shade controls appear
    await ensureNotificationPermissionFirst(false);
    if (Platform.OS === 'android' && config.recordMicrophone) {
      try {
        await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
      } catch {}
    }
  };

  const handleStartWithOverride = async (overridePatch?: Partial<RecordingConfig>) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
    try {
      await requestPreCapturePermissions();
      const effectiveCfg: RecordingConfig = { ...config, ...overridePatch };
      const status = await startScreenRecording(effectiveCfg);
      setIsRecording(status.isRecording);
      setIsPaused(Boolean(status.isPaused));
      setIsCountdown(Boolean(status.isCountdown));
      setCountdownRem(status.countdownRemaining ?? 0);
      setElapsedMs(0);
    } catch (err: any) {
      Alert.alert(
        'Screen Recording Cancelled',
        err?.message ?? 'Accept the system screen capture prompt to start recording.'
      );
    }
  };

  const handlePauseOrResume = async () => {
    Haptics.selectionAsync().catch(() => {});
    if (isPaused) {
      const status = await resumeScreenRecording();
      setIsPaused(Boolean(status.isPaused));
    } else {
      const status = await pauseScreenRecording();
      setIsPaused(Boolean(status.isPaused));
    }
  };

  const handleQuickStop = async () => {
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    try {
      const res = await stopScreenRecording();
      setIsRecording(false);
      setIsPaused(false);
      setIsCountdown(false);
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
  };

  const handleToggleFloatingOverlay = async (enable: boolean) => {
    Haptics.selectionAsync().catch(() => {});
    if (!enable) {
      await setFloatingOverlayEnabled(false, config.hideOverlayDuringRecord ?? true);
      setOverlayBubbleActive(false);
      return;
    }

    const canDraw = await canDrawOverlays();
    if (!canDraw) {
      Alert.alert(
        'Allow Display Over Other Apps',
        'Enable "Appear on top / Display over other apps" for RECORDu so the floating quick-control bubble works over games and apps (it automatically hides itself from your recorded video!).',
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Open Permission',
            onPress: async () => {
              wantOverlayOnReturnRef.current = true;
              await requestOverlayPermission();
            },
          },
        ]
      );
      return;
    }

    const started = await setFloatingOverlayEnabled(true, config.hideOverlayDuringRecord ?? true);
    setOverlayBubbleActive(started);
  };

  const handleStealthToggle = async (hideOverlayDuringRecord: boolean) => {
    setConfig((c) => ({ ...c, hideOverlayDuringRecord }));
    if (overlayBubbleActive) {
      await setFloatingOverlayEnabled(true, hideOverlayDuringRecord);
    }
  };

  const handlePinHomeWidget = async () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    const pinned = await requestPinHomeWidget();
    if (!pinned) {
      Alert.alert(
        'Home Screen Widget Ready',
        'Long-press your Android Home Screen → Widgets → RECORDu Quick Studio to place the 1-tap Record / Pause / Overlay widget.'
      );
    }
  };

  const handleIosSystemBroadcast = async () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    await ensureNotificationPermissionFirst(false);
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
      ? '100% Offline • ReplayKit + VideoToolbox GPU'
      : '100% Offline • Zero-Copy MediaCodec GPU';

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      {/* Top Hardware & Permissions Readiness Row */}
      <View style={styles.badgeWrapRow}>
        <View style={styles.enginePill}>
          <View
            style={[
              styles.statusDot,
              { backgroundColor: nativeReady ? Colors.emerald : Colors.amber },
            ]}
          />
          <Text style={styles.engineText}>{gpuPipelineBadge}</Text>
        </View>

        <Pressable
          onPress={() => ensureNotificationPermissionFirst(true)}
          style={[
            styles.permBadge,
            notifGranted ? styles.permBadgeOk : styles.permBadgeWarn,
          ]}
        >
          <Text
            style={[
              styles.permBadgeText,
              { color: notifGranted ? Colors.emerald : Colors.amber },
            ]}
          >
            {notifGranted ? '✓ Notifications On' : '! Allow Notifications'}
          </Text>
        </Pressable>
      </View>

      {/* Hero Capture Dial + Quick Start / Pause / Stop Controls */}
      <View style={styles.heroCard}>
        <Text
          style={[
            styles.timerLabel,
            isPaused && { color: Colors.amber },
            isRecording && !isPaused && { color: Colors.recordRed },
          ]}
        >
          {isCountdown
            ? `STARTING IN ${countdownRem}s...`
            : isRecording
              ? isPaused
                ? 'RECORDING PAUSED'
                : 'RECORDING LIVE ON GPU'
              : 'READY TO CAPTURE'}
        </Text>

        <Text
          style={[
            styles.timerDigits,
            isRecording && !isPaused && { color: Colors.recordRed },
            isPaused && { color: Colors.amber },
          ]}
        >
          {isCountdown ? `00:0${countdownRem}.0` : formatDurationMs(isRecording ? elapsedMs : 0)}
        </Text>

        {!isRecording && !isCountdown ? (
          <>
            <Pressable
              onPress={() => handleStartWithOverride()}
              style={({ pressed }) => [
                styles.recordOuterRing,
                pressed && { transform: [{ scale: 0.96 }] },
              ]}
            >
              <View style={styles.recordInnerCore} />
            </Pressable>

            {/* Quick-Start Row: Instant 0s Start & 120 FPS Pro Start */}
            <View style={styles.quickLaunchRow}>
              <Pressable
                style={styles.quickChipBtn}
                onPress={() =>
                  handleStartWithOverride({ countdownSec: 0, autoMinimizeOnStart: true })
                }
              >
                <Text style={styles.quickChipText}>⚡ Instant Start (0s)</Text>
              </Pressable>

              <Pressable
                style={[styles.quickChipBtn, { borderColor: Colors.cyan }]}
                onPress={() =>
                  handleStartWithOverride({ fps: 120, countdownSec: 3, autoMinimizeOnStart: true })
                }
              >
                <Text style={[styles.quickChipText, { color: Colors.cyan }]}>
                  ★ Quick 120 FPS Pro
                </Text>
              </Pressable>
            </View>
          </>
        ) : (
          /* Active Recording or Countdown Quick Pause / Resume / Stop Transport */
          <View style={styles.liveTransportRow}>
            {isRecording && (
              <Pressable
                onPress={handlePauseOrResume}
                style={[
                  styles.transportActionBtn,
                  isPaused ? styles.resumeBtn : styles.pauseBtn,
                ]}
              >
                <Text
                  style={[
                    styles.transportActionText,
                    isPaused && { color: '#04130E' },
                  ]}
                >
                  {isPaused ? '▶ Resume' : '⏸ Pause'}
                </Text>
              </Pressable>
            )}

            <Pressable
              onPress={handleQuickStop}
              style={[styles.transportActionBtn, styles.stopBtn]}
            >
              <Text style={styles.transportActionText}>
                {isCountdown ? '✕ Cancel' : '⏹ Quick Stop'}
              </Text>
            </Pressable>
          </View>
        )}

        <Text style={styles.recordHint}>
          {isRecording
            ? 'Control anytime from Notification Shade, Stealth Edge Overlay, Widget, or Shake'
            : Platform.OS === 'ios'
              ? 'Tap to capture, or launch System Broadcast below for games & apps'
              : 'Auto-minimizes & hides floating overlay so only clean screen video is recorded'}
        </Text>

        {Platform.OS === 'ios' && !isRecording && (
          <Pressable style={styles.iosBroadcastBtn} onPress={handleIosSystemBroadcast}>
            <Text style={styles.iosBroadcastText}>
              Launch System-Wide iOS Screen & Game Broadcast
            </Text>
          </Pressable>
        )}
      </View>

      {/* Floating Screen Overlay & Zero-Pixel Stealth Control Card (Android) */}
      {Platform.OS === 'android' && (
        <View style={styles.card}>
          <View style={styles.cardHeaderBetween}>
            <Text style={styles.sectionTitle}>Floating Screen Overlay & Widget</Text>
            <Text
              style={[
                styles.miniStatusTag,
                { color: overlayPermGranted ? Colors.emerald : Colors.amber },
              ]}
            >
              {overlayPermGranted ? 'Overlay Allowed' : 'Needs Permission'}
            </Text>
          </View>

          <View style={styles.switchRow}>
            <View style={{ flex: 1, paddingRight: 12 }}>
              <Text style={styles.switchTitle}>Floating Quick-Control Bubble</Text>
              <Text style={styles.switchDesc}>
                Accessibility-style floating pill over any game or app for 1-tap Record, Pause & Stop
              </Text>
            </View>
            <Switch
              value={overlayBubbleActive}
              onValueChange={handleToggleFloatingOverlay}
              trackColor={{ false: Colors.surfaceHighlight, true: Colors.cyan }}
            />
          </View>

          <View style={styles.switchRow}>
            <View style={{ flex: 1, paddingRight: 12 }}>
              <Text style={styles.switchTitle}>Hide Overlay in Recorded Video (Stealth)</Text>
              <Text style={styles.switchDesc}>
                100% invisible in recorded video! Tap docked edge to Pause & show controls, double-tap edge to Quick Stop
              </Text>
            </View>
            <Switch
              value={config.hideOverlayDuringRecord ?? true}
              onValueChange={handleStealthToggle}
              trackColor={{ false: Colors.surfaceHighlight, true: Colors.emerald }}
            />
          </View>

          <Pressable style={styles.widgetPinBtn} onPress={handlePinHomeWidget}>
            <Text style={styles.widgetPinTitle}>＋ Add Quick-Record Widget to Home Screen</Text>
            <Text style={styles.widgetPinSub}>
              Also available in Swipe-Down Quick Settings Tile & App Icon Long-Press
            </Text>
          </Pressable>
        </View>
      )}

      {/* Quick Start & Quick Stop Workflow Options */}
      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Quick Start & Quick Stop Options</Text>

        <Text style={styles.subLabel}>Pre-Record Countdown</Text>
        <View style={styles.pillRow}>
          {([0, 3, 5] as CountdownSeconds[]).map((sec) => {
            const active = (config.countdownSec ?? 3) === sec;
            return (
              <Pressable
                key={sec}
                disabled={isRecording}
                onPress={() => setConfig((c) => ({ ...c, countdownSec: sec }))}
                style={[styles.optionPill, active && styles.optionPillActive]}
              >
                <Text style={[styles.optionPillText, active && styles.optionPillTextActive]}>
                  {sec === 0 ? 'Instant (0s)' : `${sec}s Timer`}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <View style={styles.switchRow}>
          <View style={{ flex: 1, paddingRight: 12 }}>
            <Text style={styles.switchTitle}>Auto-Minimize App on Start</Text>
            <Text style={styles.switchDesc}>
              Automatically switches to your Home Screen / previous app before recording starts
            </Text>
          </View>
          <Switch
            disabled={isRecording}
            value={config.autoMinimizeOnStart ?? true}
            onValueChange={(autoMinimizeOnStart) =>
              setConfig((c) => ({ ...c, autoMinimizeOnStart }))
            }
            trackColor={{ false: Colors.surfaceHighlight, true: Colors.cyan }}
          />
        </View>

        {Platform.OS === 'android' && (
          <View style={[styles.switchRow, { borderBottomWidth: 0, paddingBottom: 0 }]}>
            <View style={{ flex: 1, paddingRight: 12 }}>
              <Text style={styles.switchTitle}>Shake Phone to Quick Stop</Text>
              <Text style={styles.switchDesc}>
                Shake your phone firmly twice to stop & save recording hands-free
              </Text>
            </View>
            <Switch
              disabled={isRecording}
              value={config.shakeToStop ?? false}
              onValueChange={(shakeToStop) => setConfig((c) => ({ ...c, shakeToStop }))}
              trackColor={{ false: Colors.surfaceHighlight, true: Colors.amber }}
            />
          </View>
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
  badgeWrapRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: 8,
    marginBottom: 14,
  },
  enginePill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.surfaceElevated,
    borderWidth: 1,
    borderColor: Colors.border,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    marginRight: 7,
  },
  engineText: {
    color: Colors.textSecondary,
    fontSize: 11,
    fontWeight: '700',
  },
  permBadge: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  permBadgeOk: {
    backgroundColor: Colors.emeraldSoft,
    borderColor: Colors.emerald,
  },
  permBadgeWarn: {
    backgroundColor: Colors.amberSoft,
    borderColor: Colors.amber,
  },
  permBadgeText: {
    fontSize: 11,
    fontWeight: '800',
  },
  heroCard: {
    backgroundColor: Colors.surface,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: Colors.border,
    paddingVertical: 22,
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
    marginVertical: 6,
  },
  recordOuterRing: {
    width: 86,
    height: 86,
    borderRadius: 43,
    borderWidth: 4,
    borderColor: Colors.textPrimary,
    alignItems: 'center',
    justifyContent: 'center',
    marginVertical: 8,
  },
  recordInnerCore: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: Colors.recordRed,
  },
  quickLaunchRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 8,
    marginBottom: 4,
  },
  quickChipBtn: {
    backgroundColor: Colors.surfaceElevated,
    borderWidth: 1,
    borderColor: Colors.border,
    paddingHorizontal: 13,
    paddingVertical: 8,
    borderRadius: 999,
  },
  quickChipText: {
    color: Colors.textPrimary,
    fontSize: 11,
    fontWeight: '800',
  },
  liveTransportRow: {
    flexDirection: 'row',
    gap: 12,
    marginVertical: 14,
  },
  transportActionBtn: {
    paddingVertical: 13,
    paddingHorizontal: 22,
    borderRadius: 14,
    minWidth: 128,
    alignItems: 'center',
  },
  pauseBtn: {
    backgroundColor: Colors.surfaceElevated,
    borderWidth: 1.5,
    borderColor: Colors.amber,
  },
  resumeBtn: {
    backgroundColor: Colors.emerald,
  },
  stopBtn: {
    backgroundColor: Colors.recordRed,
  },
  transportActionText: {
    color: Colors.textPrimary,
    fontSize: 14,
    fontWeight: '800',
  },
  recordHint: {
    color: Colors.textSecondary,
    fontSize: 11,
    textAlign: 'center',
    marginTop: 6,
    lineHeight: 16,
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
  cardHeaderBetween: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  sectionTitle: {
    color: Colors.textPrimary,
    fontSize: 14,
    fontWeight: '800',
    marginBottom: 8,
  },
  miniStatusTag: {
    fontSize: 11,
    fontWeight: '700',
    marginBottom: 8,
  },
  widgetPinBtn: {
    marginTop: 12,
    backgroundColor: Colors.cyanSoft,
    borderWidth: 1,
    borderColor: Colors.cyan,
    borderRadius: 12,
    paddingVertical: 11,
    paddingHorizontal: 14,
    alignItems: 'center',
  },
  widgetPinTitle: {
    color: Colors.cyan,
    fontSize: 12,
    fontWeight: '800',
  },
  widgetPinSub: {
    color: Colors.textSecondary,
    fontSize: 10,
    marginTop: 3,
    textAlign: 'center',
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
    marginBottom: 12,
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
    lineHeight: 15,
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
