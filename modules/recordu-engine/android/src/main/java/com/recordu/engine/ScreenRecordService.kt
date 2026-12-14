package com.recordu.engine

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.MediaMuxer
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import android.util.DisplayMetrics
import android.view.Surface
import android.view.WindowManager
import androidx.core.app.NotificationCompat
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.sqrt

class ScreenRecordService : Service(), SensorEventListener {

  private val mainHandler = Handler(Looper.getMainLooper())
  private var mediaProjection: MediaProjection? = null
  private var virtualDisplay: VirtualDisplay? = null
  private var videoEncoder: MediaCodec? = null
  private var audioEncoder: MediaCodec? = null
  private var inputSurface: Surface? = null
  private var mediaMuxer: MediaMuxer? = null

  private val isCapturing = AtomicBoolean(false)
  private val isPaused = AtomicBoolean(false)
  private val inCountdown = AtomicBoolean(false)
  private val muxerStarted = AtomicBoolean(false)
  private val muxerLock = Object()

  private var pauseStartedNano: Long = 0L
  private val totalPausedUs = AtomicLong(0L)
  private var lastVideoPtsUs: Long = 0L

  private var videoTrackIndex = -1
  private var audioTrackIndex = -1
  private var videoDrainThread: Thread? = null
  private var audioCaptureThread: Thread? = null
  private var countdownThread: Thread? = null
  private var activeOutputFile: File? = null

