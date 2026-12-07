package com.mugnee.taskie

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.SystemClock
import android.view.View
import android.widget.RemoteViews
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * Home screen widget. While lunch is running it counts down the minutes left; otherwise it
 * counts up the current task's time. The numbers come from a Chronometer that Android runs on
 * its own, so the widget keeps ticking offline. The app saves the data every time it refreshes.
 */
class TaskieWidget : AppWidgetProvider() {

    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        render(context)
        // Try a quick online refresh too (ignored when offline or logged out).
        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                withTimeout(9_000) {
                    val today = MugneeApi.loadToday()
                    val lunch = try { MugneeApi.loadLunch() } catch (e: Exception) { null }
                    save(context, today, lunch)
                }
            } catch (e: Throwable) {
                // offline: keep showing the saved state
            } finally {
                pending.finish()
            }
        }
    }

    companion object {
        private const val PREFS = "taskie_widget"
        private val TIME = DateTimeFormatter.ofPattern("h:mm a", Locale.ENGLISH)
        private fun timeOf(ms: Long) = Instant.ofEpochMilli(ms).atZone(ZoneId.systemDefault()).format(TIME)

        /** Remember what the widget should show, then redraw it. */
        fun save(context: Context, today: Today?, lunch: Lunch?) {
            val e = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            if (lunch != null) {
                e.putBoolean("lunchRunning", lunch.running)
                e.putLong("lunchBackBy", lunch.backBy ?: 0L)
                e.putInt("lunchAllowed", lunch.allowedMinutes)
                e.putLong("lunchStart", lunch.startedAt ?: 0L)
            }
            if (today != null) {
                val run = today.running.firstOrNull()
                e.putString("taskTitle", run?.title ?: "")
                e.putLong("taskStart", run?.sessionStart ?: 0L)
                e.putString("nextTitle", (today.paused.firstOrNull() ?: today.pending.firstOrNull())?.title ?: "")
                e.putInt("left", today.pending.size + today.paused.size)
                e.putInt("done", today.done.size)
            }
            e.putLong("savedAt", System.currentTimeMillis())
            e.apply()
            // Offline lunch alerts follow the latest lunch state.
            if (lunch != null) try { LunchAlarms.sync(context, lunch) } catch (ex: Exception) {}
            render(context)
        }

        fun render(context: Context) {
            val manager = AppWidgetManager.getInstance(context)
            val ids = manager.getAppWidgetIds(ComponentName(context, TaskieWidget::class.java))
            if (ids.isEmpty()) return
            val p = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            val now = System.currentTimeMillis()
            val elapsedNow = SystemClock.elapsedRealtime()

            val v = RemoteViews(context.packageName, R.layout.widget_taskie)
            val open = PendingIntent.getActivity(
                context, 0, Intent(context, MainActivity::class.java),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            v.setOnClickPendingIntent(R.id.w_root, open)

            val backBy = p.getLong("lunchBackBy", 0L)
            val taskStart = p.getLong("taskStart", 0L)
            val taskTitle = p.getString("taskTitle", "") ?: ""
            when {
                p.getBoolean("lunchRunning", false) && backBy > 0 -> {
                    // Lunch: count down to the "back by" time (goes negative when over).
                    v.setTextViewText(R.id.w_label, "Lunch break")
                    v.setTextColor(R.id.w_label, Color.parseColor("#D7263D"))
                    v.setViewVisibility(R.id.w_chrono, View.VISIBLE)
                    v.setChronometer(R.id.w_chrono, elapsedNow + (backBy - now), null, true)
                    v.setChronometerCountDown(R.id.w_chrono, true)
                    v.setTextViewText(R.id.w_unit, if (backBy > now) "left" else "over")
                    v.setViewVisibility(R.id.w_unit, View.VISIBLE)
                    val ls = p.getLong("lunchStart", 0L)
                    v.setTextViewText(R.id.w_sub, (if (ls > 0) "Started " + timeOf(ls) + " · " else "") + p.getInt("lunchAllowed", 45) + " min break")
                }
                taskTitle.isNotBlank() && taskStart > 0 -> {
                    // Current task: count up from the start of the current run.
                    v.setTextViewText(R.id.w_label, taskTitle)
                    v.setTextColor(R.id.w_label, Color.parseColor("#991D1D1F"))
                    v.setViewVisibility(R.id.w_chrono, View.VISIBLE)
                    v.setChronometer(R.id.w_chrono, elapsedNow - (now - taskStart), null, true)
                    v.setChronometerCountDown(R.id.w_chrono, false)
                    v.setViewVisibility(R.id.w_unit, View.GONE)
                    v.setTextViewText(R.id.w_sub, "Started " + timeOf(taskStart) + " · " + p.getInt("left", 0) + " left")
                }
                else -> {
                    v.setTextViewText(R.id.w_label, "Taskie")
                    v.setTextColor(R.id.w_label, Color.parseColor("#991D1D1F"))
                    v.setViewVisibility(R.id.w_chrono, View.GONE)
                    v.setTextViewText(R.id.w_unit, "No task running")
                    v.setViewVisibility(R.id.w_unit, View.VISIBLE)
                    val next = p.getString("nextTitle", "") ?: ""
                    v.setTextViewText(R.id.w_sub, if (next.isNotBlank()) "Next: $next" else if (p.getLong("savedAt", 0L) == 0L) "Open Taskie to load tasks" else "Nothing left for today")
                }
            }
            manager.updateAppWidget(ids, v)
        }
    }
}
