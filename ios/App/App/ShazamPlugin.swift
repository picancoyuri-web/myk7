import Foundation
import AVFoundation
import Capacitor
import ShazamKit

// "Que música é essa?" no iPhone: escuta pelo microfone e pergunta ao catálogo
// do Shazam (ShazamKit, grátis). Precisa do ShazamKit ligado no App ID
// br.com.ntech.myk7 lá no Apple Developer. Registrado em SceneDelegate.swift.
@objc(ShazamPlugin)
public class ShazamPlugin: CAPPlugin, CAPBridgedPlugin, SHSessionDelegate {
    public let identifier = "ShazamPlugin"
    public let jsName = "Shazam"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "identify", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise),
    ]

    private var session: SHSession?
    private var engine: AVAudioEngine?
    private var pending: CAPPluginCall?
    private var timeout: DispatchWorkItem?
    private var lastError: Error?
    private var savedAudio: (AVAudioSession.Category, AVAudioSession.Mode, AVAudioSession.CategoryOptions)?

    @objc func identify(_ call: CAPPluginCall) {
        let seconds = max(3, min(20, call.getDouble("seconds") ?? 12))
        AVAudioSession.sharedInstance().requestRecordPermission { granted in
            DispatchQueue.main.async {
                guard granted else {
                    call.reject("o MyK7 precisa do microfone", "MIC_DENIED")
                    return
                }
                self.start(call, seconds: seconds)
            }
        }
    }

    @objc func cancel(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.finish(nil)
            call.resolve()
        }
    }

    private func start(_ call: CAPPluginCall, seconds: Double) {
        finish(nil) // uma escuta por vez
        let audio = AVAudioSession.sharedInstance()
        savedAudio = (audio.category, audio.mode, audio.categoryOptions)
        do {
            try audio.setCategory(.record, mode: .measurement)
            try audio.setActive(true)
        } catch {
            restoreAudio()
            call.reject("não deu pra usar o microfone agora.", "MIC_BUSY")
            return
        }

        let shazam = SHSession()
        shazam.delegate = self
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0 else {
            restoreAudio()
            call.reject("esse aparelho não tem microfone disponível.", "NO_MIC")
            return
        }
        input.installTap(onBus: 0, bufferSize: 2048, format: format) { buffer, time in
            shazam.matchStreamingBuffer(buffer, at: time)
        }
        engine.prepare()
        do {
            try engine.start()
        } catch {
            input.removeTap(onBus: 0)
            restoreAudio()
            call.reject("não deu pra usar o microfone agora.", "MIC_BUSY")
            return
        }

        self.session = shazam
        self.engine = engine
        self.pending = call
        self.lastError = nil
        let work = DispatchWorkItem { [weak self] in self?.timedOut() }
        timeout = work
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: work)
    }

    private func timedOut() {
        guard let call = pending else { return }
        // terminou o tempo sem achar: se o Shazam deu erro de verdade (rede,
        // App ID sem ShazamKit), avisa; senão é só "não reconheci"
        if let error = lastError {
            pending = nil
            finish(nil)
            call.reject("não deu pra identificar agora — tenta de novo.", "MATCH_FAILED", error)
        } else {
            finish(["match": NSNull()])
        }
    }

    // resolve a promessa pendente (se houver) e desliga microfone e sessão
    private func finish(_ result: [String: Any]?) {
        timeout?.cancel()
        timeout = nil
        if let engine = engine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        engine = nil
        session?.delegate = nil
        session = nil
        restoreAudio()
        let call = pending
        pending = nil
        if let call = call {
            if let result = result { call.resolve(result) } else { call.resolve(["match": NSNull(), "cancelled": true]) }
        }
    }

    // devolve o áudio como estava antes (as prévias de 30 s voltam a tocar)
    private func restoreAudio() {
        guard let (category, mode, options) = savedAudio else { return }
        savedAudio = nil
        let audio = AVAudioSession.sharedInstance()
        try? audio.setActive(false, options: .notifyOthersOnDeactivation)
        try? audio.setCategory(category, mode: mode, options: options)
    }

    public func session(_ session: SHSession, didFind match: SHMatch) {
        DispatchQueue.main.async {
            guard session === self.session, let item = match.mediaItems.first else { return }
            var found: [String: Any] = [
                "title": item.title ?? "",
                "artist": item.artist ?? "",
            ]
            if let id = item.appleMusicID { found["appleMusicId"] = id }
            if let isrc = item.isrc { found["isrc"] = isrc }
            if let art = item.artworkURL { found["artworkUrl"] = art.absoluteString }
            self.finish(["match": found])
        }
    }

    public func session(_ session: SHSession, didNotFindMatchFor signature: SHSignature, error: Error?) {
        // no modo contínuo isso chega várias vezes enquanto ainda não há áudio
        // suficiente; só guarda o erro e continua ouvindo até o tempo acabar
        DispatchQueue.main.async {
            guard session === self.session else { return }
            if let error = error { self.lastError = error }
        }
    }
}