  private var activeWithMic = false
  private var hideOverlayDuringRecord = true
  private var shakeToStopEnabled = false
  private var sensorManager: SensorManager? = null
  private var firstShakeHitMs = 0L
  private var captureBootedAtMs = 0L

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_STOP -> {
        inCountdown.set(false)
        stopCaptureInternal()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        return START_NOT_STICKY
      }
      ACTION_PAUSE -> {
        pauseCaptureInternal()
        return START_NOT_STICKY
      }
      ACTION_RESUME -> {
        resumeCaptureInternal()
        return START_NOT_STICKY
      }
      ACTION_TOGGLE_PAUSE -> {
        if (isPaused.get()) {
          resumeCaptureInternal()
        } else {
          pauseCaptureInternal()
        }
        return START_NOT_STICKY
      }
      ACTION_START -> {
        if (isCapturing.get() || inCountdown.get()) {
          return START_NOT_STICKY
        }
        val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED)
        val resultData: Intent? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          intent.getParcelableExtra(EXTRA_RESULT_DATA, Intent::class.java)
        } else {
          @Suppress("DEPRECATION")
          intent.getParcelableExtra(EXTRA_RESULT_DATA)
        }
        val fps = intent.getIntExtra(EXTRA_FPS, 60)
        val resolution = intent.getStringExtra(EXTRA_RESOLUTION) ?: "1080p"
        val recordSystemAudio = intent.getBooleanExtra(EXTRA_SYSTEM_AUDIO, true)
        val recordMic = intent.getBooleanExtra(EXTRA_MIC_AUDIO, false)
        val bitrateMbps = intent.getIntExtra(EXTRA_BITRATE_MBPS, 16)
        val countdownSec = intent.getIntExtra(EXTRA_COUNTDOWN_SEC, 0).coerceIn(0, 10)
        hideOverlayDuringRecord = intent.getBooleanExtra(EXTRA_HIDE_OVERLAY, true)
        shakeToStopEnabled = intent.getBooleanExtra(EXTRA_SHAKE_TO_STOP, false)
        activeWithMic = recordMic

        if (resultData == null) {
          stopSelf()
          return START_NOT_STICKY
        }

        promoteToForeground(recordMic, isPausedState = false, countdownRemaining = countdownSec)

        if (countdownSec > 0) {
          inCountdown.set(true)
          countdownThread = Thread({
            for (rem in countdownSec downTo 1) {
              if (!inCountdown.get()) return@Thread
              updateSharedState(
                isRecording = false,
                isPaused = false,
                isCountdown = true,
                countdownRemaining = rem,
                startedAtMs = 0L,
                outputUri = null,
                fps = fps,
                width = currentWidth,
                height = currentHeight
              )
              mainHandler.post {
                FloatingOverlayService.showCountdownBadge(rem)
                refreshForegroundNotification(isPausedState = false, countdownRemaining = rem)
              }
              try {
                Thread.sleep(1000)
              } catch (_: InterruptedException) {
                return@Thread
              }
            }
            if (!inCountdown.getAndSet(false)) return@Thread

            // Hide floating overlay BEFORE starting VirtualDisplay so 0 overlay frames enter video
            mainHandler.post {
              FloatingOverlayService.enterActiveRecordingStealth(hideOverlayDuringRecord)
            }
            try {
              Thread.sleep(90)
            } catch (_: InterruptedException) {}

            startZeroCopyGpuCapture(
              resultCode = resultCode,
              resultData = resultData,
              fps = fps,
              resolutionMode = resolution,
              recordSystemAudio = recordSystemAudio,
              recordMic = recordMic,
              bitrateMbps = bitrateMbps
            )
          }, "RecorduCountdown").apply { start() }
        } else {
          // Hide floating overlay BEFORE VirtualDisplay starts so 0 overlay pixels appear in video
          mainHandler.post {
            FloatingOverlayService.enterActiveRecordingStealth(hideOverlayDuringRecord)
          }
          Thread({
            try {
              Thread.sleep(85)
            } catch (_: InterruptedException) {}
            startZeroCopyGpuCapture(
              resultCode = resultCode,
              resultData = resultData,
              fps = fps,
              resolutionMode = resolution,
              recordSystemAudio = recordSystemAudio,
              recordMic = recordMic,
              bitrateMbps = bitrateMbps
            )
          }, "RecorduInstantBoot").start()
        }
      }
    }
    return START_NOT_STICKY
  }

  private fun buildNotification(isPausedState: Boolean, countdownRemaining: Int = 0): Notification {
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val channel = NotificationChannel(
        CHANNEL_ID,
        "RECORDu GPU Screen Recorder",
        NotificationManager.IMPORTANCE_LOW
      )
      nm.createNotificationChannel(channel)
    }

    val openAppIntent = packageManager.getLaunchIntentForPackage(packageName)?.apply {
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    val contentPending = if (openAppIntent != null) {
      PendingIntent.getActivity(
        this,
        100,
        openAppIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
    } else null

    val togglePauseIntent = Intent(this, ScreenRecordService::class.java).apply {
      action = if (isPausedState) ACTION_RESUME else ACTION_PAUSE
    }
    val togglePausePending = PendingIntent.getService(
      this,
      102,
      togglePauseIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    val stopIntent = Intent(this, ScreenRecordService::class.java).apply {
      action = ACTION_STOP
    }
    val stopPending = PendingIntent.getService(
      this,
      101,
      stopIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    val title = when {
      countdownRemaining > 0 -> "RECORDu Starting in ${countdownRemaining}s..."
      isPausedState -> "RECORDu Recording Paused"
      else -> "RECORDu GPU Recording ($currentFps FPS)"
    }
    val subtitle = when {
      countdownRemaining > 0 -> "Switch to your app — overlay auto-hides before capture"
      isPausedState -> "Tap Resume to continue or Quick Stop to open Studio"
      else -> "Zero-copy GPU active • Pause or Quick Stop anytime"
    }

    val builder = NotificationCompat.Builder(this, CHANNEL_ID)
      .setContentTitle(title)
      .setContentText(subtitle)
      .setSmallIcon(android.R.drawable.presence_video_online)
      .setOngoing(true)
      .setOnlyAlertOnce(true)

    if (contentPending != null) {
      builder.setContentIntent(contentPending)
    }

    if (countdownRemaining <= 0) {
      builder.addAction(
        if (isPausedState) android.R.drawable.ic_media_play else android.R.drawable.ic_media_pause,
        if (isPausedState) "Resume" else "Pause",
        togglePausePending
      )
    }
    builder.addAction(android.R.drawable.ic_menu_close_clear_cancel, "Quick Stop", stopPending)
    return builder.build()
  }

  private fun promoteToForeground(withMic: Boolean, isPausedState: Boolean, countdownRemaining: Int = 0) {
    val notification = buildNotification(isPausedState, countdownRemaining)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      var fgType = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
      if (withMic) {
        fgType = fgType or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
      }
      startForeground(NOTIFICATION_ID, notification, fgType)
    } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      startForeground(
        NOTIFICATION_ID,
        notification,
        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
      )
    } else {
      startForeground(NOTIFICATION_ID, notification)
    }
  }

  private fun refreshForegroundNotification(isPausedState: Boolean, countdownRemaining: Int = 0) {
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    nm.notify(NOTIFICATION_ID, buildNotification(isPausedState, countdownRemaining))
  }

  private fun pauseCaptureInternal() {
    if (!isCapturing.get() || isPaused.getAndSet(true)) return
    pauseStartedNano = System.nanoTime()

    // Detach surface so zero new frames enter MediaCodec while paused (allowing overlay to show!)
    try {
      virtualDisplay?.surface = null
    } catch (_: Exception) {}

    vibratePulse(longArrayOf(0, 35))
    refreshForegroundNotification(isPausedState = true)
    updateSharedState(
      isRecording = true,
      isPaused = true,
      isCountdown = false,
      countdownRemaining = 0,
      startedAtMs = currentStartedAtMs,
      outputUri = null,
      fps = currentFps,
      width = currentWidth,
      height = currentHeight
    )

    mainHandler.post {
      // Safe to show visible on-screen floating controls while paused (not being recorded!)
      FloatingOverlayService.showPausedControls()
      RecorduWidgetProvider.refreshAllWidgets(this)
    }
  }

  private fun resumeCaptureInternal() {
    if (!isCapturing.get() || !isPaused.get()) return

    // Step 1: Hide visual floating pill immediately BEFORE re-attaching VirtualDisplay surface
    mainHandler.post {
      FloatingOverlayService.enterActiveRecordingStealth(hideOverlayDuringRecord)
    }

    Thread({
      try {
        Thread.sleep(90)
      } catch (_: InterruptedException) {}

      if (!isCapturing.get() || !isPaused.get()) return@Thread
      val pausedDeltaUs = ((System.nanoTime() - pauseStartedNano).coerceAtLeast(0L)) / 1000L
      totalPausedUs.addAndGet(pausedDeltaUs)
      totalPausedMsShared = totalPausedUs.get() / 1000L

      try {
        virtualDisplay?.surface = inputSurface
        val syncParams = Bundle().apply {
          putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0)
        }
        videoEncoder?.setParameters(syncParams)
      } catch (_: Exception) {}

      isPaused.set(false)
      vibratePulse(longArrayOf(0, 25, 40, 25))

      mainHandler.post {
        refreshForegroundNotification(isPausedState = false)
        RecorduWidgetProvider.refreshAllWidgets(this)
      }

      updateSharedState(
        isRecording = true,
        isPaused = false,
        isCountdown = false,
        countdownRemaining = 0,
        startedAtMs = currentStartedAtMs,
        outputUri = null,
        fps = currentFps,
        width = currentWidth,
        height = currentHeight
      )
    }, "RecorduResumeGuard").start()
  }

  private fun vibratePulse(pattern: LongArray) {
    try {
      @Suppress("DEPRECATION")
      val vib = getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator ?: return
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        vib.vibrate(VibrationEffect.createWaveform(pattern, -1))
      } else {
        @Suppress("DEPRECATION")
        vib.vibrate(40)
      }
    } catch (_: Exception) {}
  }

  private fun resolveDimensions(mode: String): Triple<Int, Int, Int> {
    val wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
    val metrics = DisplayMetrics()
    @Suppress("DEPRECATION")
    wm.defaultDisplay.getRealMetrics(metrics)
    val rawW = metrics.widthPixels
    val rawH = metrics.heightPixels
    val dpi = metrics.densityDpi

    val targetShortEdge = when (mode) {
      "720p" -> 720
      "1080p" -> 1080
      else -> minOf(rawW, rawH)
    }
    val isPortrait = rawH >= rawW
    val scale = minOf(1.0f, targetShortEdge.toFloat() / minOf(rawW, rawH).toFloat())

    val alignedW = (((rawW * scale).toInt() / 16) * 16).coerceAtLeast(320)
    val alignedH = (((rawH * scale).toInt() / 16) * 16).coerceAtLeast(320)
    return if (isPortrait) {
      Triple(minOf(alignedW, alignedH), maxOf(alignedW, alignedH), dpi)
    } else {
      Triple(maxOf(alignedW, alignedH), minOf(alignedW, alignedH), dpi)
    }
  }

  private fun startZeroCopyGpuCapture(
    resultCode: Int,
    resultData: Intent,
    fps: Int,
    resolutionMode: String,
    recordSystemAudio: Boolean,
    recordMic: Boolean,
    bitrateMbps: Int
  ) {
    try {
      val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
      val projection = mpm.getMediaProjection(resultCode, resultData)
        ?: throw IllegalStateException("Failed to acquire MediaProjection session.")

      projection.registerCallback(object : MediaProjection.Callback() {
        override fun onStop() {
          if (isCapturing.get()) {
            stopCaptureInternal()
            stopSelf()
          }
        }
      }, mainHandler)
      mediaProjection = projection

      val (width, height, dpi) = resolveDimensions(resolutionMode)
      val recordingsDir = File(cacheDir, "recordings").apply { mkdirs() }
      val outFile = File(recordingsDir, "recordu_${System.currentTimeMillis()}.mp4")
      activeOutputFile = outFile

      val muxer = MediaMuxer(outFile.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
      mediaMuxer = muxer

      val videoFormat = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, width, height).apply {
        setInteger(
          MediaFormat.KEY_COLOR_FORMAT,
          MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface
        )
        setInteger(MediaFormat.KEY_BIT_RATE, bitrateMbps.coerceIn(4, 50) * 1_000_000)
        setInteger(MediaFormat.KEY_FRAME_RATE, fps)
        setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
      }

      val vEncoder = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
      vEncoder.configure(videoFormat, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
      val surface = vEncoder.createInputSurface()
      vEncoder.start()

      videoEncoder = vEncoder
      inputSurface = surface
      isPaused.set(false)
      totalPausedUs.set(0L)
      totalPausedMsShared = 0L
      lastVideoPtsUs = 0L

      val shouldCaptureAudio = recordSystemAudio || recordMic
      if (shouldCaptureAudio) {
        val audioFormat = MediaFormat.createAudioFormat(
          MediaFormat.MIMETYPE_AUDIO_AAC,
          AUDIO_SAMPLE_RATE,
          AUDIO_CHANNELS
        ).apply {
          setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
          setInteger(MediaFormat.KEY_BIT_RATE, 192_000)
          setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16384)
        }
        val aEncoder = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC)
        aEncoder.configure(audioFormat, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        aEncoder.start()
        audioEncoder = aEncoder
      }

      virtualDisplay = projection.createVirtualDisplay(
        "RECORDuZeroCopyDisplay",
        width,
        height,
        dpi,
        DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
        surface,
        null,
        null
      )

      isCapturing.set(true)
      val startTimeMs = System.currentTimeMillis()
      captureBootedAtMs = startTimeMs

      mainHandler.post {
        refreshForegroundNotification(isPausedState = false, countdownRemaining = 0)
        registerShakeDetectorIfEnabled()
        RecorduWidgetProvider.refreshAllWidgets(this)
      }

      updateSharedState(
        isRecording = true,
        isPaused = false,
        isCountdown = false,
        countdownRemaining = 0,
        startedAtMs = startTimeMs,
        outputUri = null,
        fps = fps,
        width = width,
        height = height
      )

      val expectedTracks = if (shouldCaptureAudio) 2 else 1
      videoDrainThread = Thread({
        drainVideoEncoderLoop(expectedTracks)
      }, "RecorduVideoDrain").apply { start() }

      if (shouldCaptureAudio) {
        audioCaptureThread = Thread({
          captureAndEncodeAudioLoop(
            projection = projection,
            enableSystemAudio = recordSystemAudio,
            enableMic = recordMic,
            expectedTracks = expectedTracks
          )
        }, "RecorduAudioMix").apply { start() }
      }
    } catch (_: Exception) {
      stopCaptureInternal()
      stopSelf()
    }
  }

  private fun registerShakeDetectorIfEnabled() {
    if (!shakeToStopEnabled) return
    val sm = getSystemService(Context.SENSOR_SERVICE) as? SensorManager ?: return
    val accel = sm.getDefaultSensor(Sensor.TYPE_ACCELEROMETER) ?: return
    sensorManager = sm
    sm.registerListener(this, accel, SensorManager.SENSOR_DELAY_UI)
  }

  private fun unregisterShakeDetector() {
    try {
      sensorManager?.unregisterListener(this)
    } catch (_: Exception) {}
    sensorManager = null
  }

  override fun onSensorChanged(event: SensorEvent?) {
    if (event?.sensor?.type != Sensor.TYPE_ACCELEROMETER || !isCapturing.get()) return
    val now = System.currentTimeMillis()
    if (now - captureBootedAtMs < 1800L) return

    val ax = event.values[0]
    val ay = event.values[1]
    val az = event.values[2]
    val magnitude = sqrt(ax * ax + ay * ay + az * az)
    if (magnitude > 24.5f) {
      if (now - firstShakeHitMs in 180L..900L) {
        firstShakeHitMs = 0L
        vibratePulse(longArrayOf(0, 60, 50, 60))
        stopCaptureInternal()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
      } else {
        firstShakeHitMs = now
      }
    }
  }

  override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}

  private fun drainVideoEncoderLoop(expectedTracks: Int) {
    val encoder = videoEncoder ?: return
    val bufferInfo = MediaCodec.BufferInfo()
    val adjustedInfo = MediaCodec.BufferInfo()

    while (isCapturing.get()) {
      val outIndex = try {
        encoder.dequeueOutputBuffer(bufferInfo, 10_000)
      } catch (_: Exception) {
        break
      }

      when {
        outIndex == MediaCodec.INFO_TRY_AGAIN_LATER -> continue
        outIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
          synchronized(muxerLock) {
            if (videoTrackIndex == -1) {
              videoTrackIndex = mediaMuxer?.addTrack(encoder.outputFormat) ?: -1
              maybeStartMuxerLocked(expectedTracks)
            }
          }
        }
        outIndex >= 0 -> {
          val encodedData = encoder.getOutputBuffer(outIndex)
          val currentlyPaused = isPaused.get()
          if (!currentlyPaused &&
            encodedData != null &&
            bufferInfo.size > 0 &&
            (bufferInfo.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0
          ) {
            synchronized(muxerLock) {
              if (muxerStarted.get() && videoTrackIndex >= 0) {
                val adjPts = maxOf(
                  lastVideoPtsUs + 100L,
                  bufferInfo.presentationTimeUs - totalPausedUs.get()
                )
                lastVideoPtsUs = adjPts
                adjustedInfo.set(bufferInfo.offset, bufferInfo.size, adjPts, bufferInfo.flags)
                encodedData.position(bufferInfo.offset)
                encodedData.limit(bufferInfo.offset + bufferInfo.size)
                mediaMuxer?.writeSampleData(videoTrackIndex, encodedData, adjustedInfo)
              }
            }
          }
          encoder.releaseOutputBuffer(outIndex, false)
          if ((bufferInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) break
        }
      }
    }
  }

  @SuppressLint("MissingPermission")
  private fun captureAndEncodeAudioLoop(
    projection: MediaProjection,
    enableSystemAudio: Boolean,
    enableMic: Boolean,
    expectedTracks: Int
  ) {
    val encoder = audioEncoder ?: return
    val channelMask = AudioFormat.CHANNEL_IN_STEREO
    val minBuffer = AudioRecord.getMinBufferSize(
      AUDIO_SAMPLE_RATE,
      channelMask,
      AudioFormat.ENCODING_PCM_16BIT
    ).coerceAtLeast(4096)

    var systemRecord: AudioRecord? = null
    var micRecord: AudioRecord? = null

    try {
      if (enableSystemAudio && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        val playbackConfig = AudioPlaybackCaptureConfiguration.Builder(projection)
          .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
          .addMatchingUsage(AudioAttributes.USAGE_GAME)
          .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
          .build()
        val sysFormat = AudioFormat.Builder()
          .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
          .setSampleRate(AUDIO_SAMPLE_RATE)
          .setChannelMask(channelMask)
          .build()
        systemRecord = AudioRecord.Builder()
          .setAudioFormat(sysFormat)
          .setBufferSizeInBytes(minBuffer * 2)
          .setAudioPlaybackCaptureConfig(playbackConfig)
          .build()
        if (systemRecord.state == AudioRecord.STATE_INITIALIZED) {
          systemRecord.startRecording()
        } else {
          systemRecord.release()
          systemRecord = null
        }
      }

      if (enableMic) {
        val candidate = AudioRecord(
          MediaRecorder.AudioSource.MIC,
          AUDIO_SAMPLE_RATE,
          channelMask,
          AudioFormat.ENCODING_PCM_16BIT,
          minBuffer * 2
        )
        if (candidate.state == AudioRecord.STATE_INITIALIZED) {
          candidate.startRecording()
          micRecord = candidate
        } else {
          candidate.release()
        }
      }

      val chunkBytes = 4096
      val sysBytes = ByteArray(chunkBytes)
      val micBytes = ByteArray(chunkBytes)
      val mixBytes = ByteArray(chunkBytes)
      val bufferInfo = MediaCodec.BufferInfo()
      val startPtsUs = System.nanoTime() / 1000L
      var totalFramesQueued = 0L

      while (isCapturing.get()) {
        if (isPaused.get()) {
          // Drain hardware audio ring buffers silently while paused so resume has 0 stale audio lag
          systemRecord?.read(sysBytes, 0, chunkBytes)
          micRecord?.read(micBytes, 0, chunkBytes)
          drainAudioAvailable(encoder, bufferInfo, expectedTracks)
          Thread.sleep(15)
          continue
        }

        val sysRead = systemRecord?.read(sysBytes, 0, chunkBytes) ?: 0
        val micRead = micRecord?.read(micBytes, 0, chunkBytes) ?: 0
        val bytesToFeed = when {
          sysRead > 0 && micRead > 0 -> {
            val count = minOf(sysRead, micRead) and 0xFFFE
            val sBuf = ByteBuffer.wrap(sysBytes, 0, count).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
            val mBuf = ByteBuffer.wrap(micBytes, 0, count).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
            val outBuf = ByteBuffer.wrap(mixBytes, 0, count).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
            for (i in 0 until count / 2) {
              val mixed = (sBuf.get(i).toInt() + mBuf.get(i).toInt()).coerceIn(
                Short.MIN_VALUE.toInt(),
                Short.MAX_VALUE.toInt()
              )
              outBuf.put(i, mixed.toShort())
            }
            count
          }
          sysRead > 0 -> {
            System.arraycopy(sysBytes, 0, mixBytes, 0, sysRead)
            sysRead
          }
          micRead > 0 -> {
            System.arraycopy(micBytes, 0, mixBytes, 0, micRead)
            micRead
          }
          else -> {
            mixBytes.fill(0)
            Thread.sleep(10)
            chunkBytes
          }
        }

        val inIdx = encoder.dequeueInputBuffer(10_000)
        if (inIdx >= 0) {
          val inBuf = encoder.getInputBuffer(inIdx)
          inBuf?.clear()
          inBuf?.put(mixBytes, 0, bytesToFeed)
          val ptsUs = startPtsUs + (totalFramesQueued * 1_000_000L) / AUDIO_SAMPLE_RATE
          totalFramesQueued += (bytesToFeed / (2 * AUDIO_CHANNELS))
          encoder.queueInputBuffer(inIdx, 0, bytesToFeed, ptsUs, 0)
        }

        drainAudioAvailable(encoder, bufferInfo, expectedTracks)
      }

      val eosIdx = encoder.dequeueInputBuffer(10_000)
      if (eosIdx >= 0) {
        val eosPts = startPtsUs + (totalFramesQueued * 1_000_000L) / AUDIO_SAMPLE_RATE
        encoder.queueInputBuffer(
          eosIdx,
          0,
          0,
          eosPts,
          MediaCodec.BUFFER_FLAG_END_OF_STREAM
        )
      }
      drainAudioAvailable(encoder, bufferInfo, expectedTracks)
    } catch (_: Exception) {
    } finally {
      try {
        systemRecord?.stop()
        systemRecord?.release()
      } catch (_: Exception) {}
      try {
        micRecord?.stop()
        micRecord?.release()
      } catch (_: Exception) {}
    }
  }

  private fun drainAudioAvailable(
    encoder: MediaCodec,
    bufferInfo: MediaCodec.BufferInfo,
    expectedTracks: Int
  ) {
    while (true) {
      val outIndex = encoder.dequeueOutputBuffer(bufferInfo, 0)
      when {
        outIndex == MediaCodec.INFO_TRY_AGAIN_LATER -> return
        outIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
          synchronized(muxerLock) {
            if (audioTrackIndex == -1) {
              audioTrackIndex = mediaMuxer?.addTrack(encoder.outputFormat) ?: -1
              maybeStartMuxerLocked(expectedTracks)
            }
          }
        }
        outIndex >= 0 -> {
          val encoded = encoder.getOutputBuffer(outIndex)
          if (!isPaused.get() &&
            encoded != null &&
            bufferInfo.size > 0 &&
            (bufferInfo.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0
          ) {
            synchronized(muxerLock) {
              if (muxerStarted.get() && audioTrackIndex >= 0) {
                encoded.position(bufferInfo.offset)
                encoded.limit(bufferInfo.offset + bufferInfo.size)
                mediaMuxer?.writeSampleData(audioTrackIndex, encoded, bufferInfo)
              }
            }
          }
          encoder.releaseOutputBuffer(outIndex, false)
          if ((bufferInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) return
        }
      }
    }
  }

  private fun maybeStartMuxerLocked(expectedTracks: Int) {
    if (muxerStarted.get()) return
    val readyTracks = (if (videoTrackIndex >= 0) 1 else 0) + (if (audioTrackIndex >= 0) 1 else 0)
    if (readyTracks >= expectedTracks) {
      mediaMuxer?.start()
      muxerStarted.set(true)
    }
  }

  private fun stopCaptureInternal() {
    unregisterShakeDetector()
    val wasCountingDown = inCountdown.getAndSet(false)
    if (!isCapturing.getAndSet(false)) {
      if (wasCountingDown) {
        updateSharedState(
          isRecording = false,
          isPaused = false,
          isCountdown = false,
          countdownRemaining = 0,
          startedAtMs = 0L,
          outputUri = null,
          fps = currentFps,
          width = currentWidth,
          height = currentHeight
        )
        mainHandler.post {
          FloatingOverlayService.restoreIdleBubble()
          RecorduWidgetProvider.refreshAllWidgets(this)
        }
      }
      return
    }

    if (isPaused.getAndSet(false)) {
      val extraPausedUs = ((System.nanoTime() - pauseStartedNano).coerceAtLeast(0L)) / 1000L
      totalPausedUs.addAndGet(extraPausedUs)
    }

    try {
      videoEncoder?.signalEndOfInputStream()
    } catch (_: Exception) {}

    try {
      videoDrainThread?.join(1500)
      audioCaptureThread?.join(1500)
    } catch (_: Exception) {}

    try {
      virtualDisplay?.release()
    } catch (_: Exception) {}
    virtualDisplay = null

    try {
      videoEncoder?.stop()
      videoEncoder?.release()
    } catch (_: Exception) {}
    videoEncoder = null

    try {
      audioEncoder?.stop()
      audioEncoder?.release()
    } catch (_: Exception) {}
    audioEncoder = null

    try {
      inputSurface?.release()
    } catch (_: Exception) {}
    inputSurface = null

    synchronized(muxerLock) {
      try {
        if (muxerStarted.getAndSet(false)) {
          mediaMuxer?.stop()
        }
        mediaMuxer?.release()
      } catch (_: Exception) {}
      mediaMuxer = null
      videoTrackIndex = -1
      audioTrackIndex = -1
    }

    try {
      mediaProjection?.stop()
    } catch (_: Exception) {}
    mediaProjection = null

    val savedUri = activeOutputFile?.let { "file://${it.absolutePath}" }
    val activePausedMs = totalPausedUs.get() / 1000L
    val elapsed = ((System.currentTimeMillis() - currentStartedAtMs) - activePausedMs).coerceAtLeast(500L)

    updateSharedState(
      isRecording = false,
      isPaused = false,
      isCountdown = false,
      countdownRemaining = 0,
      startedAtMs = 0L,
      outputUri = savedUri,
      fps = currentFps,
      width = currentWidth,
      height = currentHeight,
      finalDurationMs = elapsed
    )

    mainHandler.post {
      FloatingOverlayService.restoreIdleBubble()
      RecorduWidgetProvider.refreshAllWidgets(this)
    }
  }

  override fun onDestroy() {
    stopCaptureInternal()
    super.onDestroy()
  }

  companion object {
    const val ACTION_START = "com.recordu.engine.ACTION_START_CAPTURE"
    const val ACTION_PAUSE = "com.recordu.engine.ACTION_PAUSE_CAPTURE"
    const val ACTION_RESUME = "com.recordu.engine.ACTION_RESUME_CAPTURE"
    const val ACTION_TOGGLE_PAUSE = "com.recordu.engine.ACTION_TOGGLE_PAUSE"
    const val ACTION_STOP = "com.recordu.engine.ACTION_STOP_CAPTURE"

    const val EXTRA_RESULT_CODE = "result_code"
    const val EXTRA_RESULT_DATA = "result_data"
    const val EXTRA_FPS = "fps"
    const val EXTRA_RESOLUTION = "resolution"
    const val EXTRA_SYSTEM_AUDIO = "system_audio"
    const val EXTRA_MIC_AUDIO = "mic_audio"
    const val EXTRA_BITRATE_MBPS = "bitrate_mbps"
    const val EXTRA_COUNTDOWN_SEC = "countdown_sec"
    const val EXTRA_HIDE_OVERLAY = "hide_overlay"
    const val EXTRA_SHAKE_TO_STOP = "shake_to_stop"

    const val PREFS_NAME = "recordu_quick_prefs"

    private const val CHANNEL_ID = "recordu_gpu_capture"
    private const val NOTIFICATION_ID = 4910
    private const val AUDIO_SAMPLE_RATE = 48_000
    private const val AUDIO_CHANNELS = 2

    @Volatile var currentlyRecording: Boolean = false
    @Volatile var currentlyPaused: Boolean = false
    @Volatile var currentlyCountdown: Boolean = false
    @Volatile var currentCountdownRem: Int = 0
    @Volatile var currentStartedAtMs: Long = 0L
    @Volatile var currentPauseStartedMs: Long = 0L
    @Volatile var totalPausedMsShared: Long = 0L
    @Volatile var lastOutputUri: String? = null
    @Volatile var lastDurationMs: Long = 0L
    @Volatile var currentFps: Int = 60
    @Volatile var currentWidth: Int = 1080
    @Volatile var currentHeight: Int = 1920
    @Volatile var statusListener: ((Map<String, Any?>) -> Unit)? = null

    private fun updateSharedState(
      isRecording: Boolean,
      isPaused: Boolean,
      isCountdown: Boolean,
      countdownRemaining: Int,
      startedAtMs: Long,
      outputUri: String?,
      fps: Int,
      width: Int,
      height: Int,
      finalDurationMs: Long = 0L
    ) {
      val wasPaused = currentlyPaused
      currentlyRecording = isRecording
      currentlyPaused = isPaused
      currentlyCountdown = isCountdown
      currentCountdownRem = countdownRemaining
      currentStartedAtMs = startedAtMs
      if (isPaused && !wasPaused) {
        currentPauseStartedMs = System.currentTimeMillis()
      } else if (!isPaused) {
        currentPauseStartedMs = 0L
      }
      if (outputUri != null) {
        lastOutputUri = outputUri
      }
      lastDurationMs = finalDurationMs
      currentFps = fps
      currentWidth = width
      currentHeight = height

      val payload = snapshotStatus()
      statusListener?.invoke(payload)
    }

    fun activeDurationMs(): Long {
      if (!currentlyRecording || currentStartedAtMs <= 0L) return lastDurationMs
      val now = System.currentTimeMillis()
      val ongoingPause = if (currentlyPaused && currentPauseStartedMs > 0L) {
        (now - currentPauseStartedMs).coerceAtLeast(0L)
      } else 0L
      return ((now - currentStartedAtMs) - totalPausedMsShared - ongoingPause).coerceAtLeast(0L)
    }

    fun snapshotStatus(): Map<String, Any?> {
      return mapOf(
        "isRecording" to currentlyRecording,
        "isPaused" to currentlyPaused,
        "isCountdown" to currentlyCountdown,
        "countdownRemaining" to currentCountdownRem,
        "durationMs" to activeDurationMs(),
        "outputUri" to lastOutputUri,
        "fps" to currentFps,
        "width" to currentWidth,
        "height" to currentHeight
      )
    }
  }
}
