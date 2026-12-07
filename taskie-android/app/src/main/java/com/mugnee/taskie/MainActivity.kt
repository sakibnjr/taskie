package com.mugnee.taskie

import android.annotation.SuppressLint
import android.graphics.Bitmap
import android.os.Bundle
import android.webkit.CookieManager
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

// Taskie palette (same as the Chrome extension): 60% neutral, 30% ink, 10% red.
private val Bg = Color(0xFFF6F6F7)
private val Surface = Color.White
private val Ink = Color(0xFF1D1D1F)
private val Muted = Color(0x991D1D1F)
private val Faint = Color(0x611D1D1F)
private val Line = Color(0x0F111111)
private val Fill = Color(0xFFF4F4F5)
private val Red = Color(0xFFD7263D)
private val Green = Color(0xFF0F9D58)
private val Amber = Color(0xFFB45309)

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        CookieManager.getInstance().setAcceptCookie(true)
        LunchAlarms.createChannel(this)
        setContent {
            MaterialTheme(colorScheme = lightColorScheme(primary = Red, background = Bg, surface = Surface)) {
                TaskieApp()
            }
        }
    }
}

private enum class Screen { Checking, Login, Home }

@Composable
private fun TaskieApp() {
    val context = LocalContext.current
    var screen by remember { mutableStateOf(Screen.Checking) }
    LaunchedEffect(Unit) { screen = if (MugneeApi.isLoggedIn()) Screen.Home else Screen.Login }
    Box(Modifier.fillMaxSize().background(Bg)) {
        when (screen) {
            Screen.Checking -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator(color = Red) }
            Screen.Login -> LoginScreen(onLoggedIn = { screen = Screen.Home })
            Screen.Home -> HomeScreen(onLogout = {
                SyncService.stop(context)
                MugneeApi.logout()
                screen = Screen.Login
            })
        }
    }
}

// ---------------- Login: Mugnee 360's own login page inside the app ----------------

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun LoginScreen(onLoggedIn: () -> Unit) {
    val scope = rememberCoroutineScope()
    var loading by remember { mutableStateOf(true) }
    // Mugnee 360 signs in without a full page load, so also check the session every 2 s.
    LaunchedEffect(Unit) {
        while (true) {
            delay(2000)
            CookieManager.getInstance().flush()
            if (MugneeApi.isLoggedIn()) { onLoggedIn(); break }
        }
    }
    Column(Modifier.fillMaxSize().systemBarsPadding()) {
        Column(Modifier.fillMaxWidth().padding(20.dp, 16.dp, 20.dp, 12.dp)) {
            Text("Log in to Mugnee 360", color = Ink, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
            Text("Taskie shows your tasks after you log in once. Your password stays with Mugnee 360.", color = Muted, fontSize = 13.sp)
        }
        if (loading) LinearProgressIndicator(Modifier.fillMaxWidth(), color = Red, trackColor = Fill)
        AndroidView(
            modifier = Modifier.fillMaxSize(),
            factory = { ctx ->
                WebView(ctx).apply {
                    settings.javaScriptEnabled = true
                    settings.domStorageEnabled = true
                    CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
                    webViewClient = object : WebViewClient() {
                        override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) { loading = true }
                        override fun onPageFinished(view: WebView?, url: String?) {
                            loading = false
                            CookieManager.getInstance().flush()
                            // After each page, check whether the session now works.
                            scope.launch { if (MugneeApi.isLoggedIn()) onLoggedIn() }
                        }
                    }
                    loadUrl(MugneeApi.BASE)
                }
            },
        )
    }
}

