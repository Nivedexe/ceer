package com.recordu.engine

import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.media3.common.Effect
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.audio.SpeedProvider
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.Presentation
import androidx.media3.transformer.Composition
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.EditedMediaItemSequence
import androidx.media3.transformer.Effects
import androidx.media3.transformer.ExportException
import androidx.media3.transformer.ExportResult
import androidx.media3.transformer.ProgressHolder
import androidx.media3.transformer.Transformer
import org.json.JSONObject
import java.io.File
import kotlin.math.abs

@UnstableApi
class RecorduTransformer(private val context: Context) {

  private val mainHandler = Handler(Looper.getMainLooper())
  private var activeTransformer: Transformer? = null
  private var progressRunnable: Runnable? = null

  fun exportTimelineJson(
    payloadJson: String,
    onProgress: (Map<String, Any?>) -> Unit,
    onComplete: (String) -> Unit,
    onError: (String) -> Unit
  ) {
    mainHandler.post {
      try {
        val root = JSONObject(payloadJson)
        val useLossless = root.optBoolean("useLosslessTransmux", false)
        val settings = root.optJSONObject("exportSettings") ?: JSONObject()
        val codecStr = settings.optString("codec", "h264")
        val resolutionStr = settings.optString("resolution", "1080p")

        val clipsJson = root.getJSONArray("clips")
        if (clipsJson.length() == 0) {
          onError("Cannot export an empty timeline.")
          return@post
        }

        val editedItems = mutableListOf<EditedMediaItem>()
        for (i in 0 until clipsJson.length()) {
          val c = clipsJson.getJSONObject(i)
          val sourceUri = c.getString("sourceUri")
          val trimStartMs = c.getLong("trimStartMs")
          val trimEndMs = c.getLong("trimEndMs")
          val effectiveDurationMs = c.getLong("effectiveDurationMs")
          val speed = c.optDouble("speed", 1.0).toFloat()
          val motionBlur = c.optDouble("motionBlur", 0.0).toFloat()
          val motionBlurFrames = c.optInt("motionBlurFrames", 1)
          val videoFadeInMs = c.optLong("videoFadeInMs", 0L)
          val videoFadeOutMs = c.optLong("videoFadeOutMs", 0L)
          val audioFadeInMs = c.optLong("audioFadeInMs", 0L)
          val audioFadeOutMs = c.optLong("audioFadeOutMs", 0L)
          val volume = c.optDouble("volume", 1.0).toFloat()
          val muted = c.optBoolean("muted", false)

          val mediaItem = MediaItem.Builder()
            .setUri(Uri.parse(sourceUri))
            .setClippingConfiguration(
              MediaItem.ClippingConfiguration.Builder()
                .setStartPositionMs(trimStartMs)
                .setEndPositionMs(trimEndMs)
                .build()
            )
            .build()

          val audioProcessors = mutableListOf<AudioProcessor>()
          val videoEffects = mutableListOf<Effect>()

          // 1. Slow-Mo / Speed scaling (Hardware timestamp + pitch-preserved Sonic audio)
          if (abs(speed - 1.0f) > 0.005f) {
            val speedPair = Effects.createExperimentalSpeedChangingEffect(
              object : SpeedProvider {
                override fun getSpeed(timeUs: Long): Float = speed
                override fun getNextSpeedChangeTimeUs(timeUs: Long): Long =
                  androidx.media3.common.C.TIME_UNSET
              }
            )
            audioProcessors.add(speedPair.first)
            videoEffects.add(speedPair.second)
          }

          // 2. Zero-copy OpenGL ES GPU Motion Blur + Video Fade In/Out shader
          if (motionBlur > 0.02f || videoFadeInMs > 0L || videoFadeOutMs > 0L) {
            videoEffects.add(
              MotionBlurAndFadeGlEffect(
                motionBlurStrength = motionBlur,
                sampleFrames = motionBlurFrames,
                clipEffectiveDurationUs = effectiveDurationMs * 1000L,
                videoFadeInUs = videoFadeInMs * 1000L,
                videoFadeOutUs = videoFadeOutMs * 1000L
              )
            )
          }

          // 3. Resolution scaling if requested
          when (resolutionStr) {
            "720p" -> videoEffects.add(Presentation.createForShortSide(720))
            "1080p" -> videoEffects.add(Presentation.createForShortSide(1080))
          }

          // 4. Sample-accurate PCM Audio Fade In/Out + Clip Gain
          if (!muted && (audioFadeInMs > 0L || audioFadeOutMs > 0L || abs(volume - 1.0f) > 0.01f)) {
            audioProcessors.add(
              FadeAudioProcessor(
                clipEffectiveDurationMs = effectiveDurationMs,
                fadeInMs = audioFadeInMs,
                fadeOutMs = audioFadeOutMs,
                volumeMultiplier = volume
              )
            )
          }

          val itemBuilder = EditedMediaItem.Builder(mediaItem)
            .setRemoveAudio(muted)
            .setEffects(Effects(audioProcessors, videoEffects))

          editedItems.add(itemBuilder.build())
        }

        val sequence = EditedMediaItemSequence.Builder(editedItems).build()
        val composition = Composition.Builder(listOf(sequence))
          .setTransmuxVideo(useLossless && resolutionStr == "source")
          .setTransmuxAudio(useLossless)
          .build()

        val exportsDir = File(context.cacheDir, "exports").apply { mkdirs() }
        val outFile = File(exportsDir, "recordu_export_${System.currentTimeMillis()}.mp4")
        val startedMs = System.currentTimeMillis()

        val videoMime = if (codecStr == "hevc") MimeTypes.VIDEO_H265 else MimeTypes.VIDEO_H264
        val transformerBuilder = Transformer.Builder(context)
          .setAudioMimeType(MimeTypes.AUDIO_AAC)
          .addListener(object : Transformer.Listener {
            override fun onCompleted(composition: Composition, exportResult: ExportResult) {
              stopProgressPolling()
              val outUri = "file://${outFile.absolutePath}"
              onProgress(
                mapOf(
                  "progress" to 1.0,
                  "phase" to "completed",
                  "outputUri" to outUri,
                  "elapsedMs" to (System.currentTimeMillis() - startedMs)
                )
              )
              onComplete(outUri)
            }

            override fun onError(
              composition: Composition,
              exportResult: ExportResult,
              exportException: ExportException
            ) {
              stopProgressPolling()
              val msg = exportException.localizedMessage ?: "Media3 GPU export failed"
              onProgress(
                mapOf(
                  "progress" to 0.0,
                  "phase" to "error",
                  "errorMessage" to msg
                )
              )
              onError(msg)
            }
          })

        if (!useLossless) {
          transformerBuilder.setVideoMimeType(videoMime)
        }

        val transformer = transformerBuilder.build()
        activeTransformer = transformer

        onProgress(mapOf("progress" to 0.02, "phase" to "preparing"))
        transformer.start(composition, outFile.absolutePath)
        startProgressPolling(transformer, startedMs, onProgress)
      } catch (e: Exception) {
        stopProgressPolling()
        onError(e.localizedMessage ?: "Unexpected Media3 setup error")
      }
    }
  }

  private fun startProgressPolling(
    transformer: Transformer,
    startedMs: Long,
    onProgress: (Map<String, Any?>) -> Unit
  ) {
    val holder = ProgressHolder()
    val runnable = object : Runnable {
      override fun run() {
        val state = transformer.getProgress(holder)
        if (state == Transformer.PROGRESS_STATE_AVAILABLE) {
          val pct = (holder.progress / 100.0).coerceIn(0.0, 0.99)
          onProgress(
            mapOf(
              "progress" to pct,
              "phase" to if (pct > 0.92) "muxing" else "rendering_gpu",
              "elapsedMs" to (System.currentTimeMillis() - startedMs)
            )
          )
        }
        if (state != Transformer.PROGRESS_STATE_NOT_STARTED) {
          mainHandler.postDelayed(this, 100L)
        }
      }
    }
    progressRunnable = runnable
    mainHandler.postDelayed(runnable, 100L)
  }

  private fun stopProgressPolling() {
    progressRunnable?.let { mainHandler.removeCallbacks(it) }
    progressRunnable = null
    activeTransformer = null
  }

  fun cancel() {
    mainHandler.post {
      activeTransformer?.cancel()
      stopProgressPolling()
    }
  }
}
