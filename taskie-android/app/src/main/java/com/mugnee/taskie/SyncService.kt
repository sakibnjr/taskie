package com.mugnee.taskie

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * Live sync: keeps the app's data, the home screen widget and a quiet notification up to date
 * without any taps. While the screen is on it reads Mugnee 360 every minute, and right away when
 * the phone is unlocked. While the screen is off it does nothing (no battery use).
 * Android needs a visible notification for this; it shows the live lunch countdown or task timer.
 */
class SyncService : Service() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val wake = Channel<Unit>(Channel.CONFLATED)
    private var loop: Job? = null

    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) {
            if (i.action == Intent.ACTION_SCREEN_ON || i.action == Intent.ACTION_USER_PRESENT) wake.trySend(Unit)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createChannel(this)
        val n = buildNotification(this)
        if (Build.VERSION.SDK_INT >= 34) startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        else startForeground(NOTIF_ID, n)
        registerReceiver(screenReceiver, IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_USER_PRESENT)
        })
        loop = scope.launch {
            val power = getSystemService(PowerManager::class.java)
            while (true) {
                if (power.isInteractive) syncOnce()
                // Wait one minute, or less when the screen turns on / the phone is unlocked.
                withTimeoutOrNull(60_000) { wake.receive() }
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        wake.trySend(Unit) // (re)started: sync now
        return START_STICKY
    }

    private suspend fun syncOnce() {
        try {
            withTimeout(20_000) {
                val today = MugneeApi.loadToday()
                val lunch = try { MugneeApi.loadLunch() } catch (e: NotLoggedIn) { throw e } catch (e: Exception) { null }
                TaskieWidget.save(this@SyncService, today, lunch)
                getSystemService(NotificationManager::class.java).notify(NOTIF_ID, buildNotification(this@SyncService))
            }
        } catch (e: NotLoggedIn) {
            stopSelf()
        } catch (e: Throwable) {
            // offline or slow: the widget and notification keep counting from the saved data
        }
    }

    override fun onDestroy() {
        try { unregisterReceiver(screenReceiver) } catch (e: Exception) {}
        loop?.cancel()
        scope.cancel()
        super.onDestroy()
    }

    companion object {
        private const val CHANNEL = "taskie_live"
        private const val NOTIF_ID = 7
        private const val PREFS = "taskie_settings"
        private val TIME = DateTimeFormatter.ofPattern("h:mm a", Locale.ENGLISH)
        private fun timeOf(ms: Long) = Instant.ofEpochMilli(ms).atZone(ZoneId.systemDefault()).format(TIME)

        fun isEnabled(c: Context) = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean("live", true)
        fun setEnabled(c: Context, on: Boolean) = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean("live", on).apply()

        fun start(c: Context) {
            if (!isEnabled(c)) return
            try { c.startForegroundService(Intent(c, SyncService::class.java)) } catch (e: Exception) {}
        }

        fun stop(c: Context) { c.stopService(Intent(c, SyncService::class.java)) }

        private fun createChannel(c: Context) {
            val ch = NotificationChannel(CHANNEL, "Live timer", NotificationManager.IMPORTANCE_LOW).apply {
                description = "Lunch countdown and current task timer, kept in sync with Mugnee 360"
                setShowBadge(false)
            }
            c.getSystemService(NotificationManager::class.java).createNotificationChannel(ch)
        }

        /** The notification mirrors the widget: lunch countdown, else task timer, else next task. */
        fun buildNotification(c: Context): Notification {
            val p = c.getSharedPreferences("taskie_widget", Context.MODE_PRIVATE)
            val now = System.currentTimeMillis()
            val open = PendingIntent.getActivity(c, 0, Intent(c, MainActivity::class.java), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            val b = Notification.Builder(c, CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_taskie)
                .setColor(0xFFD7263D.toInt())
                .setContentIntent(open)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(true)
                .setCategory(Notification.CATEGORY_STOPWATCH)

            val backBy = p.getLong("lunchBackBy", 0L)
            val taskStart = p.getLong("taskStart", 0L)
            val task = p.getString("taskTitle", "") ?: ""
            when {
                p.getBoolean("lunchRunning", false) && backBy > 0 -> b
                    .setContentTitle(if (backBy > now) "Lunch break" else "Lunch break is over")
                    .setContentText(p.getLong("lunchStart", 0L).let { if (it > 0) "Started " + timeOf(it) + " · " else "" } + p.getInt("lunchAllowed", 45) + " min break")
                    .setUsesChronometer(true).setChronometerCountDown(true).setWhen(backBy)
                task.isNotBlank() && taskStart > 0 -> b
                    .setContentTitle(task)
                    .setContentText("Started " + timeOf(taskStart) + " · " + p.getInt("left", 0) + " left")
                    .setUsesChronometer(true).setChronometerCountDown(false).setWhen(taskStart)
                else -> b
                    .setContentTitle("No task running")
                    .setContentText((p.getString("nextTitle", "") ?: "").let { if (it.isNotBlank()) "Next: $it" else "Taskie is in sync with Mugnee 360" })
                    .setShowWhen(false)
            }
            return b.build()
        }
    }
}

/** Starts live sync again after the phone restarts. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(c: Context, i: Intent) {
        if (i.action == Intent.ACTION_BOOT_COMPLETED || i.action == Intent.ACTION_MY_PACKAGE_REPLACED) SyncService.start(c)
    }
}
