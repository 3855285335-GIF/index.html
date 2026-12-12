package io.github.chatter.shell

import org.junit.Assert.assertEquals
import org.junit.Test

class SiteTest {
    @Test fun sameOriginStaysInWebView() {
        listOf(
            Site.home,
            "https://chatterapphtml.vercel.app/?chat=1",
            "https://3855285335-GIF.github.io:443/chat?q=test#here"
        ).forEach {
            assertEquals(it, Site.Route.INTERNAL, Site.route(it))
        }
    }
    @Test fun othersLeaveTheWebView() {
        listOf("https://uri.amap.com/route", "androidamap://route", "https://maps.apple.com/?q=test",
            "https://m.bilibili.com/video", "https://example.org/", "https://3855285335-gif.github.io:444/",
            "http://3855285335-gif.github.io/", "http://chatterapphtml.vercel.app/",
            "https://chatterapphtml.vercel.app.other.test",
            "https://3855285335-gif.github.io.other.test").forEach {
            assertEquals(it, Site.Route.EXTERNAL, Site.route(it))
        }
    }
    @Test fun unsupportedSchemesCannotNavigate() {
        listOf(null, "", "about:blank", "file:///tmp/a", "content://provider/a", "javascript:void(0)",
            "intent://scan", "https://name@example.org/", "https:/no-host").forEach {
            assertEquals(it, Site.Route.BLOCK, Site.route(it))
        }
    }
}
