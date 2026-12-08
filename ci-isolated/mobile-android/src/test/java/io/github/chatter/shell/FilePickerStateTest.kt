package io.github.chatter.shell

import org.junit.Assert.*
import org.junit.Test

class FilePickerStateTest {
    private val originA = "https://3855285335-gif.github.io"
    private val originB = "https://other.example.com"

    @Test fun normalSingleAndMultiPickAndRepick() {
        val state = FilePickerState<String>()
        val (s1, d1) = state.begin(originA, multiple = false, callback = "cb1")
        assertNull(d1)
        assertTrue(state.isOpen)
        val completed1 = state.complete(s1.token, originA)
        assertEquals("cb1", completed1?.callback)
        assertFalse(completed1!!.multiple)
        assertFalse(state.isOpen)

        val (s2, d2) = state.begin(originA, multiple = true, callback = "cb2")
        assertNull(d2)
        val completed2 = state.complete(s2.token, originA)
        assertEquals("cb2", completed2?.callback)
        assertTrue(completed2!!.multiple)
        assertFalse(state.isOpen)
    }

    @Test fun navigationInvalidatesInFlightPickerAndDropsLateResult() {
        val state = FilePickerState<String>()
        val (s1, _) = state.begin(originA, multiple = false, callback = "cb_before_nav")
        val cancelled = state.invalidateAll()
        assertEquals("cb_before_nav", cancelled)
        assertFalse(state.isOpen)

        // Late ActivityResult from before navigation must be ignored.
        assertNull(state.complete(s1.token, originA))

        // New pick after navigation must succeed (never wedged).
        val (s2, d2) = state.begin(originA, multiple = false, callback = "cb_after_nav")
        assertNull(d2)
        assertEquals("cb_after_nav", state.complete(s2.token, originA)?.callback)
    }

    @Test fun rapidDoubleClickDisplacesStaleCallbackAndDropsStaleToken() {
        val state = FilePickerState<String>()
        val (s1, _) = state.begin(originA, multiple = false, callback = "cb_first")
        val (s2, displaced) = state.begin(originA, multiple = true, callback = "cb_second")
        assertEquals("cb_first", displaced)
        assertTrue(s2.token > s1.token)

        // Late result carrying s1 token is dropped without touching s2.
        assertNull(state.complete(s1.token, originA))
        assertTrue(state.isOpen)
        assertEquals("cb_second", state.complete(s2.token, originA)?.callback)
    }

    @Test fun originMismatchAtCompletionIsRejected() {
        val state = FilePickerState<String>()
        val (s1, _) = state.begin(originA, multiple = false, callback = "cb_origin_a")
        assertNull(state.complete(s1.token, originB))
        assertFalse(state.isOpen)
    }
}
