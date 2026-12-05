package io.github.chatter.shell

import java.net.URI
import java.util.Locale

internal object Site {
    const val home = "https://3855285335-gif.github.io/index.html/"
    enum class Route { INTERNAL, EXTERNAL, BLOCK }

    fun route(value: String?): Route {
        val uri = try { URI(value ?: return Route.BLOCK) } catch (_: Exception) { return Route.BLOCK }
        val scheme = uri.scheme?.lowercase(Locale.ROOT)
        if (scheme == "androidamap" && !uri.isOpaque) return Route.EXTERNAL
        if (scheme != "http" && scheme != "https") return Route.BLOCK
        if (uri.host.isNullOrEmpty() || uri.rawUserInfo != null) return Route.BLOCK
        return if (scheme == "https" && uri.host.equals("3855285335-gif.github.io", true)
            && uri.port in listOf(-1, 443)) Route.INTERNAL else Route.EXTERNAL
    }

    fun trusted(value: String?) = route(value) == Route.INTERNAL
}
