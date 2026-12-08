package io.github.chatter.shell

import java.net.URI
import java.util.Locale

internal object Site {
    const val home = "https://3855285335-gif.github.io/index.html/"
    const val productionOrigin = "https://3855285335-gif.github.io"
    enum class Route { INTERNAL, EXTERNAL, BLOCK }

    private fun isLocalTestHost(host: String): Boolean =
        host.equals("127.0.0.1", true) || host.equals("localhost", true) || host.equals("10.0.2.2", true)

    fun route(value: String?, allowLocalTest: Boolean = false): Route {
        val uri = try { URI(value ?: return Route.BLOCK) } catch (_: Exception) { return Route.BLOCK }
        val scheme = uri.scheme?.lowercase(Locale.ROOT)
        if (scheme == "androidamap" && !uri.isOpaque) return Route.EXTERNAL
        if (scheme != "http" && scheme != "https") return Route.BLOCK
        val host = uri.host
        if (host.isNullOrEmpty() || uri.rawUserInfo != null) return Route.BLOCK
        if (allowLocalTest && scheme == "http" && isLocalTestHost(host) && uri.port in 1024..65535) {
            return Route.INTERNAL
        }
        return if (scheme == "https" && host.equals("3855285335-gif.github.io", true)
            && uri.port in listOf(-1, 443)) Route.INTERNAL else Route.EXTERNAL
    }

    fun trusted(value: String?, allowLocalTest: Boolean = false): Boolean =
        route(value, allowLocalTest) == Route.INTERNAL

    fun originOf(value: String?): String? {
        val uri = try { URI(value ?: return null) } catch (_: Exception) { return null }
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
        val host = uri.host?.lowercase(Locale.ROOT) ?: return null
        val defaultPort = (scheme == "https" && (uri.port == -1 || uri.port == 443)) ||
            (scheme == "http" && (uri.port == -1 || uri.port == 80))
        return if (defaultPort) "$scheme://$host" else "$scheme://$host:${uri.port}"
    }
}
