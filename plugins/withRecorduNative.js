const {
  withAndroidManifest,
  withAppBuildGradle,
  withInfoPlist,
  withEntitlementsPlist,
} = require('expo/config-plugins');

const ANDROID_PERMISSIONS = [
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION',
  'android.permission.FOREGROUND_SERVICE_MICROPHONE',
  'android.permission.RECORD_AUDIO',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.SYSTEM_ALERT_WINDOW',
  'android.permission.VIBRATE',
  'android.permission.READ_MEDIA_VIDEO',
  'android.permission.READ_MEDIA_AUDIO',
];

const APP_GROUP_ID = 'group.com.recordu.shared';
const BROADCAST_EXTENSION_BUNDLE_SUFFIX = 'BroadcastExtension';

function withRecorduAndroid(config) {
  return withAndroidManifest(config, (modConfig) => {
    const manifest = modConfig.modResults.manifest;
    manifest['uses-permission'] = manifest['uses-permission'] || [];

    for (const perm of ANDROID_PERMISSIONS) {
      const exists = manifest['uses-permission'].some(
        (item) => item.$ && item.$['android:name'] === perm
      );
      if (!exists) {
        manifest['uses-permission'].push({
          $: { 'android:name': perm },
        });
      }
    }

    const mainApp = manifest.application && manifest.application[0];
    if (mainApp) {
      mainApp.service = mainApp.service || [];
      const serviceName = 'com.recordu.engine.ScreenRecordService';
      const hasService = mainApp.service.some(
        (s) => s.$ && s.$['android:name'] === serviceName
      );
      if (!hasService) {
        mainApp.service.push({
          $: {
            'android:name': serviceName,
            'android:enabled': 'true',
            'android:exported': 'false',
            'android:foregroundServiceType': 'mediaProjection|microphone',
          },
        });
      }

      // Attach Home Screen App Icon Long-Press Quick Start Shortcuts to MainActivity
      const mainActivity = (mainApp.activity || []).find(
        (a) => a.$ && a.$['android:name'] === '.MainActivity'
      );
      if (mainActivity) {
        mainActivity['meta-data'] = mainActivity['meta-data'] || [];
        const hasShortcuts = mainActivity['meta-data'].some(
          (m) => m.$ && m.$['android:name'] === 'android.app.shortcuts'
        );
        if (!hasShortcuts) {
          mainActivity['meta-data'].push({
            $: {
              'android:name': 'android.app.shortcuts',
              'android:resource': '@xml/recordu_shortcuts',
            },
          });
        }
      }
    }

    return modConfig;
  });
}

function withStandaloneAndroidBundle(config) {
  return withAppBuildGradle(config, (modConfig) => {
    if (
      modConfig.modResults.language === 'groovy' &&
      !modConfig.modResults.contents.includes('debuggableVariants = []')
    ) {
      modConfig.modResults.contents = modConfig.modResults.contents.replace(
        /bundleCommand\s*=\s*"export:embed"/,
        'bundleCommand = "export:embed"\n    // Embed Hermes JS bundle in all APK variants so standalone phone installs work offline without Metro\n    debuggableVariants = []'
      );
    }
    return modConfig;
  });
}

function withRecorduIOS(config) {
  config = withInfoPlist(config, (modConfig) => {
    const plist = modConfig.modResults;
    const bundleId = modConfig.ios?.bundleIdentifier || 'com.recordu.mobile';

    plist.NSMicrophoneUsageDescription =
      plist.NSMicrophoneUsageDescription ||
      'RECORDu uses your microphone to capture voiceovers alongside screen recordings.';
    plist.NSPhotoLibraryUsageDescription =
      plist.NSPhotoLibraryUsageDescription ||
      'RECORDu accesses your media library so you can import, merge, and edit clips.';
    plist.NSPhotoLibraryAddUsageDescription =
      plist.NSPhotoLibraryAddUsageDescription ||
      'RECORDu saves your edited GPU-rendered videos to your Photos library.';

    const bgModes = new Set(plist.UIBackgroundModes || []);
    bgModes.add('audio');
    plist.UIBackgroundModes = Array.from(bgModes);

    plist.RecorduAppGroup = APP_GROUP_ID;
    plist.RecorduBroadcastExtensionBundleId = `${bundleId}.${BROADCAST_EXTENSION_BUNDLE_SUFFIX}`;

    // iOS Home Screen Long-Press Quick Start Actions
    plist.UIApplicationShortcutItems = [
      {
        UIApplicationShortcutItemType: 'com.recordu.quickrecord60',
        UIApplicationShortcutItemTitle: 'Quick Record 60 FPS',
        UIApplicationShortcutItemSubtitle: 'Start hardware ReplayKit capture',
        UIApplicationShortcutItemIconType: 'UIApplicationShortcutIconTypeCaptureVideo',
      },
      {
        UIApplicationShortcutItemType: 'com.recordu.quickrecord120',
        UIApplicationShortcutItemTitle: 'Pro Record 120 FPS',
        UIApplicationShortcutItemSubtitle: 'High-FPS capture for Motion Blur',
        UIApplicationShortcutItemIconType: 'UIApplicationShortcutIconTypeCaptureVideo',
      },
      {
        UIApplicationShortcutItemType: 'com.recordu.openstudio',
        UIApplicationShortcutItemTitle: 'Open Studio Editor',
        UIApplicationShortcutItemSubtitle: 'Cut, Merge, Motion Blur & Fades',
        UIApplicationShortcutItemIconType: 'UIApplicationShortcutIconTypeCompose',
      },
    ];

    return modConfig;
  });

  config = withEntitlementsPlist(config, (modConfig) => {
    const entitlements = modConfig.modResults;
    const groups = new Set(entitlements['com.apple.security.application-groups'] || []);
    groups.add(APP_GROUP_ID);
    entitlements['com.apple.security.application-groups'] = Array.from(groups);
    return modConfig;
  });

  return config;
}

module.exports = function withRecorduNative(config) {
  config = withRecorduAndroid(config);
  config = withStandaloneAndroidBundle(config);
  config = withRecorduIOS(config);
  return config;
};
