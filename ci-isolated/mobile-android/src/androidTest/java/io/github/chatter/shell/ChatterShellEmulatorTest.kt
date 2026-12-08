package io.github.chatter.shell

import android.app.NotificationManager
import android.content.Intent
import android.os.Build
import android.view.View
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.UiDevice
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.ServerSocket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Isolated Android Emulator instrumented tests for AND-01..AND-05.
 * - Proves fixture actually loaded via web_ready handshake.
 * - Verifies natural reveal() completion WITHOUT calling clearConcealImmediate().
 * - Verifies real UiDevice.pressBack() against in-page modal -> chat -> root chain.
 */
@RunWith(AndroidJUnit4::class)
class ChatterShellEmulatorTest {
    private lateinit var serverSocket: ServerSocket
    private val serverRunning = AtomicBoolean(true)
    private val executor = Executors.newSingleThreadExecutor()
    private var localUrl: String = ""

    private val fixtureHtml = """
        <!DOCTYPE html>
        <html lang="zh-CN">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
          <title>Chatter Isolated Test Fixture</title>
          <style>
            body { margin:0; padding:24px; font-family:sans-serif; background:#f6f3ee; color:#221e28; }
            .card { padding:16px; border-radius:16px; background:#fff; margin-bottom:12px; }
          </style>
        </head>
        <body class="chat-open">
          <div class="card" id="status">BOOTING</div>
          <div class="card" id="back-state">modal_open</div>
          <div class="card" id="bridge-state">waiting</div>
          <script>
            window.__modalOpen = true;
            window.__chatterHandleNativeBack = function() {
              if (window.__modalOpen) {
                window.__modalOpen = false;
                document.getElementById('back-state').textContent = 'modal_closed_chat_open';
                return true;
              }
              if (document.body.classList.contains('chat-open')) {
                document.body.classList.remove('chat-open');
                document.getElementById('back-state').textContent = 'chat_closed_root';
                return true;
              }
              return false;
            };
            if (window.chatterNativeBridge) {
              window.chatterNativeBridge.onmessage = function(ev) {
                try {
                  var m = JSON.parse(ev.data || '{}');
                  if (m.type === 'notif_state') {
                    document.getElementById('bridge-state').textContent = 'offline=' + String(m.data && m.data.offlinePushAvailable);
                  }
                  if (m.type === 'web_ready_ack') {
                    document.getElementById('status').textContent = 'READY_ACK';
                  }
                } catch (e) {}
              };
              window.chatterNativeBridge.postMessage(JSON.stringify({ id: 'r1', type: 'web_ready', accountHash: 'test_acct_1' }));
              window.chatterNativeBridge.postMessage(JSON.stringify({ id: 'n1', type: 'notif_get_state' }));
            }
          </script>
        </body>
        </html>
    """.trimIndent()

