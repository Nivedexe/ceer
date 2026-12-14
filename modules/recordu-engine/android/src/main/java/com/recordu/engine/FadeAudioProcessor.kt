package com.recordu.engine

import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor.AudioFormat
import androidx.media3.common.audio.BaseAudioProcessor
import androidx.media3.common.util.UnstableApi
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.min

/**
 * Sample-accurate 16-bit PCM AudioProcessor applying smooth cosine S-curve
 * Audio Fade-In, Audio Fade-Out, and linear Clip Gain without clicks or pops.
 */
@UnstableApi
class FadeAudioProcessor(
  private val clipEffectiveDurationMs: Long,
  private val fadeInMs: Long,
  private val fadeOutMs: Long,
  private val volumeMultiplier: Float
) : BaseAudioProcessor() {

  private var processedFrames: Long = 0L

  override fun onConfigure(inputAudioFormat: AudioFormat): AudioFormat {
    if (inputAudioFormat.encoding != C.ENCODING_PCM_16BIT) {
      return AudioFormat.NOT_SET
    }
    return inputAudioFormat
  }

  override fun queueInput(inputBuffer: ByteBuffer) {
    val remaining = inputBuffer.remaining()
    if (remaining == 0) return

    val outputBuffer = replaceOutputBuffer(remaining).order(ByteOrder.LITTLE_ENDIAN)
    inputBuffer.order(ByteOrder.LITTLE_ENDIAN)

    val channels = inputAudioFormat.channelCount.coerceAtLeast(1)
    val sampleRate = inputAudioFormat.sampleRate.coerceAtLeast(1)
    val frameCount = remaining / (2 * channels)

    val totalFrames = (clipEffectiveDurationMs * sampleRate) / 1000L
    val fadeInFrames = (fadeInMs * sampleRate) / 1000L
    val fadeOutFrames = (fadeOutMs * sampleRate) / 1000L

    for (frame in 0 until frameCount) {
      val globalFrame = processedFrames + frame
      var envelope = 1.0f

      if (fadeInFrames > 0L && globalFrame < fadeInFrames) {
        val t = (globalFrame.toDouble() / fadeInFrames.toDouble()).coerceIn(0.0, 1.0)
        envelope = min(envelope, (0.5 - 0.5 * cos(PI * t)).toFloat())
      }

      if (totalFrames > 0L && fadeOutFrames > 0L) {
        val framesLeft = (totalFrames - globalFrame).coerceAtLeast(0L)
        if (framesLeft < fadeOutFrames) {
          val t = (framesLeft.toDouble() / fadeOutFrames.toDouble()).coerceIn(0.0, 1.0)
          envelope = min(envelope, (0.5 - 0.5 * cos(PI * t)).toFloat())
        }
      }

      val gain = (volumeMultiplier * envelope).coerceIn(0f, 2.0f)
      for (ch in 0 until channels) {
        val sample = inputBuffer.short.toInt()
        val scaled = (sample * gain).toInt().coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt())
        outputBuffer.putShort(scaled.toShort())
      }
    }

    processedFrames += frameCount
    outputBuffer.flip()
  }

  override fun onFlush() {
    processedFrames = 0L
  }

  override fun onReset() {
    processedFrames = 0L
  }
}
