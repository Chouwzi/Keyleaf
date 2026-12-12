package com.keyleaf.app

import android.app.Application
import com.keyleaf.app.di.AppGraph

class KeyleafApplication : Application() {

    val appGraph: AppGraph by lazy { AppGraph(this) }

    override fun onCreate() {
        super.onCreate()
        appGraph.warmUpAsync()
    }
}