// ---------------- Home ----------------

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun HomeScreen(onLogout: () -> Unit) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    var data by remember { mutableStateOf<Today?>(null) }
    var lunch by remember { mutableStateOf<Lunch?>(null) }
    var lunchBusy by remember { mutableStateOf(false) }
    var lunchError by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var refreshing by remember { mutableStateOf(false) }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }

    suspend fun load() {
        try {
            data = MugneeApi.loadToday()
            lunch = try { MugneeApi.loadLunch() } catch (e: NotLoggedIn) { throw e } catch (e: Exception) { lunch }
            error = null
            TaskieWidget.save(context, data, lunch)
        } catch (e: NotLoggedIn) {
            onLogout()
        } catch (e: Exception) {
            error = "Could not load tasks: " + (e.message ?: "network error")
        }
    }

    // Live sync in the background (widget + notification), after the notification permission.
    val notifPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { SyncService.start(context) }
    LaunchedEffect(Unit) {
        if (android.os.Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED
        ) notifPermission.launch(android.Manifest.permission.POST_NOTIFICATIONS)
        else SyncService.start(context)
    }

    // Live clock for timers, and a refresh every 30 seconds while the app is open.
    LaunchedEffect(Unit) { while (true) { now = System.currentTimeMillis(); delay(1000) } }
    LaunchedEffect(Unit) { while (true) { load(); delay(30_000) } }

    PullToRefreshBox(
        isRefreshing = refreshing,
        onRefresh = { scope.launch { refreshing = true; load(); refreshing = false } },
        modifier = Modifier.fillMaxSize(),
    ) {
        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = WindowInsets.systemBars.asPaddingValues().let {
                PaddingValues(start = 16.dp, end = 16.dp, top = it.calculateTopPadding() + 12.dp, bottom = it.calculateBottomPadding() + 24.dp)
            },
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item { TopBar(data?.name, onLogout) }
            val d = data
            if (d == null) {
                item {
                    Box(Modifier.fillMaxWidth().padding(top = 40.dp), contentAlignment = Alignment.Center) {
                        if (error != null) Text(error!!, color = Red, fontSize = 14.sp) else CircularProgressIndicator(color = Red)
                    }
                }
                return@LazyColumn
            }
            item { Overview(d) }
            lunch?.takeIf { it.linked }?.let { l ->
                item {
                    LunchCard(l, now, lunchBusy, lunchError) { event ->
                        scope.launch {
                            lunchBusy = true
                            try {
                                lunch = MugneeApi.lunchEvent(event)
                                lunchError = null
                                TaskieWidget.save(context, data, lunch)
                            } catch (e: NotLoggedIn) {
                                onLogout()
                            } catch (e: Exception) {
                                lunchError = e.message ?: "Not saved. Try again."
                            } finally {
                                lunchBusy = false
                            }
                        }
                    }
                }
            }

            item { SectionHead(if (d.running.size > 1) "Current tasks" else "Current task", null) }
            if (d.running.isEmpty()) item { EmptyCard(if (d.paused.isNotEmpty()) "Nothing running. A paused task is waiting." else "Nothing running right now.") }
            else item { CurrentCard(d.running, now) }

            if (d.paused.isNotEmpty()) {
                item { SectionHead("Paused", d.paused.size.toString()) }
                items(d.paused, key = { "p" + it.id }) { TaskRow(it, sub = listOf("Paused", it.priority).filter(String::isNotBlank).joinToString(" · "), subColor = Amber) }
            }

            item { SectionHead("Up next", if (d.pending.isEmpty()) null else "${d.pending.size} left") }
            if (d.pending.isEmpty()) item { EmptyCard("No tasks left for today. Great work!") }
            else items(d.pending, key = { "t" + it.id }) { TaskRow(it, sub = it.priority) }

            if (d.blocked.isNotEmpty()) {
                item { SectionHead("Blocked", d.blocked.size.toString()) }
                items(d.blocked, key = { "b" + it.id }) { TaskRow(it, sub = it.reason?.let { r -> "Reason: $r" } ?: "Blocked", subColor = Red) }
            }

            if (d.done.isNotEmpty()) {
                item { SectionHead("Done today", d.done.size.toString()) }
                items(d.done, key = { "d" + it.id }) { DoneRow(it) }
            }

            item {
                Text(
                    (error ?: "Synced with Mugnee 360 " + ago(d.loadedAt, now)) + " · pull down to refresh",
                    color = if (error != null) Red else Faint, fontSize = 11.sp,
                    modifier = Modifier.fillMaxWidth().padding(top = 4.dp), textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                )
            }
        }
    }
}

