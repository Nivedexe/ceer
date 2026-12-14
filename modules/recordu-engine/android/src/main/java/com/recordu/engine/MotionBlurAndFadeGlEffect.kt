package com.recordu.engine

import android.content.Context
import android.opengl.GLES20
import androidx.media3.common.util.GlProgram
import androidx.media3.common.util.GlUtil
import androidx.media3.common.util.Size
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.BaseGlShaderProgram
import androidx.media3.effect.GlEffect
import androidx.media3.effect.GlShaderProgram
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.min

/**
 * Zero-copy OpenGL ES GPU shader effect implementing:
 * 1. Temporal Ring-Buffer Frame-Blending Motion Blur (up to 8 GPU history textures, 0 CPU readback)
 * 2. Smooth Cosine S-Curve Video Fade-In and Fade-Out
 */
@UnstableApi
class MotionBlurAndFadeGlEffect(
  private val motionBlurStrength: Float,
  private val sampleFrames: Int,
  private val clipEffectiveDurationUs: Long,
  private val videoFadeInUs: Long,
  private val videoFadeOutUs: Long
) : GlEffect {
  override fun toGlShaderProgram(context: Context, useHdr: Boolean): GlShaderProgram {
    return MotionBlurFadeShaderProgram(
      useHdr = useHdr,
      motionBlurStrength = motionBlurStrength.coerceIn(0f, 1f),
      sampleFrames = sampleFrames.coerceIn(1, MAX_HISTORY_FRAMES),
      clipEffectiveDurationUs = clipEffectiveDurationUs,
      videoFadeInUs = videoFadeInUs,
      videoFadeOutUs = videoFadeOutUs
    )
  }

  companion object {
    const val MAX_HISTORY_FRAMES = 6
  }
}

