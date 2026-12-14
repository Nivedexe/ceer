package com.recordu.engine

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.Intent
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService

/**
 * Android Swipe-Down Quick Settings Tile ("RECORDu Quick Record"):
 * One tap from the phone's Quick Settings shade starts or quick-stops GPU screen recording.
 */
class RecorduTileService : TileService() {

  override fun onStartListening() {
    super.onStartListening()
    syncTileState()
  }

  @SuppressLint("StartActivityAndCollapseDeprecated")
  override fun onClick() {
    super.onClick()
    if (ScreenRecordService.currentlyRecording) {
      startService(
        Intent(this, ScreenRecordService::class.java).apply {
          action = ScreenRecordService.ACTION_STOP
        }
      )
      qsTile?.apply {
        state = Tile.STATE_INACTIVE
        label = "RECORDu Record"
        updateTile()
      }
    } else {
      val quickIntent = Intent(this, QuickRecordActivity::class.java).apply {
        action = QuickRecordActivity.ACTION_QUICK_START
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        val pi = PendingIntent.getActivity(
          this,
          401,
          quickIntent,
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        startActivityAndCollapse(pi)
      } else {
        @Suppress("DEPRECATION")
        startActivityAndCollapse(quickIntent)
      }
    }
  }

  private fun syncTileState() {
    val tile = qsTile ?: return
    val active = ScreenRecordService.currentlyRecording
    tile.state = if (active) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE
    tile.label = if (active) "Stop RECORDu" else "RECORDu Record"
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      tile.subtitle = if (active) "Recording GPU" else "Quick Start"
    }
    tile.updateTile()
  }
}
