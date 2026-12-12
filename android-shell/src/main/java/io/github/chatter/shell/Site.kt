package io.github.chatter.shell

import java.net.URI
import java.util.Locale

internal object Site {
    const val home = "https://chatterapphtml.vercel.app/"
    private val trustedHosts = setOf("chatterapphtml.vercel.app", "3855285335-gif.github.io")
    enum class Route { INTERNAL, EXTERNAL, BLOCK }

    fun route(value: String?): Route {
        val uri = try { URI(value ?: return Route.BLOCK) } catch (_: Exception) { return Route.BLOCK }
        val scheme = uri.scheme?.lowercase(Locale.ROOT)
        if (scheme == "androidamap" && !uri.isOpaque) return Route.EXTERNAL
        if (scheme != "http" && scheme != "https") return Route.BLOCK
        val host = uri.host?.lowercase(Locale.ROOT)
        if (host.isNullOrEmpty() || uri.rawUserInfo != null) return Route.BLOCK
        return if (scheme == "https" && host in trustedHosts
            && uri.port in listOf(-1, 443)) Route.INTERNAL else Route.EXTERNAL
    }

    fun trusted(value: String?) = route(value) == Route.INTERNAL
}
