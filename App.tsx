import React, { useCallback, useEffect, useState } from 'react';
import {
  AppState,
  Platform,
  Pressable,
  SafeAreaView,
  StatusBar as RNStatusBar,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { consumeLaunchShortcutAction } from './modules/recordu-engine';
import { EditorScreen } from './src/screens/EditorScreen';
import { RecorderScreen } from './src/screens/RecorderScreen';
import { Colors } from './src/theme/colors';
import { ExportSettings, TimelineClip, TimelineProject } from './src/types/timeline';
import { mergeClipsIntoTimeline } from './src/utils/timelineEngine';

type WorkspaceMode = 'recorder' | 'editor';

export default function App() {
  const [mode, setMode] = useState<WorkspaceMode>('recorder');
  const [project, setProject] = useState<TimelineProject>({
    id: 'recordu_mobile_default',
    title: 'RECORDu Studio Cut',
    clips: [],
    audioOverlays: [],
    exportSettings: {
      targetFps: 60,
      resolution: '1080p',
      codec: 'h264',
      bitrateMbps: 16,
    },
  });

  const handleClipReady = useCallback((newClip: TimelineClip) => {
    setProject((prev) => ({
      ...prev,
      clips: mergeClipsIntoTimeline(prev.clips, [newClip]),
    }));
    setMode('editor');
  }, []);

  const handleUpdateClips = useCallback((clips: TimelineClip[]) => {
    setProject((prev) => ({ ...prev, clips }));
  }, []);

  const handleUpdateExportSettings = useCallback((exportSettings: ExportSettings) => {
    setProject((prev) => ({ ...prev, exportSettings }));
  }, []);

  useEffect(() => {
    const checkShortcut = async () => {
      const action = await consumeLaunchShortcutAction();
      if (action === 'open_editor') {
        setMode('editor');
      }
    };
    checkShortcut();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        checkShortcut();
      }
    });
    return () => sub.remove();
  }, []);

  return (
    <SafeAreaView style={styles.safeRoot}>
      <StatusBar style="light" />

      {/* Top Navigation Switcher */}
      <View style={styles.topNav}>
        <View style={styles.brandRow}>
          <View style={styles.brandDot} />
          <Text style={styles.brandName}>RECORDu</Text>
        </View>

        <View style={styles.modeSegment}>
          <Pressable
            onPress={() => setMode('recorder')}
            style={[styles.modeBtn, mode === 'recorder' && styles.modeBtnActive]}
          >
            <Text style={[styles.modeBtnText, mode === 'recorder' && styles.modeBtnTextActive]}>
              Recorder
            </Text>
          </Pressable>
          <Pressable
            onPress={() => setMode('editor')}
            style={[styles.modeBtn, mode === 'editor' && styles.modeBtnActive]}
          >
            <Text style={[styles.modeBtnText, mode === 'editor' && styles.modeBtnTextActive]}>
              Studio ({project.clips.length})
            </Text>
          </Pressable>
        </View>
      </View>

      <View style={styles.body}>
        {mode === 'recorder' ? (
          <RecorderScreen
            onClipReady={handleClipReady}
            onOpenEditor={() => setMode('editor')}
            existingClipCount={project.clips.length}
          />
        ) : (
          <EditorScreen
            project={project}
            onUpdateClips={handleUpdateClips}
            onUpdateExportSettings={handleUpdateExportSettings}
            onJumpToRecorder={() => setMode('recorder')}
          />
        )}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeRoot: {
    flex: 1,
    backgroundColor: Colors.bg,
    paddingTop: Platform.OS === 'android' ? RNStatusBar.currentHeight ?? 0 : 0,
  },
  topNav: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: Colors.border,
    backgroundColor: Colors.surface,
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  brandDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: Colors.recordRed,
    marginRight: 8,
  },
  brandName: {
    color: Colors.textPrimary,
    fontSize: 17,
    fontWeight: '900',
    letterSpacing: 0.5,
  },
  modeSegment: {
    flexDirection: 'row',
    backgroundColor: Colors.bg,
    borderRadius: 10,
    padding: 3,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  modeBtn: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 8,
  },
  modeBtnActive: {
    backgroundColor: Colors.surfaceElevated,
  },
  modeBtnText: {
    color: Colors.textMuted,
    fontSize: 12,
    fontWeight: '700',
  },
  modeBtnTextActive: {
    color: Colors.textPrimary,
  },
  body: {
    flex: 1,
  },
});
