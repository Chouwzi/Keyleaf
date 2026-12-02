package com.voicenote.audioplayback

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class EngineCallbackGateTest {

    @Test
    fun initialStateDropsStrayCallbacksBeforeFirstLoad() {
        val gate = EngineCallbackGate()
        assertFalse(gate.shouldDeliverCallback())
    }

    @Test
    fun queuedCallbacksFromFileAAreDroppedWhenStopIsPendingAndStayDroppedAfterStopDrains() {
        val gate = EngineCallbackGate()

        // Load fileA and run its looper setup
        val genA = gate.nextCommandGeneration()
        assertTrue(gate.activateLooperGeneration(genA))
        assertTrue(gate.shouldDeliverCallback())

        // Caller calls stop() off-looper while fileA READY/ENDED/onPlayerError are queued ahead of stop()
        val genStop = gate.nextCommandGeneration()
        assertFalse(gate.shouldDeliverCallback())

        // After stop() runnable executes on looper, callbacks remain dropped
        assertTrue(gate.deactivateLooperGeneration(genStop))
        assertFalse(gate.shouldDeliverCallback())
    }

    @Test
    fun queuedCallbacksFromFileAAreDroppedDuringSwitchToFileBAndFileBCallbacksAreDelivered() {
        val gate = EngineCallbackGate()

        // Load fileA on looper
        val genA = gate.nextCommandGeneration()
        assertTrue(gate.activateLooperGeneration(genA))
        assertTrue(gate.shouldDeliverCallback())

        // Caller switches to fileB off-looper before fileA's queued callbacks drain
        val genB = gate.nextCommandGeneration()
        assertFalse(gate.shouldDeliverCallback())
        assertFalse(gate.isCurrentCommand(genA))

        // fileB runnable executes on looper and activates genB
        assertTrue(gate.activateLooperGeneration(genB))
        assertTrue(gate.shouldDeliverCallback())
    }

    @Test
    fun supersededLoadAndPlayRunnableDoesNotReactivateStaleGeneration() {
        val gate = EngineCallbackGate()

        val genA = gate.nextCommandGeneration()
        assertTrue(gate.activateLooperGeneration(genA))

        val genB = gate.nextCommandGeneration()
        val genC = gate.nextCommandGeneration()

        // Stale runnable for genB runs after genC was already issued
        assertFalse(gate.activateLooperGeneration(genB))
        assertFalse(gate.shouldDeliverCallback())

        // genC runnable activates and delivers callbacks
        assertTrue(gate.activateLooperGeneration(genC))
        assertTrue(gate.shouldDeliverCallback())
    }

    @Test
    fun releaseImmediatelyDropsQueuedCallbacksAndPreventsPendingLoadActivation() {
        val gate = EngineCallbackGate()

        val genA = gate.nextCommandGeneration()
        assertTrue(gate.activateLooperGeneration(genA))
        assertTrue(gate.shouldDeliverCallback())

        val genB = gate.nextCommandGeneration()
        gate.deactivateAll()

        assertFalse(gate.shouldDeliverCallback())
        assertFalse(gate.activateLooperGeneration(genB))
        assertFalse(gate.shouldDeliverCallback())
    }
}
