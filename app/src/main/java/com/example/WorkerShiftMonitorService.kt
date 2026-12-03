package com.example

import android.Manifest
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Lightweight, Play-Policy compliant Foreground Service that runs ONLY while a worker is
 * actively clocked into a site shift. Keeps hardware step & motion sensors alive when the
 * screen is locked or the worker switches apps, and shuts itself down cleanly on clock-out.
 */
class WorkerShiftMonitorService : Service() {

    private val mainHandler = Handler(Looper.getMainLooper())
    private var currentWorkerId: String = ""

    private val periodicRefreshRunnable = object : Runnable {
        override fun run() {
            if (!isRunning || currentWorkerId.isEmpty()) return
            runSensorFlushTick(forceTelemetrySync = false)
            mainHandler.postDelayed(this, REFRESH_INTERVAL_MS)
        }
    }

    private fun runSensorFlushTick(forceTelemetrySync: Boolean) {
        var wakeLock: PowerManager.WakeLock? = null
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
            wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "AlOsta:ShiftSensorFlush")?.apply {
                setReferenceCounted(false)
                acquire(4_000L)
            }
        } catch (_: Exception) {
        }
        try {
            WorkerStepTracker.refreshIfPermissionChanged(applicationContext)
            WorkerStepTracker.ensureRegisteredIfTracking(applicationContext)
            WorkerStepTracker.flushHardwareSensor(applicationContext)
            WorkerStepTracker.flushPendingDiskWrite(applicationContext)
            AlOstaLocationManager.ensureShiftTrackingIfActive(applicationContext)
            WorkerGeofenceMonitor.checkLatestLocation(applicationContext)
            WorkerTelemetrySyncManager.syncIfDue(applicationContext, force = forceTelemetrySync)
            AlOstaBackgroundNotifier.triggerImmediateCheckAsync(applicationContext)
            val manager = getSystemService(NotificationManager::class.java)
            manager?.notify(NOTIFICATION_ID, buildShiftNotification())
        } catch (_: Exception) {
        } finally {
            // Release after brief async flush settles if still held
            val wl = wakeLock
            if (wl != null) {
                mainHandler.postDelayed({
                    try {
                        if (wl.isHeld) wl.release()
                    } catch (_: Exception) {
                    }
                }, 1_200L)
            }
        }
    }

    private fun buildDozeTickPendingIntent(): PendingIntent {
        val intent = Intent(applicationContext, WorkerShiftMonitorService::class.java).apply {
            action = ACTION_PERIODIC_TICK
            putExtra(EXTRA_WORKER_ID, currentWorkerId)
        }
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            PendingIntent.getForegroundService(applicationContext, DOZE_ALARM_REQ_CODE, intent, flags)
        } else {
            PendingIntent.getService(applicationContext, DOZE_ALARM_REQ_CODE, intent, flags)
        }
    }

    private fun scheduleNextDozeWakeTick() {
        if (!isRunning || currentWorkerId.isEmpty()) return
        try {
            val am = getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
            val triggerAt = SystemClock.elapsedRealtime() + DOZE_FLUSH_INTERVAL_MS
            val pi = buildDozeTickPendingIntent()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
            } else {
                am.set(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
            }
        } catch (_: Exception) {
        }
    }

    private fun cancelDozeWakeTick() {
        try {
            val am = getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
            am.cancel(buildDozeTickPendingIntent())
        } catch (_: Exception) {
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        ensureNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action ?: ACTION_START_SHIFT
        if (action == ACTION_STOP_SHIFT) {
            stopShiftService(clearPersistedConfigs = true)
            return START_NOT_STICKY
        }

        // Recover workerId from persisted shift storage when Android restarts a START_STICKY service with intent == null
        var workerId = intent?.getStringExtra(EXTRA_WORKER_ID).orEmpty().trim()
        if (workerId.isEmpty()) {
            workerId = WorkerStepTracker.restoreActiveShiftIfNeeded(applicationContext)
                .ifEmpty { WorkerTelemetrySyncManager.getActiveShiftWorkerId(applicationContext) }
        }
        if (workerId.isEmpty()) {
            stopShiftService(clearPersistedConfigs = false)
            return START_NOT_STICKY
        }

        currentWorkerId = workerId
        isRunning = true

        try {
            val notification = buildShiftNotification()
            val fgsType = resolveAllowedForegroundServiceType()
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, fgsType)
        } catch (_: Exception) {
            // If OEM restrictions block FGS launch from background, degrade gracefully without crashing
            isRunning = false
            stopSelf()
            return START_NOT_STICKY
        }

        runSensorFlushTick(forceTelemetrySync = (action == ACTION_PERIODIC_TICK))
        scheduleNextDozeWakeTick()
        mainHandler.removeCallbacks(periodicRefreshRunnable)
        mainHandler.postDelayed(periodicRefreshRunnable, REFRESH_INTERVAL_MS)
        return START_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // Worker swiped the app away from Recents during an active shift:
        // flush hardware steps immediately, sync to Firestore, and arm JobScheduler safety net.
        try {
            if (isRunning && currentWorkerId.isNotEmpty()) {
                WorkerStepTracker.flushHardwareSensor(applicationContext)
                WorkerStepTracker.flushPendingDiskWrite(applicationContext)
                WorkerTelemetrySyncManager.syncIfDue(applicationContext, force = true)
                AlOstaBackgroundNotifier.scheduleQuickRecheck(applicationContext)
            }
        } catch (_: Exception) {
        }
        super.onTaskRemoved(rootIntent)
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        // Android 15+ compliance: stop cleanly if a dataSync FGS ever reaches its system time limit
        stopShiftService(clearPersistedConfigs = false)
    }

    override fun onDestroy() {
        isRunning = false
        cancelDozeWakeTick()
        mainHandler.removeCallbacks(periodicRefreshRunnable)
        WorkerStepTracker.flushPendingDiskWrite(applicationContext)
        if (WorkerTelemetrySyncManager.hasActiveShiftForToday(applicationContext)) {
            AlOstaBackgroundNotifier.scheduleQuickRecheck(applicationContext)
        }
        super.onDestroy()
    }

    private fun stopShiftService(clearPersistedConfigs: Boolean = true) {
        isRunning = false
        cancelDozeWakeTick()
        currentWorkerId = ""
        mainHandler.removeCallbacks(periodicRefreshRunnable)
        WorkerStepTracker.flushPendingDiskWrite(applicationContext)
        if (clearPersistedConfigs) {
            WorkerTelemetrySyncManager.clearConfig(applicationContext)
            WorkerGeofenceMonitor.clearConfig(applicationContext)
        }
        AlOstaLocationManager.setShiftTracking(applicationContext, false)
        try {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        } catch (_: Exception) {
        }
        stopSelf()
    }

    private fun resolveAllowedForegroundServiceType(): Int {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            return 0
        }
        var combinedType = 0
        val hasActivityRecognition =
            ContextCompat.checkSelfPermission(this, Manifest.permission.ACTIVITY_RECOGNITION) ==
                PackageManager.PERMISSION_GRANTED
        if (hasActivityRecognition) {
            combinedType = combinedType or ServiceInfo.FOREGROUND_SERVICE_TYPE_HEALTH
        }
        val hasFine =
            ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) ==
                PackageManager.PERMISSION_GRANTED
        val hasCoarse =
            ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION) ==
                PackageManager.PERMISSION_GRANTED
        if (hasFine || hasCoarse) {
            combinedType = combinedType or ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
        }
        return if (combinedType != 0) combinedType else ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                getString(R.string.shift_monitor_channel_name),
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = getString(R.string.shift_monitor_channel_desc)
                setShowBadge(false)
                enableVibration(false)
                setSound(null, null)
            }
            val manager = getSystemService(NotificationManager::class.java)
            manager?.createNotificationChannel(channel)
        }
    }

    private fun buildShiftNotification(): Notification {
        val summary = WorkerStepTracker.getLiveNotificationSummary(applicationContext, currentWorkerId)
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        val pendingIntent = PendingIntent.getActivity(this, 1002, openIntent, pendingFlags)

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(getString(R.string.shift_monitor_title))
            .setContentText(summary)
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(pendingIntent)
            .build()
    }

    companion object {
        private const val CHANNEL_ID = "al_osta_shift_monitor"
        private const val NOTIFICATION_ID = 4102
        private const val DOZE_ALARM_REQ_CODE = 4103
        private const val REFRESH_INTERVAL_MS = 30_000L
        private const val DOZE_FLUSH_INTERVAL_MS = 3L * 60_000L
        const val ACTION_START_SHIFT = "com.example.action.START_SHIFT_MONITOR"
        const val ACTION_STOP_SHIFT = "com.example.action.STOP_SHIFT_MONITOR"
        const val ACTION_PERIODIC_TICK = "com.example.action.SHIFT_DOZE_TICK"
        const val EXTRA_WORKER_ID = "extra_worker_id"

        @Volatile
        var isRunning: Boolean = false
            private set

        fun restoreIfShiftActive(context: Context) {
            val appCtx = context.applicationContext
            val workerId = WorkerStepTracker.restoreActiveShiftIfNeeded(appCtx)
                .ifEmpty { WorkerTelemetrySyncManager.getActiveShiftWorkerId(appCtx) }
            if (workerId.isNotEmpty() && !isRunning) {
                startForWorker(appCtx, workerId)
            }
        }

        fun startForWorker(context: Context, workerId: String) {
            val cleanId = workerId.trim()
            if (cleanId.isEmpty()) return
            try {
                val appCtx = context.applicationContext
                val intent = Intent(appCtx, WorkerShiftMonitorService::class.java).apply {
                    action = ACTION_START_SHIFT
                    putExtra(EXTRA_WORKER_ID, cleanId)
                }
                ContextCompat.startForegroundService(appCtx, intent)
            } catch (_: Exception) {
                // Fallback gracefully: sensors still remain active in-process while app is foreground
            }
        }

        fun stop(context: Context) {
            try {
                val appCtx = context.applicationContext
                if (!isRunning) return
                val intent = Intent(appCtx, WorkerShiftMonitorService::class.java).apply {
                    action = ACTION_STOP_SHIFT
                }
                appCtx.startService(intent)
            } catch (_: Exception) {
                isRunning = false
            }
        }
    }
}
