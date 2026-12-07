package com.mugnee.taskie

import android.webkit.CookieManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

/** One work item from Mugnee 360, already simplified for the app. */
data class Task(
    val id: String,
    val title: String,
    val status: String,          // in-progress, paused, todo, blocked, done
    val priority: String,
    val startedAt: Long?,        // first start
    val sessionStart: Long?,     // start of the current run (after a resume)
    val doneAt: Long?,
    val reason: String?,
)

/** Today's lunch break (GET/POST /api/hr/lunch on Mugnee 360). */
data class Lunch(
    val linked: Boolean,          // false: the lunch feature is off for this account
    val startedAt: Long?,
    val endedAt: Long?,
    val allowedMinutes: Int,
) {
    val running get() = startedAt != null && endedAt == null
    val backBy get() = startedAt?.let { it + allowedMinutes * 60_000L }
}

/** Everything the home screen shows. */
data class Today(
    val name: String?,
    val running: List<Task>,
    val paused: List<Task>,
    val pending: List<Task>,
    val blocked: List<Task>,
    val done: List<Task>,
    val loadedAt: Long,
) {
    val total get() = running.size + paused.size + pending.size + blocked.size + done.size
    val percentDone get() = if (total == 0) 0 else Math.round(done.size * 100f / total)
}

class NotLoggedIn : Exception("Not logged in")

/**
 * Reads the same data the Taskie extension uses: /api/work and /api/me on 360.mugnee.com.
 * The session cookie comes from the in-app login (WebView), so no password is stored by the app.
 */
object MugneeApi {
    const val BASE = "https://360.mugnee.com"

    private fun cookie(): String = CookieManager.getInstance().getCookie(BASE) ?: ""

    private suspend fun get(path: String): String = request(path, null)

