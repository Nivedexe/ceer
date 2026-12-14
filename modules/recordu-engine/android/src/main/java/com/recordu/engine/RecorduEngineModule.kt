package com.recordu.engine

import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.media.projection.MediaProjectionConfig
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.ContextCompat
import androidx.media3.common.util.UnstableApi
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject

@UnstableApi
class RecorduEngineModule : Module() {

  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private var pendingRecordPromise: Promise? = null
  private var pendingConfigJson: JSONObject? = null
  private var transformerEngine: RecorduTransformer? = null

  override fun definition() = ModuleDefinition {
    Name("RecorduEngine")

    Events("onExportProgress", "onRecordingStatus")

    OnCreate {
      ScreenRecordService.statusListener = { payload ->
        sendEvent("onRecordingStatus", payload)
      }
    }

    OnDestroy {
      ScreenRecordService.statusListener = null
      transformerEngine?.cancel()
    }

    Function("isAvailable") {
      true
    }

    AsyncFunction("canDrawOverlays") {
      Settings.canDrawOverlays(context)
    }

    AsyncFunction("requestOverlayPermission") {
      if (Settings.canDrawOverlays(context)) {
        return@AsyncFunction true
      }
      val intent = Intent(
        Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
        Uri.parse("package:${context.packageName}")
      ).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      context.startActivity(intent)
      false
    }

    AsyncFunction("setFloatingOverlayEnabled") { enabled: Boolean, hideDuringRecord: Boolean ->
      val prefs = context.getSharedPreferences(ScreenRecordService.PREFS_NAME, Context.MODE_PRIVATE)
      prefs.edit().putBoolean("hide_overlay", hideDuringRecord).apply()

      if (!enabled) {
        context.startService(
          Intent(context, FloatingOverlayService::class.java).apply {
            action = FloatingOverlayService.ACTION_HIDE_STOP
          }
        )
        return@AsyncFunction false
      }

      if (!Settings.canDrawOverlays(context)) {
        return@AsyncFunction false
      }

      context.startService(
        Intent(context, FloatingOverlayService::class.java).apply {
          action = FloatingOverlayService.ACTION_SHOW
          putExtra(FloatingOverlayService.EXTRA_HIDE_DURING_RECORD, hideDuringRecord)
        }
      )
      true
    }

    AsyncFunction("isFloatingOverlayEnabled") {
      FloatingOverlayService.isOverlayRunning && Settings.canDrawOverlays(context)
    }

    AsyncFunction("requestPinHomeWidget") {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val mgr = AppWidgetManager.getInstance(context)
        if (mgr.isRequestPinAppWidgetSupported) {
          val provider = ComponentName(context, RecorduWidgetProvider::class.java)
          return@AsyncFunction mgr.requestPinAppWidget(provider, null, null)
        }
      }
      false
    }

    AsyncFunction("consumeLaunchShortcutAction") {
      val activity = appContext.currentActivity ?: return@AsyncFunction null
      val action = activity.intent?.getStringExtra("recordu_shortcut")
      if (action != null) {
        activity.intent?.removeExtra("recordu_shortcut")
      }
      action
    }