@Composable
private fun TopBar(fullName: String?, onLogout: () -> Unit) {
    var menu by remember { mutableStateOf(false) }
    val hour = LocalTime.now().hour
    val greet = when (hour) { in 5..11 -> "Good morning"; in 12..13 -> "Good noon"; in 14..16 -> "Good afternoon"; else -> "Good evening" }
    val last = fullName?.trim()?.split(Regex("\\s+"))?.lastOrNull()
    SoftCard {
        Row(Modifier.padding(start = 12.dp, top = 12.dp, bottom = 12.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(42.dp).clip(CircleShape).background(Fill), contentAlignment = Alignment.Center) {
                Text(initials(fullName), color = Ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
            }
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text(if (last != null) "$greet, $last" else greet, color = Ink, fontSize = 17.sp, fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis, lineHeight = 21.sp)
                Row(Modifier.padding(top = 2.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(LocalDate.now().format(DateTimeFormatter.ofPattern("EEE, MMM d", Locale.ENGLISH)), color = Muted, fontSize = 12.sp, maxLines = 1, softWrap = false)
                    Text("  ·  ", color = Faint, fontSize = 12.sp, maxLines = 1, softWrap = false)
                    Box(Modifier.size(7.dp).clip(CircleShape).background(Green))
                    Text(" Connected", color = Green, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, softWrap = false)
                }
            }
            Box {
                Text("⋮", color = Muted, fontSize = 22.sp, modifier = Modifier.clip(CircleShape).clickable { menu = true }.padding(horizontal = 12.dp, vertical = 4.dp))
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    DropdownMenuItem(text = { Text("Log out") }, onClick = { menu = false; onLogout() })
                }
            }
        }
    }
}

// ---------------- Lunch break (same data and buttons as the dashboard) ----------------

@Composable
private fun LunchCard(l: Lunch, now: Long, busy: Boolean, error: String?, onEvent: (String) -> Unit) {
    SoftCard {
        Column(Modifier.padding(16.dp, 14.dp)) {
            when {
                l.running -> {
                    val back = l.backBy ?: now
                    val left = back - now
                    val over = left < 0
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Box(Modifier.size(8.dp).clip(CircleShape).background(Red))
                        Text("  On lunch break", color = Red, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                    }
                    Row(Modifier.padding(top = 6.dp), verticalAlignment = Alignment.Bottom) {
                        Text((if (over) "+" else "") + mmss(kotlin.math.abs(left)), color = if (over) Red else Ink, fontSize = 30.sp, fontWeight = FontWeight.Bold)
                        Text(if (over) "  over" else "  left", color = Muted, fontSize = 14.sp, modifier = Modifier.padding(bottom = 5.dp))
                    }
                    Text("Started " + timeOf(l.startedAt ?: now) + " · " + l.allowedMinutes + " min break", color = Faint, fontSize = 12.sp)
                    Button(
                        onClick = { onEvent("end") }, enabled = !busy,
                        modifier = Modifier.fillMaxWidth().padding(top = 12.dp).height(46.dp),
                        shape = RoundedCornerShape(14.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = Ink, contentColor = Color.White),
                    ) { Text(if (busy) "Saving..." else "Back from lunch", fontWeight = FontWeight.SemiBold) }
                }
                l.startedAt != null && l.endedAt != null -> {
                    val mins = Math.round((l.endedAt - l.startedAt) / 60_000f)
                    val over = mins - l.allowedMinutes
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("Lunch today", color = Ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                        Text("$mins min" + if (over > 0) " · $over over" else "", color = if (over > 0) Red else Green, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                    }
                    Text(timeOf(l.startedAt) + " → " + timeOf(l.endedAt), color = Faint, fontSize = 12.sp, modifier = Modifier.padding(top = 2.dp))
                }
                else -> {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text("Lunch break", color = Ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                            Text("${l.allowedMinutes} min break", color = Faint, fontSize = 12.sp, maxLines = 1)
                        }
                        Button(
                            onClick = { onEvent("start") }, enabled = !busy,
                            shape = RoundedCornerShape(12.dp),
                            colors = ButtonDefaults.buttonColors(containerColor = Red, contentColor = Color.White),
                        ) { Text(if (busy) "Saving..." else "Start lunch", fontWeight = FontWeight.SemiBold) }
                    }
                }
            }
            if (error != null) Text(error, color = Red, fontSize = 12.sp, modifier = Modifier.padding(top = 8.dp))
        }
    }
}