    /** GET when body is null, otherwise POST JSON (with the site's CSRF header). */
    private suspend fun request(path: String, body: String?, csrf: String? = null): String = withContext(Dispatchers.IO) {
        val c = URL(BASE + path).openConnection() as HttpURLConnection
        try {
            c.connectTimeout = 8_000
            c.readTimeout = 12_000
            c.instanceFollowRedirects = false
            c.setRequestProperty("Cookie", cookie())
            c.setRequestProperty("Accept", "application/json")
            if (body != null) {
                c.requestMethod = "POST"
                c.doOutput = true
                c.setRequestProperty("Content-Type", "application/json")
                if (!csrf.isNullOrBlank()) c.setRequestProperty("X-Mugnee-Csrf", csrf)
                c.outputStream.use { it.write(body.toByteArray()) }
            }
            val code = c.responseCode
            if (code == 401 || code in 300..399) throw NotLoggedIn()
            val text = (if (code in 200..299) c.inputStream else c.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
            if (code !in 200..299) {
                val msg = try { JSONObject(text).optString("message") } catch (e: Exception) { "" }
                if (code == 403 && body == null) throw NotLoggedIn()
                throw Exception(msg.ifBlank { "Mugnee 360 answered $code" })
            }
            if (text.trimStart().startsWith("<")) throw NotLoggedIn() // got the login page, not JSON
            text
        } finally {
            c.disconnect()
        }
    }

    suspend fun isLoggedIn(): Boolean = try {
        get("/api/me"); true
    } catch (e: Exception) {
        false
    }

    fun logout() {
        CookieManager.getInstance().removeAllCookies(null)
        CookieManager.getInstance().flush()
    }

    // ---------- parsing ----------

    private fun parse(text: String): Any = text.trim().let { if (it.startsWith("[")) JSONArray(it) else JSONObject(it) }

    /** All objects that look like work items (id + title + status), at any depth. */
    private fun collectItems(node: Any?, out: MutableList<JSONObject>) {
        when (node) {
            is JSONArray -> for (i in 0 until node.length()) collectItems(node.opt(i), out)
            is JSONObject -> {
                if (node.has("id") && node.optString("title").isNotBlank() && node.has("status")) out.add(node)
                else node.keys().forEach { collectItems(node.opt(it), out) }
            }
        }
    }

    private fun collectStrings(node: Any?, out: MutableSet<String>) {
        when (node) {
            is JSONArray -> for (i in 0 until node.length()) collectStrings(node.opt(i), out)
            is JSONObject -> node.keys().forEach { collectStrings(node.opt(it), out) }
            is String -> out.add(node)
        }
    }

    private fun nameFrom(me: Any?): String? {
        val spots = mutableListOf<JSONObject>()
        if (me is JSONObject) {
            spots.add(me)
            listOf("user", "employee", "profile", "data").forEach { k -> me.optJSONObject(k)?.let { spots.add(it) } }
        }
        for (o in spots) for (k in listOf("fullName", "employeeName", "displayName", "name")) {
            val v = o.optString(k)
            if (v.isNotBlank() && v != "null") return v.trim()
        }
        return null
    }

    private fun time(o: JSONObject, key: String): Long? {
        val s = o.optString(key)
        if (s.isBlank() || s == "null") return null
        return try { Instant.parse(s).toEpochMilli() } catch (e: Exception) { null }
    }

    /** Same status words as the extension's content.js. */
    private fun normStatus(s: String): String {
        val v = s.lowercase().replace(Regex("[\\s_]+"), "-")
        return when {
            v.matches(Regex("in-progress|working|started|doing|active|running")) -> "in-progress"
            v.matches(Regex("paused|pause|on-pause")) -> "paused"
            v.matches(Regex("todo|to-do|pending|open|new|planned|not-started|carry-forward|carried")) -> "todo"
            v.matches(Regex("done|completed|complete|finished|closed")) -> "done"
            v.matches(Regex("blocked|on-hold|hold|waiting")) -> "blocked"
            v.matches(Regex("cancelled|canceled|cancel|dropped|removed")) -> "cancelled"
            else -> v
        }
    }

    // ---------- lunch ----------

    private fun parseLunch(text: String): Lunch {
        val root = JSONObject(text)
        val o = root.optJSONObject("lunch") ?: root
        return Lunch(
            linked = o.optBoolean("linked", true),
            startedAt = time(o, "startedAt"),
            endedAt = time(o, "endedAt"),
            allowedMinutes = o.optInt("allowedMinutes", 45).takeIf { it > 0 } ?: 45,
        )
    }

    suspend fun loadLunch(): Lunch = parseLunch(get("/api/hr/lunch"))

    /** event = "start" or "end", exactly like the dashboard's Start lunch / Back from lunch buttons. */
    suspend fun lunchEvent(event: String): Lunch {
        val token = try { JSONObject(get("/api/auth/status")).optString("csrfToken") } catch (e: NotLoggedIn) { throw e } catch (e: Exception) { "" }
        val body = JSONObject().put("operationId", java.util.UUID.randomUUID().toString()).put("event", event).toString()
        return parseLunch(request("/api/hr/lunch", body, token))
    }

    suspend fun loadToday(): Today {
        val items = mutableListOf<JSONObject>()
        collectItems(parse(get("/api/work")), items)

        // "Me" = the employeeId that also appears in /api/me (else the most common one).
        val me = try { parse(get("/api/me")) } catch (e: NotLoggedIn) { throw e } catch (e: Exception) { null }
        val meStrings = mutableSetOf<String>().also { collectStrings(me, it) }
        val ids = items.map { it.optString("employeeId") }.filter { it.isNotBlank() && it != "null" }
        val myId = ids.distinct().let { all ->
            if (all.size <= 1) all.firstOrNull()
            else all.firstOrNull { it in meStrings } ?: ids.groupingBy { it }.eachCount().maxByOrNull { it.value }?.key
        }

        val zone = ZoneId.systemDefault()
        val today = LocalDate.now(zone)
        val tasks = mutableListOf<Task>()
        var employeeName: String? = null
        for (o in items) {
            val emp = o.optString("employeeId")
            if (myId != null && emp.isNotBlank() && emp != "null" && emp != myId) continue
            val status = normStatus(o.optString("status"))
            val due = o.optString("dueDate").take(10)
            val doneAt = time(o, "doneAt")
            val keep = when (status) {
                "in-progress", "paused", "blocked" -> true
                "todo" -> due.isBlank() || due == "null" || due <= today.toString()
                "done" -> if (doneAt != null) Instant.ofEpochMilli(doneAt).atZone(zone).toLocalDate() == today else due == today.toString()
                else -> false
            }
            if (!keep) continue
            if (employeeName == null) o.optString("employeeName").takeIf { it.isNotBlank() && it != "null" }?.let { employeeName = it }
            val started = time(o, "startedAt")
            val session = time(o, "resumedAt") ?: started ?: time(o, "updatedAt")
            tasks.add(
                Task(
                    id = o.optString("id"),
                    title = o.optString("title").trim(),
                    status = status,
                    priority = o.optString("priority").let { if (it.isBlank() || it == "null") "" else it.replaceFirstChar { c -> c.uppercase() } },
                    startedAt = started ?: session,
                    sessionStart = session,
                    doneAt = doneAt,
                    reason = o.optString("blockedReason").takeIf { it.isNotBlank() && it != "null" },
                )
            )
        }
        return Today(
            name = employeeName ?: nameFrom(me),
            running = tasks.filter { it.status == "in-progress" }.sortedByDescending { it.sessionStart ?: 0 },
            paused = tasks.filter { it.status == "paused" },
            pending = tasks.filter { it.status == "todo" },
            blocked = tasks.filter { it.status == "blocked" },
            done = tasks.filter { it.status == "done" }.sortedByDescending { it.doneAt ?: 0 },
            loadedAt = System.currentTimeMillis(),
        )
    }
}
