package io.github.chatter.shell

/**
 * Pure Kotlin state machine for WebView file chooser lifecycle (AND-03).
 * Uses monotonic tokens so page navigation, rapid re-clicks, account switches,
 * or late ActivityResult callbacks can never wedge the picker or deliver URIs
 * to a stale page/callback.
 */
internal class FilePickerState<T> {
    data class Session<T>(
        val token: Long,
        val origin: String,
        val multiple: Boolean,
        val callback: T
    )

    private var seq: Long = 0L
    private var current: Session<T>? = null

    val isOpen: Boolean get() = current != null
    val activeToken: Long? get() = current?.token

    /**
     * Begins a new picker session. If an older session was somehow still open,
     * returns the stale callback to be safely cancelled with null instead of
     * permanently blocking future picks.
     */
    fun begin(origin: String, multiple: Boolean, callback: T): Pair<Session<T>, T?> {
        val displaced = current?.callback
        val next = Session(++seq, origin, multiple, callback)
        current = next
        return next to displaced
    }

    /**
     * Completes only if the token matches the active session AND the current
     * page origin matches the session origin. Late or mismatched results return null.
     */
    fun complete(token: Long, currentOrigin: String?): Session<T>? {
        val active = current ?: return null
        if (active.token != token) return null
        current = null
        if (currentOrigin == null || !active.origin.equals(currentOrigin, ignoreCase = true)) {
            return null
        }
        return active
    }

    /**
     * Cancels and invalidates any active session on page navigation, account switch,
     * or activity disposal, advancing seq so any late ActivityResult is ignored.
     */
    fun invalidateAll(): T? {
        seq++
        val old = current?.callback
        current = null
        return old
    }
}
