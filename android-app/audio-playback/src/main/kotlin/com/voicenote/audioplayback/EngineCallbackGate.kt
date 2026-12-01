package com.voicenote.audioplayback

import java.util.concurrent.atomic.AtomicLong

/**
 * Coordinates command generations between caller threads and the player Looper thread so
 * queued callbacks from superseded or stopped loads are dropped before mutating state.
 */
internal class EngineCallbackGate {
    private val commandGeneration = AtomicLong(0L)

    @Volatile
    private var activeLooperGeneration: Long = NO_ACTIVE_GENERATION

    fun nextCommandGeneration(): Long = commandGeneration.incrementAndGet()

    fun currentCommandGeneration(): Long = commandGeneration.get()

    fun isCurrentCommand(generation: Long): Boolean = commandGeneration.get() == generation

    @Synchronized
    fun activateLooperGeneration(generation: Long): Boolean {
        if (commandGeneration.get() != generation) {
            return false
        }
        activeLooperGeneration = generation
        return true
    }

    @Synchronized
    fun deactivateLooperGeneration(generation: Long): Boolean {
        if (commandGeneration.get() != generation) {
            return false
        }
        activeLooperGeneration = NO_ACTIVE_GENERATION
        return true
    }

    @Synchronized
    fun deactivateAll(): Long {
        val generation = commandGeneration.incrementAndGet()
        activeLooperGeneration = NO_ACTIVE_GENERATION
        return generation
    }

    @Synchronized
    fun shouldDeliverCallback(): Boolean {
        val active = activeLooperGeneration
        return active != NO_ACTIVE_GENERATION && active == commandGeneration.get()
    }

    companion object {
        const val NO_ACTIVE_GENERATION = -1L
    }
}
