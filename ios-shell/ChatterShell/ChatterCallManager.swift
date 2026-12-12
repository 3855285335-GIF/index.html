import AVFoundation
import CallKit
import Foundation
import UIKit
import UserNotifications

final class ChatterCallManager: NSObject, CXProviderDelegate, UNUserNotificationCenterDelegate {
    static let shared = ChatterCallManager()

    private let provider: CXProvider
    private let callController = CXCallController()
    private var activeCallUUID: UUID?

    var onOpenConversation: ((String, String) -> Void)?
    var onCallEvent: ((String, String) -> Void)?

    private override init() {
        let cfg = CXProviderConfiguration()
        cfg.supportsVideo = true
        cfg.maximumCallsPerCallGroup = 1
        cfg.supportedHandleTypes = [.generic]
        self.provider = CXProvider(configuration: cfg)
        super.init()
        self.provider.setDelegate(self, queue: .main)
        UNUserNotificationCenter.current().delegate = self
    }

    // MARK: - Background Audio Keep-Alive

    func activateVoiceSession() -> Bool {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(
                .playAndRecord,
                mode: .voiceChat,
                options: [.allowBluetooth, .defaultToSpeaker, .mixWithOthers]
            )
            try session.setActive(true)
            return true
        } catch {
            return false
        }
    }

    func deactivateVoiceSession() {
        let session = AVAudioSession.sharedInstance()
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
    }

    // MARK: - CallKit Native Call UI

    func reportIncomingCall(handle: String, hasVideo: Bool, completion: @escaping (Bool) -> Void) {
        let uuid = UUID()
        activeCallUUID = uuid
        let update = CXCallUpdate()
        update.remoteHandle = CXHandle(type: .generic, value: handle.isEmpty ? "Chatter 通话" : handle)
        update.localizedCallerName = handle.isEmpty ? "Chatter 通话" : handle
        update.hasVideo = hasVideo
        provider.reportNewIncomingCall(with: uuid, update: update) { [weak self] error in
            if error != nil {
                self?.activeCallUUID = nil
                completion(false)
            } else {
                completion(true)
            }
        }
    }

    func endActiveCall() {
        guard let uuid = activeCallUUID else {
            deactivateVoiceSession()
            return
        }
        let action = CXEndCallAction(call: uuid)
        let tx = CXTransaction(action: action)
        callController.request(tx) { [weak self] _ in
            self?.activeCallUUID = nil
            self?.deactivateVoiceSession()
        }
    }

    func providerDidReset(_ provider: CXProvider) {
        activeCallUUID = nil
        deactivateVoiceSession()
    }

    func provider(_ provider: CXProvider, perform action: CXAnswerCallAction) {
        _ = activateVoiceSession()
        onCallEvent?("call_answered", action.callUUID.uuidString)
        action.fulfill()
    }

    func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        activeCallUUID = nil
        deactivateVoiceSession()
        onCallEvent?("call_ended", action.callUUID.uuidString)
        action.fulfill()
    }

    // MARK: - Native Local Notifications

    func getNotificationState(completion: @escaping ([String: Any]) -> Void) {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            let granted = settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional
            let perm: String
            switch settings.authorizationStatus {
            case .authorized, .provisional: perm = "granted"
            case .notDetermined: perm = "prompt"
            default: perm = "denied"
            }
            DispatchQueue.main.async {
                completion([
                    "ok": true,
                    "permission": perm,
                    "systemEnabled": granted,
                    "channelEnabled": true,
                    "offlinePushAvailable": false
                ])
            }
        }
    }

    func requestNotificationPermission(completion: @escaping ([String: Any]) -> Void) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound]) { [weak self] _, _ in
            self?.getNotificationState(completion: completion)
        }
    }

    func postLocalNotification(
        title: String,
        body: String,
        convId: String,
        accountHash: String,
        hidePreview: Bool,
        completion: @escaping (Bool) -> Void
    ) {
        let content = UNMutableNotificationContent()
        content.title = title.isEmpty ? "Chatter" : title
        content.body = hidePreview ? "收到一条新消息" : (body.isEmpty ? "点击查看消息" : body)
        content.sound = .default
        content.userInfo = [
            "convId": convId,
            "accountHash": accountHash
        ]
        let reqId = convId.isEmpty ? UUID().uuidString : "chatter_\(convId)"
        let req = UNNotificationRequest(identifier: reqId, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req) { error in
            DispatchQueue.main.async {
                completion(error == nil)
            }
        }
    }

    func clearNotifications() {
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        DispatchQueue.main.async {
            if #available(iOS 16.0, *) {
                UNUserNotificationCenter.current().setBadgeCount(0)
            }
        }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound, .badge])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let info = response.notification.request.content.userInfo
        if let convId = info["convId"] as? String, !convId.isEmpty {
            let acct = info["accountHash"] as? String ?? ""
            DispatchQueue.main.async { [weak self] in
                self?.onOpenConversation?(convId, acct)
            }
        }
        completionHandler()
    }
}
