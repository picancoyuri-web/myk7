package br.com.ntech.myk7

import android.Manifest
import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import com.getcapacitor.JSObject
import com.getcapacitor.Logger
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import com.shazam.shazamkit.AudioSampleRateInHz
import com.shazam.shazamkit.DeveloperToken
import com.shazam.shazamkit.DeveloperTokenProvider
import com.shazam.shazamkit.MatchResult
import com.shazam.shazamkit.ShazamKit
import com.shazam.shazamkit.ShazamKitResult
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

// "Que música é essa?" no Android: grava alguns segundos de PCM, gera a
// assinatura e pergunta ao catálogo do Shazam (ShazamKit, grátis). O SDK é o
// .aar baixado do Apple Developer (android/app/libs) e o token vem do nosso
// servidor (GET /api/identify/token), passado pelo JS. Registrado em MainActivity.
@CapacitorPlugin(
    name = "Shazam",
    permissions = [Permission(alias = "microphone", strings = [Manifest.permission.RECORD_AUDIO])]
)
class ShazamPlugin : Plugin() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var job: Job? = null
    private var pending: PluginCall? = null

    @PluginMethod
    fun identify(call: PluginCall) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            requestPermissionForAlias("microphone", call, "micPermission")
            return
        }
        listen(call)
    }

    @PermissionCallback
    private fun micPermission(call: PluginCall) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) listen(call)
        else call.reject("o MyK7 precisa do microfone", "MIC_DENIED")
    }

    @PluginMethod
    fun cancel(call: PluginCall) {
        stop()?.resolve(JSObject().put("match", JSONObject.NULL).put("cancelled", true))
        call.resolve()
    }

    override fun handleOnDestroy() {
        stop()
        scope.cancel()
    }

    // para a escuta atual e devolve a chamada que estava esperando (se houver)
    private fun stop(): PluginCall? {
        job?.cancel()
        job = null
        val call = pending
        pending = null
        return call
    }

    private fun listen(call: PluginCall) {
        val token = call.getString("token")
        if (token.isNullOrBlank()) {
            call.reject("identificação de música ainda não está disponível.", "NO_TOKEN")
            return
        }
        // assinaturas do Shazam vão até ~12 s
        val seconds = (call.getDouble("seconds") ?: 10.0).coerceIn(3.0, 12.0)
        stop()?.resolve(JSObject().put("match", JSONObject.NULL).put("cancelled", true)) // uma escuta por vez
        pending = call
        job = scope.launch {
            val result = try {
                recognize(token, seconds)
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                Logger.error("Shazam", "falhou: ${e.message}", e)
                null
            }
            if (pending !== call) return@launch
            pending = null
            job = null
            if (result == null) call.reject("não deu pra identificar agora — tenta de novo.", "MATCH_FAILED")
            else call.resolve(result)
        }
    }

    private suspend fun recognize(token: String, seconds: Double): JSObject? {
        val pcm = withContext(Dispatchers.IO) { record(seconds) }
            ?: throw IllegalStateException("não deu pra usar o microfone")

        val generator = when (val r = ShazamKit.createSignatureGenerator(pcm.rate)) {
            is ShazamKitResult.Success -> r.data
            is ShazamKitResult.Failure -> throw r.reason
        }
        generator.append(pcm.bytes, pcm.bytes.size, System.currentTimeMillis())
        val signature = generator.generateSignature()

        val catalog = ShazamKit.createShazamCatalog(DeveloperTokenProvider { DeveloperToken(token) })
        val session = when (val r = ShazamKit.createSession(catalog)) {
            is ShazamKitResult.Success -> r.data
            is ShazamKitResult.Failure -> throw r.reason
        }
        return when (val m = session.match(signature)) {
            is MatchResult.Match -> {
                val item = m.matchedMediaItems.firstOrNull()
                    ?: return JSObject().put("match", JSONObject.NULL)
                val found = JSObject()
                    .put("title", item.title ?: "")
                    .put("artist", item.artist ?: "")
                item.appleMusicID?.let { found.put("appleMusicId", it) }
                item.isrc?.let { found.put("isrc", it) }
                item.artworkURL?.let { found.put("artworkUrl", it.toString()) }
                JSObject().put("match", found)
            }
            is MatchResult.NoMatch -> JSObject().put("match", JSONObject.NULL)
            is MatchResult.Error -> throw m.exception
        }
    }

    private class Pcm(val bytes: ByteArray, val rate: AudioSampleRateInHz)

    // PCM 16 bits mono, como o ShazamKit pede; 48 kHz e, se o aparelho não
    // aceitar, 44,1 kHz
    @SuppressLint("MissingPermission")
    private suspend fun record(seconds: Double): Pcm? {
        val rates = listOf(48000 to AudioSampleRateInHz.SAMPLE_RATE_48000, 44100 to AudioSampleRateInHz.SAMPLE_RATE_44100)
        for ((hz, rate) in rates) {
            val minBuf = AudioRecord.getMinBufferSize(hz, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            if (minBuf <= 0) continue
            val rec = try {
                AudioRecord(MediaRecorder.AudioSource.MIC, hz, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, minBuf * 4)
            } catch (e: Exception) { continue }
            if (rec.state != AudioRecord.STATE_INITIALIZED) { rec.release(); continue }
            try {
                val total = (hz * 2 * seconds).toInt()
                val out = ByteArray(total)
                var filled = 0
                rec.startRecording()
                while (filled < total) {
                    kotlin.coroutines.coroutineContext.ensureActive()
                    val n = rec.read(out, filled, minOf(minBuf, total - filled))
                    if (n < 0) return null
                    filled += n
                }
                return Pcm(out, rate)
            } finally {
                try { rec.stop() } catch (_: Exception) {}
                rec.release()
            }
        }
        return null
    }
}