private fun mmss(ms: Long): String {
    val s = ms / 1000
    val h = s / 3600; val m = (s % 3600) / 60; val sec = s % 60
    return if (h > 0) "%d:%02d:%02d".format(h, m, sec) else "%d:%02d".format(m, sec)
}

@Composable
private fun Overview(d: Today) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Box(Modifier.size(132.dp).clip(CircleShape).background(Surface).border(1.dp, Line, CircleShape), contentAlignment = Alignment.Center) {
            Canvas(Modifier.size(112.dp)) {
                val w = 10.dp.toPx()
                val s = Size(size.width - w, size.height - w)
                val o = Offset(w / 2, w / 2)
                drawArc(Color(0xFFF0F0F1), 0f, 360f, false, o, s, style = Stroke(w))
                drawArc(Red, -90f, 360f * d.percentDone / 100f, false, o, s, style = Stroke(w, cap = StrokeCap.Round))
            }
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Row(verticalAlignment = Alignment.Bottom) {
                    Text("${d.percentDone}", color = Ink, fontSize = 30.sp, fontWeight = FontWeight.Bold)
                    Text("%", color = Ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(bottom = 4.dp))
                }
                Text("done", color = Faint, fontSize = 11.sp)
            }
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            StatRow("✓", "Done", d.done.size)
            StatRow("▶", "In progress", d.running.size)
            StatRow("○", "Pending", d.pending.size + d.paused.size)
        }
    }
}

@Composable
private fun StatRow(icon: String, label: String, value: Int) {
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(Surface).border(1.dp, Line, RoundedCornerShape(16.dp)).padding(7.dp, 7.dp, 14.dp, 7.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(32.dp).clip(RoundedCornerShape(10.dp)).background(Fill), contentAlignment = Alignment.Center) { Text(icon, color = Ink, fontSize = 13.sp) }
        Spacer(Modifier.width(10.dp))
        Text(label, color = Muted, fontSize = 13.5.sp, modifier = Modifier.weight(1f))
        Text("$value", color = Ink, fontSize = 17.sp, fontWeight = FontWeight.Bold)
    }
}

@Composable
private fun CurrentCard(running: List<Task>, now: Long) {
    val first = running.first()
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(22.dp)).background(Ink).padding(18.dp, 16.dp)) {
        Text(first.title, color = Color.White, fontSize = 15.5.sp, fontWeight = FontWeight.SemiBold)
        Row(Modifier.padding(top = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(elapsed(first.sessionStart, now), color = Color.White, fontSize = 22.sp, fontWeight = FontWeight.Bold)
            Spacer(Modifier.width(10.dp))
            Text(listOfNotNull(first.startedAt?.let { "Started " + timeOf(it) }, first.priority.ifBlank { null }).joinToString(" · "), color = Color(0xE0FFFFFF), fontSize = 12.5.sp)
        }
        if (running.size > 1) {
            Box(Modifier.fillMaxWidth().padding(vertical = 12.dp).height(1.dp).background(Color(0x1FFFFFFF)))
            running.drop(1).forEach { t ->
                Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(t.title, color = Color(0xD1FFFFFF), fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                    Text(elapsed(t.sessionStart, now), color = Color.White, fontSize = 12.5.sp, fontWeight = FontWeight.Bold)
                }
            }
        }
    }
}

