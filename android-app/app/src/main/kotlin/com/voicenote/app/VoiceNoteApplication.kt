package com.voicenote.app

import android.app.Application
import com.voicenote.app.di.AppGraph

class VoiceNoteApplication : Application() {

    val appGraph: AppGraph by lazy { AppGraph(this) }

    override fun onCreate() {
        super.onCreate()
        appGraph.warmUpAsync()
    }
}
