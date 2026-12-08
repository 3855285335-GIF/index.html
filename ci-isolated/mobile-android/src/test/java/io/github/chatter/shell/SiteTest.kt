package io.github.chatter.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SiteTest {
    @Test fun sameOriginStaysInWebView() {
        listOf(Site.home, "https://3855285335-GIF.github.io:443/chat?q=test#here").forEach {
            assertEquals(it, Site.Route.INTERNAL, Site.route(it))
        }
    }

    @Test fun othersLeaveTheWebView() {
        listOf("https://uri.amap.com/route", "androidamap://route", "https://maps.apple.com/?q=test",
            "https://m.bilibili.com/video", "https://example.org/", "https://3855285335-gif.github.io:444/",
            "http://3855285335-gif.github.io/", "https://3855285335-gif.github.io.other.test").forEach {
            assertEquals(it, Site.Route.EXTERNAL, Site.route(it))
        }
    }

    @Test fun unsupportedSchemesCannotNavigate() {
        listOf(null, "", "about:blank", "file:///tmp/a", "content://provider/a", "javascript:void(0)",
            "intent://scan", "https://name@example.org/", "https:/no-host").forEach {
            assertEquals(it, Site.Route.BLOCK, Site.route(it))
        }
    }

    @Test fun localTestOriginOnlyAllowedInDebugFlag() {
        assertEquals(Site.Route.EXTERNAL, Site.route("http://127.0.0.1:18080/test.html", allowLocalTest = false))
        assertEquals(Site.Route.EXTERNAL, Site.route("http://10.0.2.2:18080/test.html", allowLocalTest = false))
        assertTrue(Site.trusted("http://127.0.0.1:18080/test.html", allowLocalTest = true))
        assertTrue(Site.trusted("http://10.0.2.2:18080/test.html", allowLocalTest = true))
        assertFalse(Site.trusted("http://127.0.0.1:80/test.html", allowLocalTest = true))
        assertFalse(Site.trusted("http://evil.example.com:18080/test.html", allowLocalTest = true))
    }

    @Test fun originExtractionNormalizesDefaultPorts() {
        assertEquals("https://3855285335-gif.github.io", Site.originOf("https://3855285335-GIF.github.io:443/index.html/"))
        assertEquals("http://127.0.0.1:18080", Site.originOf("http://127.0.0.1:18080/mock"))
    }
}
