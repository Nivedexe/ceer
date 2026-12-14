package com.recordu.engine

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.media.projection.MediaProjectionConfig
import android.media.projection.MediaProjectionManager
import android.os.Build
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

    AsyncFunction("stopScreenRecording") { promise: Promise ->
      if (!ScreenRecordService.currentlyRecording) {
        promise.resolve(ScreenRecordService.snapshotStatus())
        return@AsyncFunction
      }
      val stopIntent = Intent(context, ScreenRecordService::class.java).apply {
        action = ScreenRecordService.ACTION_STOP
      }
      context.startService(stopIntent)

      // Poll briefly on background thread until muxer flushes final MP4 trailer
      Thread {
        var tries = 0
        while (ScreenRecordService.currentlyRecording && tries < 30) {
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

    OnActivityResult { _, payload ->
      if (payload.requestCode == REQUEST_MEDIA_PROJECTION) {
        val promise = pendingRecordPromise
        val cfg = pendingConfigJson
        pendingRecordPromise = null
        pendingConfigJson = null

        if (payload.resultCode == Activity.RESULT_OK && payload.data != null && cfg != null) {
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
          }
          ContextCompat.startForegroundService(context, serviceIntent)
          promise?.resolve(
            mapOf(
              "isRecording" to true,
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

  companion object {
    private const val REQUEST_MEDIA_PROJECTION = 9412
  }
}
