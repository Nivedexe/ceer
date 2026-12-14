package com.recordu.engine

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import android.widget.RemoteViews

/**
 * Home Screen Widget giving 1-tap Quick Record / Quick Stop, Pause/Resume or Floating Overlay toggle,
 * and direct Studio Editor launch right from the Android Home Screen.
 */
class RecorduWidgetProvider : AppWidgetProvider() {

  override fun onUpdate(
    context: Context,
    appWidgetManager: AppWidgetManager,
    appWidgetIds: IntArray
  ) {
    for (widgetId in appWidgetIds) {
      updateSingleWidget(context, appWidgetManager, widgetId)
    }
  }

  override fun onReceive(context: Context, intent: Intent) {
    super.onReceive(context, intent)
    if (intent.action == ACTION_TOGGLE_OVERLAY_FROM_WIDGET) {
      if (!Settings.canDrawOverlays(context)) {
        val permIntent = Intent(
          Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
          Uri.parse("package:${context.packageName}")
        ).apply {
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(permIntent)
      } else if (FloatingOverlayService.isOverlayRunning) {
        context.startService(
          Intent(context, FloatingOverlayService::class.java).apply {
            action = FloatingOverlayService.ACTION_HIDE_STOP
          }
        )
      } else {
        context.startService(
          Intent(context, FloatingOverlayService::class.java).apply {
            action = FloatingOverlayService.ACTION_SHOW
          }
        )
      }
      refreshAllWidgets(context)
    }
  }

  companion object {
    const val ACTION_TOGGLE_OVERLAY_FROM_WIDGET = "com.recordu.engine.ACTION_WIDGET_TOGGLE_OVERLAY"

    fun refreshAllWidgets(context: Context) {
      try {
        val mgr = AppWidgetManager.getInstance(context)
        val ids = mgr.getAppWidgetIds(ComponentName(context, RecorduWidgetProvider::class.java))
        if (ids != null && ids.isNotEmpty()) {
          for (id in ids) {
            updateSingleWidget(context, mgr, id)
          }
        }
      } catch (_: Exception) {}
    }

    private fun updateSingleWidget(
      context: Context,
      mgr: AppWidgetManager,
      widgetId: Int
    ) {
      val views = RemoteViews(context.packageName, R.layout.recordu_widget)
      val isRec = ScreenRecordService.currentlyRecording
      val isPaused = ScreenRecordService.currentlyPaused

      views.setTextViewText(
        R.id.widget_status_text,
        when {
          isRec && isPaused -> "RECORDu • PAUSED"
          isRec -> "RECORDu • LIVE ${ScreenRecordService.currentFps} FPS"
          else -> "RECORDu • Quick GPU Studio"
        }
      )

      // Button 1: Quick Record (when idle) or Quick Stop (when recording)
      if (isRec) {
        views.setTextViewText(R.id.widget_btn_record, "⏹ Stop")
        val stopIntent = Intent(context, ScreenRecordService::class.java).apply {
          action = ScreenRecordService.ACTION_STOP
        }
        val stopPi = PendingIntent.getService(
          context,
          301,
          stopIntent,
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        views.setOnClickPendingIntent(R.id.widget_btn_record, stopPi)
      } else {
        views.setTextViewText(R.id.widget_btn_record, "● Record")
        val recIntent = Intent(context, QuickRecordActivity::class.java).apply {
          action = QuickRecordActivity.ACTION_QUICK_START
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        val recPi = PendingIntent.getActivity(
          context,
          302,
          recIntent,
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        views.setOnClickPendingIntent(R.id.widget_btn_record, recPi)
      }

      // Button 2: Pause/Resume (when recording) or Toggle Floating Bubble (when idle)
      if (isRec) {
        views.setTextViewText(
          R.id.widget_btn_secondary,
          if (isPaused) "▶ Resume" else "⏸ Pause"
        )
        val pauseIntent = Intent(context, ScreenRecordService::class.java).apply {
          action = ScreenRecordService.ACTION_TOGGLE_PAUSE
        }
        val pausePi = PendingIntent.getService(
          context,
          303,
          pauseIntent,
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        views.setOnClickPendingIntent(R.id.widget_btn_secondary, pausePi)
      } else {
        views.setTextViewText(R.id.widget_btn_secondary, "◎ Overlay")
        val ovIntent = Intent(context, RecorduWidgetProvider::class.java).apply {
          action = ACTION_TOGGLE_OVERLAY_FROM_WIDGET
        }
        val ovPi = PendingIntent.getBroadcast(
          context,
          304,
          ovIntent,
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        views.setOnClickPendingIntent(R.id.widget_btn_secondary, ovPi)
      }

      // Button 3: Open Studio Editor
      val openIntent = (context.packageManager.getLaunchIntentForPackage(context.packageName)
        ?: Intent()).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        putExtra("recordu_shortcut", "open_editor")
      }
      val studioPi = PendingIntent.getActivity(
        context,
        305,
        openIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
      views.setOnClickPendingIntent(R.id.widget_btn_studio, studioPi)

      mgr.updateAppWidget(widgetId, views)
    }
  }
}
