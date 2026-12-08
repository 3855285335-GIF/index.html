package io.github.chatter.shell

import org.junit.Assert.*
import org.junit.Test

/**
 * Reproduces GPT's exact AND-03 BrowserChrome integration race:
 * old request #1 arrives late after request #3 has started -> MUST NOT consume callback #3.
 */
class BrowserChromePickerRaceTest {
    private val origin = "https://3855285335-gif.github.io"

    @Test fun lateResultFromOldRequestCodeCannotConsumeNewCallback() {
        val router = PickerRequestRouter<String>()

        val (code1, session1, d1) = router.allocateLaunch(origin, false, "old_cb_1")
        assertNull(d1)
        assertEquals(1L, session1.token)

        // Page navigates -> invalidates #1 (token advances to 2)
        assertEquals("old_cb_1", router.invalidateAll())

        // New picker #3 starts with distinct request code
        val (code3, session3, d3) = router.allocateLaunch(origin, true, "new_cb_3")
        assertNull(d3)
        assertNotEquals(code1, code3)
        assertEquals(3L, session3.token)

        // Late system ActivityResult arrives carrying code1 -> MUST be dropped!
        assertNull("Late result for request #1 must not consume callback #3", router.resolveResult(code1, origin))
        assertTrue("Request #3 must remain open", router.isOpen)

        // Real result for code3 arrives -> delivers cleanly to new_cb_3
        val delivered = router.resolveResult(code3, origin)
        assertEquals("new_cb_3", delivered?.callback)
        assertFalse(router.isOpen)
    }
}
