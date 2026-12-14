package com.recordu.engine

import android.annotation.SuppressLint
import android.app.Service
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.Settings
import android.util.DisplayMetrics
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.TextView
import kotlin.math.abs

/**
 * Floating Accessibility-style Quick-Control Bubble with Zero-Pixel Stealth Recording Mode:
 * - Idle: Draggable floating pill ("● REC") that expands to [● Quick Record | Studio | ✕].
 * - Countdown: Displays 3..2..1 badge, then clears 90ms BEFORE MediaCodec starts capturing.
 * - Recording (Stealth Mode = true): 100% transparent (0 drawn pixels — completely invisible in
 *   the recorded video, with NO black FLAG_SECURE box). Single-tapping its docked edge pauses
 *   recording and safely reveals the visible [PAUSED | ▶ Resume | ⏹ Stop] pill while paused;
 *   double-tapping or long-pressing its docked edge performs an instant Quick Stop.
 */
class FloatingOverlayService : Service() {

  private val mainHandler = Handler(Looper.getMainLooper())
  private var windowManager: WindowManager? = null
  private var rootContainer: LinearLayout? = null
  private var layoutParams: WindowManager.LayoutParams? = null

  private var idleExpanded = false
  private var stealthModeActive = false
  private var hideDuringRecordPref = true

  private var lastTapTimeMs = 0L
  private var singleTapRunnable: Runnable? = null
  private var longPressRunnable: Runnable? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    instance = this
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (!Settings.canDrawOverlays(this)) {
      isOverlayRunning = false
      stopSelf()
      return START_NOT_STICKY
    }