@UnstableApi
private class MotionBlurFadeShaderProgram(
  useHdr: Boolean,
  private val motionBlurStrength: Float,
  private val sampleFrames: Int,
  private val clipEffectiveDurationUs: Long,
  private val videoFadeInUs: Long,
  private val videoFadeOutUs: Long
) : BaseGlShaderProgram(useHdr, /* texturePoolCapacity= */ 1) {

  private val copyProgram = GlProgram(VERTEX_SHADER, COPY_FRAGMENT_SHADER)
  private val blendProgram = GlProgram(VERTEX_SHADER, BLEND_FRAGMENT_SHADER)

  private val historyTexIds = IntArray(MotionBlurAndFadeGlEffect.MAX_HISTORY_FRAMES)
  private val historyFboIds = IntArray(MotionBlurAndFadeGlEffect.MAX_HISTORY_FRAMES)
  private var historyAllocated = false
  private var texWidth = 0
  private var texHeight = 0
  private var writeCursor = 0
  private var filledHistoryCount = 0
  private var firstFrameTimestampUs: Long = -1L

  init {
    val quadCoords = GlUtil.getNormalizedCoordinateBounds()
    copyProgram.setBufferAttribute("aFramePosition", quadCoords, GlUtil.HOMOGENEOUS_COORDINATE_VECTOR_SIZE)
    blendProgram.setBufferAttribute("aFramePosition", quadCoords, GlUtil.HOMOGENEOUS_COORDINATE_VECTOR_SIZE)
  }

  override fun configure(inputWidth: Int, inputHeight: Int): Size {
    if (!historyAllocated || inputWidth != texWidth || inputHeight != texHeight) {
      releaseHistoryBuffers()
      texWidth = inputWidth
      texHeight = inputHeight
      if (sampleFrames > 1 && motionBlurStrength > 0.02f) {
        allocateHistoryBuffers(inputWidth, inputHeight)
      }
    }
    return Size(inputWidth, inputHeight)
  }

  private fun allocateHistoryBuffers(width: Int, height: Int) {
    GLES20.glGenTextures(historyTexIds.size, historyTexIds, 0)
    GLES20.glGenFramebuffers(historyFboIds.size, historyFboIds, 0)

    for (i in historyTexIds.indices) {
      GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, historyTexIds[i])
      GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR)
      GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR)
      GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE)
      GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE)
      GLES20.glTexImage2D(
        GLES20.GL_TEXTURE_2D,
        0,
        GLES20.GL_RGBA,
        width,
        height,
        0,
        GLES20.GL_RGBA,
        GLES20.GL_UNSIGNED_BYTE,
        null
      )

      GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, historyFboIds[i])
      GLES20.glFramebufferTexture2D(
        GLES20.GL_FRAMEBUFFER,
        GLES20.GL_COLOR_ATTACHMENT0,
        GLES20.GL_TEXTURE_2D,
        historyTexIds[i],
        0
      )
    }

    GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, 0)
    GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, 0)
    writeCursor = 0
    filledHistoryCount = 0
    historyAllocated = true
  }

  private fun computeFadeFactor(presentationTimeUs: Long): Float {
    if (firstFrameTimestampUs < 0L) {
      firstFrameTimestampUs = presentationTimeUs
    }
    val localUs = (presentationTimeUs - firstFrameTimestampUs).coerceAtLeast(0L)
    if (clipEffectiveDurationUs <= 0L) return 1.0f

    var factor = 1.0f
    if (videoFadeInUs > 0L && localUs < videoFadeInUs) {
      val t = (localUs.toDouble() / videoFadeInUs.toDouble()).coerceIn(0.0, 1.0)
      val smooth = (0.5 - 0.5 * cos(PI * t)).toFloat()
      factor = min(factor, smooth)
    }

    val remainingUs = (clipEffectiveDurationUs - localUs).coerceAtLeast(0L)
    if (videoFadeOutUs > 0L && remainingUs < videoFadeOutUs) {
      val t = (remainingUs.toDouble() / videoFadeOutUs.toDouble()).coerceIn(0.0, 1.0)
      val smooth = (0.5 - 0.5 * cos(PI * t)).toFloat()
      factor = min(factor, smooth)
    }

    return factor.coerceIn(0f, 1f)
  }

  override fun drawFrame(inputTexId: Int, presentationTimeUs: Long) {
    // Remember Media3's target output framebuffer so we can restore it after ring-buffer snapshot
    val prevFbo = IntArray(1)
    GLES20.glGetIntegerv(GLES20.GL_FRAMEBUFFER_BINDING, prevFbo, 0)

    val fadeAlpha = computeFadeFactor(presentationTimeUs)
    val activeHistory = if (historyAllocated) minOf(sampleFrames - 1, filledHistoryCount) else 0

    // Render blended motion-blur + fade output to Media3's target framebuffer
    GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, prevFbo[0])
    GLES20.glViewport(0, 0, texWidth, texHeight)
    blendProgram.use()
    blendProgram.setSamplerTexIdUniform("uTex0", inputTexId, 0)

    val weights = FloatArray(MotionBlurAndFadeGlEffect.MAX_HISTORY_FRAMES)
    var weightSum = 1.0f
    val decayBase = (0.35f + 0.55f * motionBlurStrength).coerceIn(0.2f, 0.92f)
    var runningWeight = 1.0f

    for (slot in 0 until MotionBlurAndFadeGlEffect.MAX_HISTORY_FRAMES) {
      if (slot < activeHistory) {
        runningWeight *= decayBase
        weights[slot] = runningWeight
        weightSum += runningWeight
        val histIdx =
          (writeCursor - 1 - slot + historyTexIds.size * 2) % historyTexIds.size
        blendProgram.setSamplerTexIdUniform("uHist$slot", historyTexIds[histIdx], slot + 1)
      } else {
        weights[slot] = 0f
        blendProgram.setSamplerTexIdUniform("uHist$slot", inputTexId, slot + 1)
      }
    }

    blendProgram.setFloatUniform("uW0", 1.0f / weightSum)
    for (slot in 0 until MotionBlurAndFadeGlEffect.MAX_HISTORY_FRAMES) {
      blendProgram.setFloatUniform("uWHist$slot", weights[slot] / weightSum)
    }
    blendProgram.setFloatUniform("uFadeFactor", fadeAlpha)
    blendProgram.bindAttributesAndUniforms()
    GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)

    // Snapshot current raw input frame into ring buffer for next frame's temporal blend
    if (historyAllocated) {
      GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, historyFboIds[writeCursor])
      GLES20.glViewport(0, 0, texWidth, texHeight)
      copyProgram.use()
      copyProgram.setSamplerTexIdUniform("uTexSampler", inputTexId, 0)
      copyProgram.bindAttributesAndUniforms()
      GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)

      writeCursor = (writeCursor + 1) % historyTexIds.size
      if (filledHistoryCount < historyTexIds.size) {
        filledHistoryCount++
      }
      GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, prevFbo[0])
    }
  }

  private fun releaseHistoryBuffers() {
    if (historyAllocated) {
      GLES20.glDeleteTextures(historyTexIds.size, historyTexIds, 0)
      GLES20.glDeleteFramebuffers(historyFboIds.size, historyFboIds, 0)
      historyAllocated = false
      filledHistoryCount = 0
      writeCursor = 0
    }
  }

  override fun flush() {
    super.flush()
    filledHistoryCount = 0
    writeCursor = 0
    firstFrameTimestampUs = -1L
  }

  override fun release() {
    super.release()
    releaseHistoryBuffers()
    copyProgram.delete()
    blendProgram.delete()
  }

  companion object {
    private const val VERTEX_SHADER = """
      attribute vec4 aFramePosition;
      varying vec2 vTexSamplingCoord;
      void main() {
        gl_Position = aFramePosition;
        vTexSamplingCoord = vec2(aFramePosition.x * 0.5 + 0.5, aFramePosition.y * 0.5 + 0.5);
      }
    """

    private const val COPY_FRAGMENT_SHADER = """
      precision mediump float;
      uniform sampler2D uTexSampler;
      varying vec2 vTexSamplingCoord;
      void main() {
        gl_FragColor = texture2D(uTexSampler, vTexSamplingCoord);
      }
    """

    private const val BLEND_FRAGMENT_SHADER = """
      precision mediump float;
      uniform sampler2D uTex0;
      uniform sampler2D uHist0;
      uniform sampler2D uHist1;
      uniform sampler2D uHist2;
      uniform sampler2D uHist3;
      uniform sampler2D uHist4;
      uniform sampler2D uHist5;
      uniform float uW0;
      uniform float uWHist0;
      uniform float uWHist1;
      uniform float uWHist2;
      uniform float uWHist3;
      uniform float uWHist4;
      uniform float uWHist5;
      uniform float uFadeFactor;
      varying vec2 vTexSamplingCoord;
      void main() {
        vec4 accum = texture2D(uTex0, vTexSamplingCoord) * uW0;
        if (uWHist0 > 0.0001) accum += texture2D(uHist0, vTexSamplingCoord) * uWHist0;
        if (uWHist1 > 0.0001) accum += texture2D(uHist1, vTexSamplingCoord) * uWHist1;
        if (uWHist2 > 0.0001) accum += texture2D(uHist2, vTexSamplingCoord) * uWHist2;
        if (uWHist3 > 0.0001) accum += texture2D(uHist3, vTexSamplingCoord) * uWHist3;
        if (uWHist4 > 0.0001) accum += texture2D(uHist4, vTexSamplingCoord) * uWHist4;
        if (uWHist5 > 0.0001) accum += texture2D(uHist5, vTexSamplingCoord) * uWHist5;
        gl_FragColor = vec4(accum.rgb * uFadeFactor, accum.a);
      }
    """
  }
}