    AsyncFunction("startScreenRecording") { configJsonStr: String, promise: Promise ->
      if (ScreenRecordService.currentlyRecording) {
        promise.resolve(ScreenRecordService.snapshotStatus())
        return@AsyncFunction
      }
      val activity = appContext.currentActivity
      if (activity == null) {
        promise.reject(CodedException("ERR_NO_ACTIVITY", "Foreground Activity unavailable", null))
        return@AsyncFunction
      }

      val parsed = JSONObject(configJsonStr)
      saveQuickPrefs(parsed)
      pendingConfigJson = parsed
      pendingRecordPromise = promise

      val mpm = context.getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
      val captureIntent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        mpm.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay())
      } else {
        mpm.createScreenCaptureIntent()
      }
      activity.startActivityForResult(captureIntent, REQUEST_MEDIA_PROJECTION)
    }

    AsyncFunction("pauseScreenRecording") {
      if (ScreenRecordService.currentlyRecording && !ScreenRecordService.currentlyPaused) {
        context.startService(
          Intent(context, ScreenRecordService::class.java).apply {
            action = ScreenRecordService.ACTION_PAUSE
          }
        )
      }
      ScreenRecordService.snapshotStatus()
    }

    AsyncFunction("resumeScreenRecording") {
      if (ScreenRecordService.currentlyRecording && ScreenRecordService.currentlyPaused) {
        context.startService(
          Intent(context, ScreenRecordService::class.java).apply {
            action = ScreenRecordService.ACTION_RESUME
          }
        )
      }
      ScreenRecordService.snapshotStatus()
    }

    AsyncFunction("stopScreenRecording") { promise: Promise ->
      if (!ScreenRecordService.currentlyRecording && !ScreenRecordService.currentlyCountdown) {
        promise.resolve(ScreenRecordService.snapshotStatus())
        return@AsyncFunction
      }
      val stopIntent = Intent(context, ScreenRecordService::class.java).apply {
        action = ScreenRecordService.ACTION_STOP
      }
      context.startService(stopIntent)

      Thread {
        var tries = 0
        while ((ScreenRecordService.currentlyRecording || ScreenRecordService.currentlyCountdown) && tries < 35) {
          Thread.sleep(60)
          tries++
        }
        promise.resolve(ScreenRecordService.snapshotStatus())
      }.start()
    }

    AsyncFunction("getRecordingStatus") {
      ScreenRecordService.snapshotStatus()
    }

    AsyncFunction("exportTimeline") { payloadJson: String, promise: Promise ->
      val engine = transformerEngine ?: RecorduTransformer(context).also {
        transformerEngine = it
      }
      engine.exportTimelineJson(
        payloadJson = payloadJson,
        onProgress = { progressEvent ->
          sendEvent("onExportProgress", progressEvent)
        },
        onComplete = { outputUri ->
          promise.resolve(outputUri)
        },
        onError = { errMsg ->
          promise.reject(CodedException("ERR_GPU_EXPORT", errMsg, null))
        }
      )
    }

    AsyncFunction("cancelExport") {
      transformerEngine?.cancel()
      true
    }

    OnActivityResult { activity, payload ->
      if (payload.requestCode == REQUEST_MEDIA_PROJECTION) {
        val promise = pendingRecordPromise
        val cfg = pendingConfigJson
        pendingRecordPromise = null
        pendingConfigJson = null

        if (payload.resultCode == Activity.RESULT_OK && payload.data != null && cfg != null) {
          val countdownSec = cfg.optInt("countdownSec", 3)
          val autoMinimize = cfg.optBoolean("autoMinimizeOnStart", true)
          val hideOverlay = cfg.optBoolean("hideOverlayDuringRecord", true)
          val shakeToStop = cfg.optBoolean("shakeToStop", false)

          if (autoMinimize) {
            try {
              activity.moveTaskToBack(true)
            } catch (_: Exception) {}
          }

          val serviceIntent = Intent(context, ScreenRecordService::class.java).apply {
            action = ScreenRecordService.ACTION_START
            putExtra(ScreenRecordService.EXTRA_RESULT_CODE, payload.resultCode)
            putExtra(ScreenRecordService.EXTRA_RESULT_DATA, payload.data)
            putExtra(ScreenRecordService.EXTRA_FPS, cfg.optInt("fps", 60))
            putExtra(ScreenRecordService.EXTRA_RESOLUTION, cfg.optString("resolution", "1080p"))
            putExtra(
              ScreenRecordService.EXTRA_SYSTEM_AUDIO,
              cfg.optBoolean("recordSystemAudio", true)
            )
            putExtra(
              ScreenRecordService.EXTRA_MIC_AUDIO,
              cfg.optBoolean("recordMicrophone", false)
            )
            putExtra(ScreenRecordService.EXTRA_BITRATE_MBPS, cfg.optInt("bitrateMbps", 16))
            putExtra(ScreenRecordService.EXTRA_COUNTDOWN_SEC, countdownSec)
            putExtra(ScreenRecordService.EXTRA_HIDE_OVERLAY, hideOverlay)
            putExtra(ScreenRecordService.EXTRA_SHAKE_TO_STOP, shakeToStop)
          }
          ContextCompat.startForegroundService(context, serviceIntent)
          promise?.resolve(
            mapOf(
              "isRecording" to (countdownSec == 0),
              "isPaused" to false,
              "isCountdown" to (countdownSec > 0),
              "countdownRemaining" to countdownSec,
              "durationMs" to 0L
            )
          )
        } else {
          promise?.reject(
            CodedException(
              "ERR_PERMISSION_DENIED",
              "Screen recording consent was cancelled by the user.",
              null
            )
          )
        }
      }
    }
  }

  private fun saveQuickPrefs(cfg: JSONObject) {
    val prefs = context.getSharedPreferences(ScreenRecordService.PREFS_NAME, Context.MODE_PRIVATE)
    prefs.edit()
      .putInt("fps", cfg.optInt("fps", 60))
      .putString("resolution", cfg.optString("resolution", "1080p"))
      .putBoolean("system_audio", cfg.optBoolean("recordSystemAudio", true))
      .putBoolean("mic_audio", cfg.optBoolean("recordMicrophone", false))
      .putInt("bitrate_mbps", cfg.optInt("bitrateMbps", 16))
      .putInt("countdown_sec", cfg.optInt("countdownSec", 3))
      .putBoolean("hide_overlay", cfg.optBoolean("hideOverlayDuringRecord", true))
      .putBoolean("shake_to_stop", cfg.optBoolean("shakeToStop", false))
      .apply()
  }

  companion object {
    private const val REQUEST_MEDIA_PROJECTION = 9412
  }
}