    when (intent?.action) {
      ACTION_HIDE_STOP -> {
        removeOverlayWindow()
        isOverlayRunning = false
        stopSelf()
        return START_NOT_STICKY
      }
      else -> {
        hideDuringRecordPref = intent?.getBooleanExtra(EXTRA_HIDE_DURING_RECORD, true)
          ?: getSharedPreferences(ScreenRecordService.PREFS_NAME, Context.MODE_PRIVATE)
            .getBoolean("hide_overlay", true)
        ensureOverlayWindow()
        isOverlayRunning = true
        when {
          ScreenRecordService.currentlyRecording && ScreenRecordService.currentlyPaused -> renderPausedPill()
          ScreenRecordService.currentlyRecording -> renderRecordingOverlay(hideDuringRecordPref)
          else -> renderIdleBubble()
        }
      }
    }
    return START_STICKY
  }

  private fun dp(value: Int): Int =
    TypedValue.applyDimension(
      TypedValue.COMPLEX_UNIT_DIP,
      value.toFloat(),
      resources.displayMetrics
    ).toInt()

  private fun screenWidthPx(): Int {
    val wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
    val dm = DisplayMetrics()
    @Suppress("DEPRECATION")
    wm.defaultDisplay.getRealMetrics(dm)
    return dm.widthPixels
  }

  @SuppressLint("ClickableViewAccessibility")
  private fun ensureOverlayWindow() {
    if (rootContainer != null) return
    val wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
    windowManager = wm

    val overlayType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
    } else {
      @Suppress("DEPRECATION")
      WindowManager.LayoutParams.TYPE_PHONE
    }

    val params = WindowManager.LayoutParams(
      WindowManager.LayoutParams.WRAP_CONTENT,
      WindowManager.LayoutParams.WRAP_CONTENT,
      overlayType,
      WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
        WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
      PixelFormat.TRANSLUCENT
    ).apply {
      gravity = Gravity.TOP or Gravity.START
      x = (screenWidthPx() - dp(72)).coerceAtLeast(0)
      y = dp(220)
    }
    layoutParams = params

    val container = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
    }
    rootContainer = container
    wm.addView(container, params)
  }

  private fun pillBackground(fillColor: Int, strokeColor: Int, radiusDp: Int = 24): GradientDrawable {
    return GradientDrawable().apply {
      shape = GradientDrawable.RECTANGLE
      cornerRadius = dp(radiusDp).toFloat()
      setColor(fillColor)
      setStroke(dp(1).coerceAtLeast(1), strokeColor)
    }
  }

  private fun makeChipButton(
    text: String,
    textColor: Int,
    bgColor: Int,
    onClick: () -> Unit
  ): TextView {
    return TextView(this).apply {
      this.text = text
      setTextColor(textColor)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
      typeface = Typeface.DEFAULT_BOLD
      setPadding(dp(11), dp(7), dp(11), dp(7))
      background = GradientDrawable().apply {
        cornerRadius = dp(16).toFloat()
        setColor(bgColor)
      }
      val lp = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.WRAP_CONTENT,
        LinearLayout.LayoutParams.WRAP_CONTENT
      ).apply {
        marginStart = dp(6)
      }
      layoutParams = lp
      setOnClickListener { onClick() }
    }
  }

  @SuppressLint("ClickableViewAccessibility")
  private fun attachDragAndTapHandler(dragHandle: View, onTap: () -> Unit) {
    var startX = 0
    var startY = 0
    var touchStartX = 0f
    var touchStartY = 0f
    var moved = false

    dragHandle.setOnTouchListener { _, event ->
      val p = layoutParams ?: return@setOnTouchListener false
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          startX = p.x
          startY = p.y
          touchStartX = event.rawX
          touchStartY = event.rawY
          moved = false
          true
        }
        MotionEvent.ACTION_MOVE -> {
          val dx = (event.rawX - touchStartX).toInt()
          val dy = (event.rawY - touchStartY).toInt()
          if (abs(dx) > dp(6) || abs(dy) > dp(6)) {
            moved = true
          }
          if (moved) {
            p.x = startX + dx
            p.y = (startY + dy).coerceAtLeast(dp(36))
            try {
              windowManager?.updateViewLayout(rootContainer, p)
            } catch (_: Exception) {}
          }
          true
        }
        MotionEvent.ACTION_UP -> {
          if (!moved) {
            onTap()
          } else {
            snapToNearestEdge()
          }
          true
        }
        else -> false
      }
    }
  }

  private fun snapToNearestEdge() {
    val p = layoutParams ?: return
    val container = rootContainer ?: return
    val screenW = screenWidthPx()
    val viewW = container.width.takeIf { it > 0 } ?: dp(64)
    p.x = if (p.x + viewW / 2 < screenW / 2) 0 else (screenW - viewW).coerceAtLeast(0)
    try {
      windowManager?.updateViewLayout(container, p)
    } catch (_: Exception) {}
  }

  private fun renderIdleBubble() {
    ensureOverlayWindow()
    val container = rootContainer ?: return
    stealthModeActive = false
    container.removeAllViews()
    container.alpha = 1.0f
    container.background = pillBackground(
      fillColor = Color.parseColor("#EB111520"),
      strokeColor = Color.parseColor("#FF3358")
    )
    container.setPadding(dp(10), dp(8), dp(10), dp(8))

    val badge = TextView(this).apply {
      text = if (idleExpanded) "●" else "● REC"
      setTextColor(Color.parseColor("#FF3358"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
      typeface = Typeface.DEFAULT_BOLD
      setPadding(dp(4), dp(2), dp(4), dp(2))
    }
    attachDragAndTapHandler(badge) {
      idleExpanded = !idleExpanded
      renderIdleBubble()
    }
    container.addView(badge)

    if (idleExpanded) {
      container.addView(
        makeChipButton(
          text = "Quick Record",
          textColor = Color.WHITE,
          bgColor = Color.parseColor("#FF3358")
        ) {
          idleExpanded = false
          val quickIntent = Intent(this, QuickRecordActivity::class.java).apply {
            action = QuickRecordActivity.ACTION_QUICK_START
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          }
          startActivity(quickIntent)
        }
      )

      container.addView(
        makeChipButton(
          text = "Studio",
          textColor = Color.parseColor("#041017"),
          bgColor = Color.parseColor("#00E5FF")
        ) {
          idleExpanded = false
          renderIdleBubble()
          packageManager.getLaunchIntentForPackage(packageName)?.let { launch ->
            launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            launch.putExtra("recordu_shortcut", "open_editor")
            startActivity(launch)
          }
        }
      )

      container.addView(
        makeChipButton(
          text = "✕",
          textColor = Color.parseColor("#94A3B8"),
          bgColor = Color.parseColor("#232B40")
        ) {
          removeOverlayWindow()
          isOverlayRunning = false
          stopSelf()
        }
      )
    }

    container.post { snapToNearestEdge() }
  }

  private fun renderCountdown(secondsLeft: Int) {
    ensureOverlayWindow()
    val container = rootContainer ?: return
    stealthModeActive = false
    container.removeAllViews()
    container.alpha = 1.0f
    container.background = pillBackground(
      fillColor = Color.parseColor("#F0FF3358"),
      strokeColor = Color.WHITE,
      radiusDp = 28
    )
    container.setPadding(dp(18), dp(10), dp(18), dp(10))

    val label = TextView(this).apply {
      text = "REC in $secondsLeft"
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
      typeface = Typeface.DEFAULT_BOLD
    }
    container.addView(label)
  }

  @SuppressLint("ClickableViewAccessibility")
  private fun renderRecordingOverlay(hideInRecordedVideo: Boolean) {
    ensureOverlayWindow()
    val container = rootContainer ?: return
    container.removeAllViews()

    if (hideInRecordedVideo) {
      // ZERO-PIXEL STEALTH EDGE ZONE:
      // 100% transparent (Color.TRANSPARENT, 0 drawn pixels) -> completely invisible in the
      // recorded video without leaving a black FLAG_SECURE rectangle!
      // Single-tap -> Pause & reveal visual control pill; Double-tap or Long-press -> Quick Stop.
      stealthModeActive = true
      container.background = null
      container.setBackgroundColor(Color.TRANSPARENT)
      container.setPadding(0, 0, 0, 0)

      val invisibleTouchStrip = View(this).apply {
        setBackgroundColor(Color.TRANSPARENT)
        layoutParams = LinearLayout.LayoutParams(dp(44), dp(104))
      }

      invisibleTouchStrip.setOnTouchListener { _, evt ->
        when (evt.actionMasked) {
          MotionEvent.ACTION_DOWN -> {
            val lpRun = Runnable {
              singleTapRunnable?.let { mainHandler.removeCallbacks(it) }
              sendRecorderCommand(ScreenRecordService.ACTION_STOP)
            }
            longPressRunnable = lpRun
            mainHandler.postDelayed(lpRun, 550L)
            true
          }
          MotionEvent.ACTION_UP -> {
            longPressRunnable?.let { mainHandler.removeCallbacks(it) }
            val now = System.currentTimeMillis()
            if (now - lastTapTimeMs < 320L) {
              singleTapRunnable?.let { mainHandler.removeCallbacks(it) }
              lastTapTimeMs = 0L
              sendRecorderCommand(ScreenRecordService.ACTION_STOP)
            } else {
              lastTapTimeMs = now
              val stRun = Runnable {
                sendRecorderCommand(ScreenRecordService.ACTION_PAUSE)
              }
              singleTapRunnable = stRun
              mainHandler.postDelayed(stRun, 330L)
            }
            true
          }
          MotionEvent.ACTION_CANCEL -> {
            longPressRunnable?.let { mainHandler.removeCallbacks(it) }
            true
          }
          else -> false
        }
      }

      container.addView(invisibleTouchStrip)
      container.post { snapToNearestEdge() }
    } else {
      // Optional visible mini control pill when user chooses NOT to hide overlay in video
      stealthModeActive = false
      container.alpha = 0.82f
      container.background = pillBackground(
        fillColor = Color.parseColor("#CC111520"),
        strokeColor = Color.parseColor("#FF3358")
      )
      container.setPadding(dp(8), dp(6), dp(8), dp(6))

      val dot = TextView(this).apply {
        text = "⏸"
        setTextColor(Color.WHITE)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
        setPadding(dp(6), dp(2), dp(6), dp(2))
      }
      attachDragAndTapHandler(dot) {
        sendRecorderCommand(ScreenRecordService.ACTION_PAUSE)
      }
      container.addView(dot)

      container.addView(
        makeChipButton(
          text = "⏹",
          textColor = Color.WHITE,
          bgColor = Color.parseColor("#FF3358")
        ) {
          sendRecorderCommand(ScreenRecordService.ACTION_STOP)
        }
      )
      container.post { snapToNearestEdge() }
    }
  }

  private fun renderPausedPill() {
    ensureOverlayWindow()
    val container = rootContainer ?: return
    stealthModeActive = false
    container.removeAllViews()
    container.alpha = 1.0f
    container.background = pillBackground(
      fillColor = Color.parseColor("#F2111520"),
      strokeColor = Color.parseColor("#F59E0B")
    )
    container.setPadding(dp(10), dp(8), dp(10), dp(8))

    val elapsedSec = (ScreenRecordService.activeDurationMs() / 1000L).toInt()
    val mm = (elapsedSec / 60).toString().padStart(2, '0')
    val ss = (elapsedSec % 60).toString().padStart(2, '0')

    val pausedLabel = TextView(this).apply {
      text = "⏸ $mm:$ss"
      setTextColor(Color.parseColor("#F59E0B"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
      typeface = Typeface.DEFAULT_BOLD
      setPadding(dp(4), dp(2), dp(4), dp(2))
    }
    attachDragAndTapHandler(pausedLabel) {}
    container.addView(pausedLabel)

    container.addView(
      makeChipButton(
        text = "▶ Resume",
        textColor = Color.parseColor("#04130E"),
        bgColor = Color.parseColor("#10B981")
      ) {
        // Immediately wipe visible pixels before ScreenRecordService re-attaches VirtualDisplay!
        renderRecordingOverlay(hideDuringRecordPref)
        sendRecorderCommand(ScreenRecordService.ACTION_RESUME)
      }
    )

    container.addView(
      makeChipButton(
        text = "⏹ Stop",
        textColor = Color.WHITE,
        bgColor = Color.parseColor("#FF3358")
      ) {
        sendRecorderCommand(ScreenRecordService.ACTION_STOP)
      }
    )

    container.post { snapToNearestEdge() }
  }

  private fun sendRecorderCommand(action: String) {
    val cmd = Intent(this, ScreenRecordService::class.java).apply {
      this.action = action
    }
    startService(cmd)
  }

  private fun removeOverlayWindow() {
    singleTapRunnable?.let { mainHandler.removeCallbacks(it) }
    longPressRunnable?.let { mainHandler.removeCallbacks(it) }
    rootContainer?.let { view ->
      try {
        windowManager?.removeView(view)
      } catch (_: Exception) {}
    }
    rootContainer = null
  }

  override fun onDestroy() {
    removeOverlayWindow()
    if (instance === this) {
      instance = null
    }
    isOverlayRunning = false
    super.onDestroy()
  }

  companion object {
    const val ACTION_SHOW = "com.recordu.engine.ACTION_SHOW_OVERLAY"
    const val ACTION_HIDE_STOP = "com.recordu.engine.ACTION_HIDE_OVERLAY"
    const val EXTRA_HIDE_DURING_RECORD = "hide_during_record"

    @Volatile var isOverlayRunning: Boolean = false
    @Volatile private var instance: FloatingOverlayService? = null

    fun showCountdownBadge(secondsLeft: Int) {
      instance?.renderCountdown(secondsLeft)
    }

    fun enterActiveRecordingStealth(hideDuringRecord: Boolean) {
      instance?.let { svc ->
        svc.hideDuringRecordPref = hideDuringRecord
        svc.renderRecordingOverlay(hideDuringRecord)
      }
    }

    fun showPausedControls() {
      instance?.renderPausedPill()
    }

    fun restoreIdleBubble() {
      instance?.renderIdleBubble()
    }
  }
}
