# Taskie

A small task buddy for **Mugnee 360**: see what is running, what is next and how long each task took, add many tasks at once, and keep an eye on your lunch break.

## Chrome extension (`mugnee-multi-task-extension/`)

- Work tab: progress ring, current task with live timer, Pause / Done, Paused, Up next, Blocked and Done today, read from Mugnee 360 (`/api/work`).
- Plan and Notes (saved only in your browser), Add tasks (many lines at once).
- Toolbar badge, reminders, right-click "Add to Mugnee 360", and an always-on-top floating window.

**Install:** open `chrome://extensions`, turn on Developer mode, click **Load unpacked** and pick the `mugnee-multi-task-extension` folder. Keep a Mugnee 360 tab open.

## Android app (`taskie-android/`)

Native Kotlin + Jetpack Compose. Log in once with your Mugnee 360 account inside the app.

- Today's tasks with a live timer, Paused, Up next, Blocked and Done today.
- Lunch break: Start lunch / Back from lunch, a countdown from your start time, and two notifications (10 minutes left, and over) that also arrive offline.
- Home screen widget and a quiet live notification that count down lunch or count up the current task, even offline.
- Live sync every minute while the screen is on, and right after unlocking.

**Install the ready app:** copy [`taskie-android/Taskie.apk`](taskie-android/Taskie.apk) to the phone and open it.

**Build it yourself:** open `taskie-android` in Android Studio and press Run, or run `./gradlew assembleDebug` (JDK 17+, Android SDK 37). The APK is written to `app/build/outputs/apk/debug/app-debug.apk`.