    @Before
    fun setUpLocalServer() {
        serverSocket = ServerSocket(0)
        val port = serverSocket.localPort
        localUrl = "http://127.0.0.1:$port/index.html"
        executor.execute {
            while (serverRunning.get()) {
                try {
                    val client = serverSocket.accept()
                    client.use { sock ->
                        val reader = BufferedReader(InputStreamReader(sock.getInputStream()))
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.isEmpty()) break
                        }
                        val bytes = fixtureHtml.toByteArray(Charsets.UTF_8)
                        val resp = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
                        sock.getOutputStream().write(resp.toByteArray(Charsets.UTF_8))
                        sock.getOutputStream().write(bytes)
                        sock.getOutputStream().flush()
                    }
                } catch (_: Exception) {
                }
            }
        }
    }

    @After
    fun tearDownLocalServer() {
        serverRunning.set(false)
        try { serverSocket.close() } catch (_: Exception) {}
        executor.shutdownNow()
    }

    private fun saveScreenshot(name: String) {
        val device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation())
        val dir = File(ApplicationProvider.getApplicationContext<android.content.Context>().externalCacheDir, "screenshots")
        dir.mkdirs()
        device.takeScreenshot(File(dir, "$name.png"))
    }

    private fun waitForWebReady(scenario: ActivityScenario<MainActivity>) {
        val deadline = System.currentTimeMillis() + 8000
        var ready = false
        while (System.currentTimeMillis() < deadline && !ready) {
            scenario.onActivity { act -> ready = act.webReadyConfirmed }
            if (!ready) Thread.sleep(150)
        }
        assertTrue("Isolated fixture must actually load and complete web_ready handshake", ready)
    }

    private fun evalJs(scenario: ActivityScenario<MainActivity>, script: String): String {
        val latch = CountDownLatch(1)
        val ref = AtomicReference<String>("")
        scenario.onActivity { act ->
            act.page.evaluateJavascript(script) { value ->
                ref.set(value ?: "")
                latch.countDown()
            }
        }
        assertTrue("evaluateJavascript timed out", latch.await(5, TimeUnit.SECONDS))
        return ref.get()
    }

    @Test
    fun verifyFixtureLoadedBridgeAndPrivacyNaturalReveal_AND01() {
        val intent = Intent(ApplicationProvider.getApplicationContext(), MainActivity::class.java)
            .putExtra(MainActivity.EXTRA_TEST_URL, localUrl)
        ActivityScenario.launch<MainActivity>(intent).use { scenario ->
            waitForWebReady(scenario)
            assertEquals("\"offline=false\"", evalJs(scenario, "document.getElementById('bridge-state').textContent"))

            // Auto-blur OFF -> conceal must keep cover GONE
            scenario.onActivity { act ->
                act.onSyncAutoPrivacyBlur(false)
                act.conceal()
                assertEquals(View.GONE, act.cover.visibility)
            }
            saveScreenshot("and01_blur_off")

            // Auto-blur ON -> conceal shows cover -> rapid 5x focus toggle -> natural reveal() clears WITHOUT clearConcealImmediate()
            scenario.onActivity { act ->
                act.onSyncAutoPrivacyBlur(true)
                act.conceal()
                assertEquals(View.VISIBLE, act.cover.visibility)
            }
            saveScreenshot("and01_blur_on_concealed")

            scenario.onActivity { act ->
                repeat(5) {
                    act.conceal()
                    act.reveal()
                }
            }
            // Wait naturally for 150ms fade animation to finish — NO clearConcealImmediate()!
            Thread.sleep(450)
            scenario.onActivity { act ->
                assertEquals("Cover must clear naturally after rapid focus toggles", View.GONE, act.cover.visibility)
            }
            saveScreenshot("and01_natural_reveal")
        }
    }

    @Test
    fun verifyBackPressClosesModalThenChatBeforeRoot_AND04() {
        val intent = Intent(ApplicationProvider.getApplicationContext(), MainActivity::class.java)
            .putExtra(MainActivity.EXTRA_TEST_URL, localUrl)
        ActivityScenario.launch<MainActivity>(intent).use { scenario ->
            waitForWebReady(scenario)
            val device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation())

            device.pressBack()
            Thread.sleep(300)
            assertEquals("\"modal_closed_chat_open\"", evalJs(scenario, "document.getElementById('back-state').textContent"))

            device.pressBack()
            Thread.sleep(300)
            assertEquals("\"chat_closed_root\"", evalJs(scenario, "document.getElementById('back-state').textContent"))
            saveScreenshot("and04_back_chain_root")
        }
    }

    @Test
    fun verifyNotificationChannelAndZoomLocked_AND02_AND05() {
        val intent = Intent(ApplicationProvider.getApplicationContext(), MainActivity::class.java)
            .putExtra(MainActivity.EXTRA_TEST_URL, localUrl)
        ActivityScenario.launch<MainActivity>(intent).use { scenario ->
            waitForWebReady(scenario)
            scenario.onActivity { act ->
                val state = act.getNotificationStateJson()
                assertFalse("Must never falsely claim offline push is available", state.getBoolean("offlinePushAvailable"))
                if (Build.VERSION.SDK_INT >= 26) {
                    val nm = act.getSystemService(NotificationManager::class.java)
                    assertNotNull(nm?.getNotificationChannel(MainActivity.CHANNEL_MESSAGES))
                }
                assertFalse(act.page.settings.supportZoom())
                assertFalse(act.page.settings.builtInZoomControls)
                assertEquals(100, act.page.settings.textZoom)
            }
            saveScreenshot("and02_and05_verified")
        }
    }
}
