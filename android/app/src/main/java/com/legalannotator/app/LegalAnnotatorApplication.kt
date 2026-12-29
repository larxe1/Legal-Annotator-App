package com.legalannotator.app

import android.app.Application
import com.legalannotator.app.updater.AppUpdateManager

class LegalAnnotatorApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        AppUpdateManager.getInstance(this).registerLifecycleCallbacks(this)
    }
}
