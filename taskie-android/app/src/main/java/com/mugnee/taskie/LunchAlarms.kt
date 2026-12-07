package com.mugnee.taskie

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * Offline lunch notifications (plain notifications, not alarms). When lunch starts, two are
 * scheduled on the phone itself: 10 minutes before the limit and when the limit is reached.
 * They arrive without internet.
 * Ending lunch (or lunch not running) cancels them.
 */
object LunchAlarms {
    private const val SOON = 101
    private const val OVER = 102
    const val CHANNEL = "taskie_lunch_notes"

    private fun intent(c: Context, kind: String, code: Int): PendingIntent =
        PendingIntent.getBroadcast(
            c, code,
            Intent(c, LunchAlarmReceiver::class.java).putExtra("kind", kind),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

    fun sync(c: Context, lunch: Lunch) {
        val am = c.getSystemService(AlarmManager::class.java)
        val soon = intent(c, "soon", SOON)
        val over = intent(c, "over", OVER)
        am.cancel(soon)
        am.cancel(over)
        val end = lunch.backBy
        if (!lunch.running || end == null) return
        val now = System.currentTimeMillis()
        fun set(at: Long, pi: PendingIntent) {
            if (at <= now) return
            if (am.canScheduleExactAlarms()) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
            else am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
        }
        set(end - 10 * 60_000L, soon)
        set(end, over)
    }

    fun createChannel(c: Context) {
        val nm = c.getSystemService(NotificationManager::class.java)
        nm.deleteNotificationChannel("taskie_lunch_alerts") // old high-importance channel
        val ch = NotificationChannel(CHANNEL, "Lunch reminders", NotificationManager.IMPORTANCE_DEFAULT).apply {
            description = "A normal notification 10 minutes before your lunch break ends, and when it is over (works offline)"
        }
        nm.createNotificationChannel(ch)
    }
}

class LunchAlarmReceiver : BroadcastReceiver() {
    override fun onReceive(c: Context, i: Intent) {
        val p = c.getSharedPreferences("taskie_widget", Context.MODE_PRIVATE)
        if (!p.getBoolean("lunchRunning", false)) return // already back from lunch
        val start = p.getLong("lunchStart", 0L)
        val allowed = p.getInt("lunchAllowed", 45)
        val started = if (start > 0) Instant.ofEpochMilli(start).atZone(ZoneId.systemDefault())
            .format(DateTimeFormatter.ofPattern("h:mm a", Locale.ENGLISH)) else null
        val soon = i.getStringExtra("kind") == "soon"
        LunchAlarms.createChannel(c)
        val open = PendingIntent.getActivity(c, 0, Intent(c, MainActivity::class.java), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val n = Notification.Builder(c, LunchAlarms.CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_taskie)
            .setColor(0xFFD7263D.toInt())
            .setContentTitle(if (soon) "10 minutes of lunch left" else "Lunch break is over")
            .setContentText(
                (if (started != null) "Started $started · $allowed min break. " else "$allowed min break. ") +
                    if (soon) "Time to wrap up." else "Tap Back from lunch in Taskie."
            )
            .setCategory(Notification.CATEGORY_REMINDER)
            .setContentIntent(open)
            .setAutoCancel(true)
            .build()
        try { c.getSystemService(NotificationManager::class.java).notify(if (soon) 11 else 12, n) } catch (e: SecurityException) {}
    }
}
