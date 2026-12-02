package com.voicenote.store.logic

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class FractionalIndexTest {

    @Test
    fun initialAndTailKeysAreStrictlyIncreasingAndNeverEndInZero() {
        val keys = mutableListOf<String>()
        var prev: String? = null
        repeat(150) {
            val next = FractionalIndex.between(prev, null)
            assertNotNull(next)
            assertFalse(next.endsWith('0'), "Key '$next' must never end in '0'")
            if (prev != null) {
                assertTrue(prev < next, "Expected '$prev' < '$next'")
            }
            keys.add(next)
            prev = next
        }
        assertTrue(keys.distinct().size == keys.size)
    }

    @Test
    fun prependHeadProducesStrictlyDecreasingKeysNeverEndingInZero() {
        var right = FractionalIndex.initialKey()
        val keys = mutableListOf(right)
        repeat(60) {
            val left = FractionalIndex.between(null, right)
            assertNotNull(left)
            assertFalse(left.endsWith('0'), "Key '$left' must never end in '0'")
            assertTrue(left < right, "Expected '$left' < '$right'")
            keys.add(left)
            right = left
        }
        assertTrue(keys.distinct().size == keys.size)
    }

    @Test
    fun betweenProducesOrderedMidpointsAcrossAdjacentKeys() {
        val k1 = FractionalIndex.between(null, null)
        val k2 = FractionalIndex.between(k1, null)
        assertNotNull(k1)
        assertNotNull(k2)

        val mid = FractionalIndex.between(k1, k2)
        assertNotNull(mid)
        assertFalse(mid.endsWith('0'))
        assertTrue(k1 < mid && mid < k2)
    }

    @Test
    fun consecutive200InsertsAtSameAnchorTriggerRebalanceWithoutCollisions() {
        val keys = mutableListOf<String>()
        val first = FractionalIndex.initialKey()
        val last = FractionalIndex.between(first, null)!!
        keys.add(first)
        keys.add(last)

        var rebalanceCount = 0
        repeat(200) {
            // Always insert right after index 0 (between keys[0] and keys[1])
            val candidate = FractionalIndex.between(keys[0], keys[1])
            if (candidate != null) {
                keys.add(1, candidate)
            } else {
                rebalanceCount += 1
                val rebalanced = FractionalIndex.rebalance(keys.size + 1)
                keys.clear()
                keys.addAll(rebalanced)
            }
        }

        assertTrue(rebalanceCount >= 1, "Expected precision threshold to trigger rebalance")
        assertEquals(202, keys.size)
        assertEqualsSortedUnique(keys)
    }

    @Test
    fun betweenReturnsNullOnA0BoundaryOrMaxLength() {
        // Right immediately extends left with '0' -> impossible to fit between
        assertNull(FractionalIndex.between("a", "a0"))
        // Exceeding max key length returns null to trigger rebalance
        val longLeft = "a".repeat(FractionalIndex.MAX_KEY_LENGTH)
        val longRight = "a".repeat(FractionalIndex.MAX_KEY_LENGTH - 1) + "b"
        assertNull(FractionalIndex.between(longLeft, longRight))
    }

    private fun assertEqualsSortedUnique(keys: List<String>) {
        assertTrue(keys.distinct().size == keys.size, "Keys must be unique")
        for (i in 0 until keys.size - 1) {
            assertTrue(keys[i] < keys[i + 1], "Expected '${keys[i]}' < '${keys[i + 1]}'")
            assertFalse(keys[i].endsWith('0'), "Key '${keys[i]}' must never end in '0'")
        }
        assertFalse(keys.last().endsWith('0'))
    }
}
