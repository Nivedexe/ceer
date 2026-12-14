import { requireOptionalNativeModule } from 'expo-modules-core';
import {
  ExportProgressEvent,
  NativeExportPayload,
  RecordingConfig,
  RecordingStatus,
} from '../../src/types/timeline';

type ListenerSubscription = { remove: () => void };

interface NativeRecorduModule {
  isAvailable?: () => boolean;
  startScreenRecording: (configJson: string) => Promise<RecordingStatus>;
  pauseScreenRecording?: () => Promise<RecordingStatus>;
  resumeScreenRecording?: () => Promise<RecordingStatus>;
  stopScreenRecording: () => Promise<RecordingStatus>;
  getRecordingStatus: () => Promise<RecordingStatus>;
  canDrawOverlays?: () => Promise<boolean>;
  requestOverlayPermission?: () => Promise<boolean>;
  setFloatingOverlayEnabled?: (enabled: boolean, hideDuringRecord: boolean) => Promise<boolean>;
  isFloatingOverlayEnabled?: () => Promise<boolean>;
  requestPinHomeWidget?: () => Promise<boolean>;
  consumeLaunchShortcutAction?: () => Promise<string | null>;
  requestIosNotificationPermission?: () => Promise<boolean>;
  checkPendingBroadcastRecording?: () => Promise<string | null>;
  presentIosBroadcastPicker?: () => Promise<boolean>;
  exportTimeline: (payloadJson: string) => Promise<string>;
  cancelExport: () => Promise<boolean>;
  addListener?: (eventName: string, listener: (event: any) => void) => ListenerSubscription;
}

const RawNativeModule = requireOptionalNativeModule<NativeRecorduModule>('RecorduEngine');

export function isNativeGpuEngineAvailable(): boolean {
  return Boolean(RawNativeModule);
}

export async function startScreenRecording(config: RecordingConfig): Promise<RecordingStatus> {
  if (!RawNativeModule) {
    throw new Error(
      'Native GPU screen capture module (RecorduEngine) requires a compiled Android APK or iOS build.'
    );
  }
  return RawNativeModule.startScreenRecording(JSON.stringify(config));
}

export async function pauseScreenRecording(): Promise<RecordingStatus> {
  if (!RawNativeModule?.pauseScreenRecording) {
    return { isRecording: false, isPaused: false, durationMs: 0 };
  }
  return RawNativeModule.pauseScreenRecording();
}

export async function resumeScreenRecording(): Promise<RecordingStatus> {
  if (!RawNativeModule?.resumeScreenRecording) {
    return { isRecording: false, isPaused: false, durationMs: 0 };
  }
  return RawNativeModule.resumeScreenRecording();
}

export async function stopScreenRecording(): Promise<RecordingStatus> {
  if (!RawNativeModule) {
    return { isRecording: false, durationMs: 0 };
  }
  return RawNativeModule.stopScreenRecording();
}

export async function getRecordingStatus(): Promise<RecordingStatus> {
  if (!RawNativeModule) {
    return { isRecording: false, durationMs: 0 };
  }
  return RawNativeModule.getRecordingStatus();
}

export async function canDrawOverlays(): Promise<boolean> {
  if (!RawNativeModule?.canDrawOverlays) return false;
  return RawNativeModule.canDrawOverlays();
}

export async function requestOverlayPermission(): Promise<boolean> {
  if (!RawNativeModule?.requestOverlayPermission) return false;
  return RawNativeModule.requestOverlayPermission();
}

export async function setFloatingOverlayEnabled(
  enabled: boolean,
  hideDuringRecord = true
): Promise<boolean> {
  if (!RawNativeModule?.setFloatingOverlayEnabled) return false;
  return RawNativeModule.setFloatingOverlayEnabled(enabled, hideDuringRecord);
}

export async function isFloatingOverlayEnabled(): Promise<boolean> {
  if (!RawNativeModule?.isFloatingOverlayEnabled) return false;
  return RawNativeModule.isFloatingOverlayEnabled();
}

export async function requestPinHomeWidget(): Promise<boolean> {
  if (!RawNativeModule?.requestPinHomeWidget) return false;
  return RawNativeModule.requestPinHomeWidget();
}

export async function consumeLaunchShortcutAction(): Promise<string | null> {
  if (!RawNativeModule?.consumeLaunchShortcutAction) return null;
  return RawNativeModule.consumeLaunchShortcutAction();
}

export async function requestIosNotificationPermission(): Promise<boolean> {
  if (!RawNativeModule?.requestIosNotificationPermission) return true;
  return RawNativeModule.requestIosNotificationPermission();
}

export async function presentIosBroadcastPicker(): Promise<boolean> {
  if (!RawNativeModule?.presentIosBroadcastPicker) {
    return false;
  }
  return RawNativeModule.presentIosBroadcastPicker();
}

export async function checkPendingBroadcastRecording(): Promise<string | null> {
  if (!RawNativeModule?.checkPendingBroadcastRecording) {
    return null;
  }
  return RawNativeModule.checkPendingBroadcastRecording();
}

export async function exportTimelineWithGpu(payload: NativeExportPayload): Promise<string> {
  if (!RawNativeModule) {
    throw new Error(
      'Native GPU export engine (Media3 Transformer / AVFoundation+Metal) requires a compiled Android or iOS build.'
    );
  }
  return RawNativeModule.exportTimeline(JSON.stringify(payload));
}

export async function cancelGpuExport(): Promise<boolean> {
  if (!RawNativeModule) return false;
  return RawNativeModule.cancelExport();
}

export function subscribeExportProgress(
  callback: (event: ExportProgressEvent) => void
): ListenerSubscription {
  if (RawNativeModule && typeof RawNativeModule.addListener === 'function') {
    return RawNativeModule.addListener('onExportProgress', callback);
  }
  return { remove: () => {} };
}

export function subscribeRecordingStatus(
  callback: (event: RecordingStatus) => void
): ListenerSubscription {
  if (RawNativeModule && typeof RawNativeModule.addListener === 'function') {
    return RawNativeModule.addListener('onRecordingStatus', callback);
  }
  return { remove: () => {} };
}
