package com.recordu.engine

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.media.projection.MediaProjectionConfig
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import androidx.core.content.ContextCompat

/**
 * Zero-UI transparent trampoline Activity launched from the Home Screen Widget,
 * Floating Overlay Bubble, Quick Settings Tile, or App Icon Long-Press Shortcuts
 * so screen recording starts right over the user's active game/app without opening RECORDu's UI.
 */
class QuickRecordActivity : Activity() {

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    if (ScreenRecordService.currentlyRecording) {
      val stopIntent = Intent(this, ScreenRecordService::class.java).apply {
        action = ScreenRecordService.ACTION_STOP
      }
      startService(stopIntent)
      finish()
      return
    }

    val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
    val captureIntent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      mpm.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay())
    } else {
      mpm.createScreenCaptureIntent()
    }
    startActivityForResult(captureIntent, REQ_QUICK_PROJECTION)
  }

  override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
    super.onActivityResult(requestCode, resultCode, data)
    if (requestCode == REQ_QUICK_PROJECTION && resultCode == RESULT_OK && data != null) {
      val prefs = getSharedPreferences(ScreenRecordService.PREFS_NAME, Context.MODE_PRIVATE)
      val overrideFps = intent?.getIntExtra(EXTRA_OVERRIDE_FPS, -1) ?: -1
      val fps = if (overrideFps > 0) overrideFps else prefs.getInt("fps", 60)

      val serviceIntent = Intent(this, ScreenRecordService::class.java).apply {
        action = ScreenRecordService.ACTION_START
        putExtra(ScreenRecordService.EXTRA_RESULT_CODE, resultCode)
        putExtra(ScreenRecordService.EXTRA_RESULT_DATA, data)
        putExtra(ScreenRecordService.EXTRA_FPS, fps)
        putExtra(ScreenRecordService.EXTRA_RESOLUTION, prefs.getString("resolution", "1080p"))
        putExtra(ScreenRecordService.EXTRA_SYSTEM_AUDIO, prefs.getBoolean("system_audio", true))
        putExtra(ScreenRecordService.EXTRA_MIC_AUDIO, prefs.getBoolean("mic_audio", false))
        putExtra(ScreenRecordService.EXTRA_BITRATE_MBPS, prefs.getInt("bitrate_mbps", 16))
        putExtra(ScreenRecordService.EXTRA_COUNTDOWN_SEC, prefs.getInt("countdown_sec", 3))
        putExtra(ScreenRecordService.EXTRA_HIDE_OVERLAY, prefs.getBoolean("hide_overlay", true))
        putExtra(ScreenRecordService.EXTRA_SHAKE_TO_STOP, prefs.getBoolean("shake_to_stop", false))
      }
      ContextCompat.startForegroundService(this, serviceIntent)
    }
    finish()
    @Suppress("DEPRECATION")
    overridePendingTransition(0, 0)
  }

  companion object {
    const val ACTION_QUICK_START = "com.recordu.engine.ACTION_QUICK_START"
    const val EXTRA_OVERRIDE_FPS = "override_fps"
    private const val REQ_QUICK_PROJECTION = 9771
  }
}