@Composable
private fun TaskRow(t: Task, sub: String, subColor: Color = Muted) {
    SoftCard {
        Column(Modifier.padding(14.dp, 12.dp)) {
            Text(t.title, color = Ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
            if (sub.isNotBlank()) Text(sub, color = subColor, fontSize = 12.sp, modifier = Modifier.padding(top = 2.dp))
        }
    }
}

@Composable
private fun DoneRow(t: Task) {
    SoftCard {
        Row(Modifier.padding(14.dp, 12.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(22.dp).clip(CircleShape).background(Color(0xFFE7F6EE)), contentAlignment = Alignment.Center) {
                Text("✓", color = Green, fontSize = 12.sp, fontWeight = FontWeight.Bold)
            }
            Spacer(Modifier.width(10.dp))
            Column(Modifier.weight(1f)) {
                Text(t.title, color = Muted, fontSize = 13.5.sp, fontWeight = FontWeight.Medium)
                val parts = listOfNotNull(t.startedAt?.let { "Started " + timeOf(it) }, t.doneAt?.let { "Done " + timeOf(it) })
                if (parts.isNotEmpty()) Text(parts.joinToString(" → "), color = Faint, fontSize = 12.sp)
            }
            if (t.startedAt != null && t.doneAt != null && t.doneAt > t.startedAt) {
                Text(duration(t.doneAt - t.startedAt), color = Ink, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
            }
        }
    }
}

@Composable
private fun SectionHead(title: String, right: String?) {
    Row(Modifier.fillMaxWidth().padding(start = 4.dp, end = 4.dp, top = 6.dp), verticalAlignment = Alignment.Bottom) {
        Text(title, color = Ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
        if (right != null) Text(right, color = Faint, fontSize = 12.sp)
    }
}

@Composable
private fun EmptyCard(text: String) {
    SoftCard { Text(text, color = Muted, fontSize = 13.sp, modifier = Modifier.padding(16.dp)) }
}

@Composable
private fun SoftCard(content: @Composable () -> Unit) {
    Box(Modifier.fillMaxWidth().clip(RoundedCornerShape(20.dp)).background(Surface).border(1.dp, Line, RoundedCornerShape(20.dp))) { content() }
}

// ---------------- formatting ----------------

private fun initials(name: String?): String {
    val p = name?.trim()?.split(Regex("\\s+"))?.filter { it.isNotBlank() } ?: return "M"
    if (p.isEmpty()) return "M"
    return (p.first().take(1) + (if (p.size > 1) p.last().take(1) else "")).uppercase()
}

private val TIME = DateTimeFormatter.ofPattern("h:mm a", Locale.ENGLISH)
private fun timeOf(ms: Long): String = Instant.ofEpochMilli(ms).atZone(ZoneId.systemDefault()).format(TIME)

private fun elapsed(start: Long?, now: Long): String {
    if (start == null) return "--:--"
    val s = ((now - start) / 1000).coerceAtLeast(0)
    val h = s / 3600; val m = (s % 3600) / 60; val sec = s % 60
    return if (h > 0) "%d:%02d:%02d".format(h, m, sec) else "%d:%02d".format(m, sec)
}

private fun duration(ms: Long): String {
    val m = ms / 60_000; val h = m / 60
    return if (h > 0) "${h}h %02dm".format(m % 60) else "${m}m"
}

private fun ago(t: Long, now: Long): String {
    val m = (now - t) / 60_000
    return if (m < 1) "just now" else "$m min ago"
}
