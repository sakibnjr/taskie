# Taskie

A small task buddy for your work dashboard: see what is running, what is next and how long each task took, add many tasks at once, and keep an eye on your lunch break.

## Chrome extension

- Work tab: progress ring, current task with live timer, Pause / Done, Paused, Up next, Blocked and Done today.
- Plan and Notes (saved only in your browser), Add tasks (many lines at once).
- Toolbar badge, reminders, right-click "Add as task", and an always-on-top floating window.

**Install:** open `chrome://extensions`, turn on Developer mode, click **Load unpacked** and pick the extension folder (the one with `manifest.json`). Keep the dashboard open in a tab.

## Android app (`taskie-android/`)

Native Kotlin + Jetpack Compose. Log in once with your dashboard account inside the app.

- Today's tasks with a live timer, Paused, Up next, Blocked and Done today.
- Lunch break: Start lunch / Back from lunch, a countdown from your start time, and two notifications (10 minutes left, and over) that also arrive offline.
- Home screen widget and a quiet live notification that count down lunch or count up the current task, even offline.
- Live sync every minute while the screen is on, and right after unlocking.

**Install the ready app:** copy [`taskie-android/Taskie.apk`](taskie-android/Taskie.apk) to the phone and open it.

**Build it yourself:** open `taskie-android` in Android Studio and press Run, or run `./gradlew assembleDebug` (JDK 17+, Android SDK 37). The APK is written to `app/build/outputs/apk/debug/app-debug.apk`.
