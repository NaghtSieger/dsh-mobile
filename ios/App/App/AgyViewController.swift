import UIKit
import UserNotifications
import WebKit
import Capacitor

private func mapAuthorizationStatus(_ status: UNAuthorizationStatus) -> String {
    switch status {
    case .authorized, .provisional, .ephemeral:
        return "granted"
    case .denied:
        return "denied"
    case .notDetermined:
        return "prompt"
    @unknown default:
        return "prompt"
    }
}

/// Shared UNUserNotificationCenterDelegate routing foreground presentations & user tap actions
/// to both `LocalNotifications` and `PushNotifications` Capacitor JS plugins, with cold-start buffering.
final class EndlinkNotificationCenterRouter: NSObject, UNUserNotificationCenterDelegate {
    static let shared = EndlinkNotificationCenterRouter()

    weak var localPlugin: EndlinkLocalNotificationsPlugin?
    weak var pushPlugin: EndlinkPushNotificationsPlugin?
    private var pendingLocalEvents: [(event: String, data: JSObject)] = []
    private var pendingPushEvents: [(event: String, data: JSObject)] = []

    func install() {
        UNUserNotificationCenter.current().delegate = self
    }

    func attach(localPlugin: EndlinkLocalNotificationsPlugin, pushPlugin: EndlinkPushNotificationsPlugin) {
        self.localPlugin = localPlugin
        self.pushPlugin = pushPlugin
        UNUserNotificationCenter.current().delegate = self

        if !pendingLocalEvents.isEmpty {
            let queued = pendingLocalEvents
            pendingLocalEvents.removeAll()
            for item in queued {
                localPlugin.notifyListeners(item.event, data: item.data, retainUntilConsumed: true)
            }
        }
        if !pendingPushEvents.isEmpty {
            let queued = pendingPushEvents
            pendingPushEvents.removeAll()
            for item in queued {
                pushPlugin.notifyListeners(item.event, data: item.data, retainUntilConsumed: true)
            }
        }
    }

    private func isLocalNotification(_ req: UNNotificationRequest) -> Bool {
        let userInfo = req.content.userInfo
        return (userInfo["__dshLocal"] as? Bool) == true
            || (userInfo["__agyLocal"] as? Bool) == true
            || !(req.trigger is UNPushNotificationTrigger)
    }

    private func extractLocalExtra(_ userInfo: [AnyHashable: Any]) -> JSObject {
        let extraDict = (userInfo["__dshExtra"] as? [AnyHashable: Any])
            ?? (userInfo["__agyExtra"] as? [AnyHashable: Any])
        return JSTypes.coerceDictionaryToJSObject(extraDict) ?? [:]
    }

    private func extractLocalId(_ userInfo: [AnyHashable: Any], fallbackIdentifier: String) -> Int {
        return (userInfo["__dshId"] as? Int)
            ?? (userInfo["__agyId"] as? Int)
            ?? Int(fallbackIdentifier)
            ?? 0
    }

    private func presentationOptions() -> UNNotificationPresentationOptions {
        if let configured = pushPlugin?.getConfig().getArray("presentationOptions") as? [String], !configured.isEmpty {
            var opts: UNNotificationPresentationOptions = []
            if configured.contains("alert") || configured.contains("banner") { opts.insert(.banner) }
            if configured.contains("badge") { opts.insert(.badge) }
            if configured.contains("sound") { opts.insert(.sound) }
            if !opts.isEmpty { return opts }
        }
        return [.banner, .badge, .sound]
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        let req = notification.request
        let content = req.content
        let userInfo = content.userInfo
        let isLocal = isLocalNotification(req)

        if isLocal {
            let payload: JSObject = [
                "id": extractLocalId(userInfo, fallbackIdentifier: req.identifier),
                "title": content.title,
                "body": content.body,
                "extra": extractLocalExtra(userInfo)
            ]
            if let plugin = localPlugin {
                plugin.notifyListeners("localNotificationReceived", data: payload, retainUntilConsumed: true)
            } else {
                pendingLocalEvents.append(("localNotificationReceived", payload))
            }
        } else {
            let dataObj = JSTypes.coerceDictionaryToJSObject(userInfo) ?? [:]
            let payload: JSObject = [
                "id": req.identifier,
                "title": content.title,
                "body": content.body,
                "data": dataObj
            ]
            if let plugin = pushPlugin {
                plugin.notifyListeners("pushNotificationReceived", data: payload, retainUntilConsumed: true)
            } else {
                pendingPushEvents.append(("pushNotificationReceived", payload))
            }
        }

        completionHandler(presentationOptions())
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        let req = response.notification.request
        let content = req.content
        let userInfo = content.userInfo
        let actionId: String
        switch response.actionIdentifier {
        case UNNotificationDefaultActionIdentifier:
            actionId = "tap"
        case UNNotificationDismissActionIdentifier:
            actionId = "dismiss"
        default:
            actionId = response.actionIdentifier
        }

        let isLocal = isLocalNotification(req)
        if isLocal {
            let payload: JSObject = [
                "actionId": actionId,
                "notification": [
                    "id": extractLocalId(userInfo, fallbackIdentifier: req.identifier),
                    "title": content.title,
                    "body": content.body,
                    "extra": extractLocalExtra(userInfo)
                ] as JSObject
            ]
            if let plugin = localPlugin {
                plugin.notifyListeners("localNotificationActionPerformed", data: payload, retainUntilConsumed: true)
            } else {
                pendingLocalEvents.append(("localNotificationActionPerformed", payload))
            }
        } else {
            let dataObj = JSTypes.coerceDictionaryToJSObject(userInfo) ?? [:]
            let payload: JSObject = [
                "actionId": actionId,
                "notification": [
                    "id": req.identifier,
                    "title": content.title,
                    "body": content.body,
                    "data": dataObj
                ] as JSObject
            ]
            if let plugin = pushPlugin {
                plugin.notifyListeners("pushNotificationActionPerformed", data: payload, retainUntilConsumed: true)
            } else {
                pendingPushEvents.append(("pushNotificationActionPerformed", payload))
            }
        }

        completionHandler()
    }
}

@objc(EndlinkLocalNotificationsPlugin)
final class EndlinkLocalNotificationsPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "EndlinkLocalNotificationsPlugin"
    let jsName = "LocalNotifications"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "checkPermissions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestPermissions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "schedule", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getPending", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "removeAllDeliveredNotifications", returnType: CAPPluginReturnPromise)
    ]

    @objc override func checkPermissions(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            call.resolve(["display": mapAuthorizationStatus(settings.authorizationStatus)])
        }
    }

    @objc override func requestPermissions(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, error in
            if let error = error {
                call.reject(error.localizedDescription)
                return
            }
            call.resolve(["display": granted ? "granted" : "denied"])
        }
    }

    @objc func schedule(_ call: CAPPluginCall) {
        guard let rawItems = call.options["notifications"] as? [[String: Any]] else {
            call.resolve(["notifications": [] as JSArray])
            return
        }

        let center = UNUserNotificationCenter.current()
        let group = DispatchGroup()
        var scheduledRefs: JSArray = []
        var firstError: Error?

        for item in rawItems {
            let intId: Int
            if let n = item["id"] as? Int {
                intId = n
            } else if let num = item["id"] as? NSNumber {
                intId = num.intValue
            } else {
                intId = Int(Date().timeIntervalSince1970 * 1000) % 2_000_000_000
            }
            let identifier = String(intId)

            let content = UNMutableNotificationContent()
            content.title = (item["title"] as? String) ?? "ENDLINK"
            content.body = (item["body"] as? String) ?? ""
            content.sound = .default

            var userInfo: [String: Any] = [
                "__dshLocal": true,
                "__dshId": intId
            ]
            if let extra = item["extra"] as? [String: Any] {
                userInfo["__dshExtra"] = extra
            }
            content.userInfo = userInfo

            var trigger: UNNotificationTrigger? = nil
            if let scheduleObj = item["schedule"] as? [String: Any],
               let atMs = scheduleObj["at"] as? Double {
                let delta = (atMs / 1000.0) - Date().timeIntervalSince1970
                if delta > 0.5 {
                    trigger = UNTimeIntervalNotificationTrigger(timeInterval: delta, repeats: false)
                }
            }

            let request = UNNotificationRequest(identifier: identifier, content: content, trigger: trigger)
            scheduledRefs.append(["id": intId] as JSObject)

            group.enter()
            center.add(request) { err in
                if let err = err, firstError == nil {
                    firstError = err
                }
                group.leave()
            }
        }

        group.notify(queue: .main) {
            if let err = firstError {
                call.reject(err.localizedDescription)
            } else {
                call.resolve(["notifications": scheduledRefs])
            }
        }
    }

    @objc func cancel(_ call: CAPPluginCall) {
        let rawItems = (call.options["notifications"] as? [[String: Any]]) ?? []
        let ids: [String] = rawItems.compactMap { item in
            if let n = item["id"] as? Int { return String(n) }
            if let num = item["id"] as? NSNumber { return String(num.intValue) }
            if let s = item["id"] as? String { return s }
            return nil
        }
        if !ids.isEmpty {
            let center = UNUserNotificationCenter.current()
            center.removePendingNotificationRequests(withIdentifiers: ids)
            center.removeDeliveredNotifications(withIdentifiers: ids)
        }
        call.resolve()
    }

    @objc func getPending(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().getPendingNotificationRequests { requests in
            let list: JSArray = requests.map { req in
                let numId = (req.content.userInfo["__dshId"] as? Int)
                    ?? (req.content.userInfo["__agyId"] as? Int)
                    ?? Int(req.identifier)
                    ?? 0
                return [
                    "id": numId,
                    "title": req.content.title,
                    "body": req.content.body
                ] as JSObject
            }
            call.resolve(["notifications": list])
        }
    }

    @objc func removeAllDeliveredNotifications(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        call.resolve()
    }
}

@objc(EndlinkPushNotificationsPlugin)
final class EndlinkPushNotificationsPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "EndlinkPushNotificationsPlugin"
    let jsName = "PushNotifications"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "checkPermissions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestPermissions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "register", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "unregister", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "removeAllDeliveredNotifications", returnType: CAPPluginReturnPromise)
    ]

    override func load() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(self.didRegisterForRemoteNotifications(_:)),
            name: .capacitorDidRegisterForRemoteNotifications,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(self.didFailToRegisterForRemoteNotifications(_:)),
            name: .capacitorDidFailToRegisterForRemoteNotifications,
            object: nil
        )
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    @objc private func didRegisterForRemoteNotifications(_ notification: Notification) {
        if let tokenData = notification.object as? Data {
            let tokenHex = tokenData.map { String(format: "%02.2hhx", $0) }.joined()
            notifyListeners("registration", data: ["value": tokenHex], retainUntilConsumed: true)
        } else if let tokenStr = notification.object as? String {
            notifyListeners("registration", data: ["value": tokenStr], retainUntilConsumed: true)
        }
    }

    @objc private func didFailToRegisterForRemoteNotifications(_ notification: Notification) {
        let message = (notification.object as? Error)?.localizedDescription ?? "APNs remote notification registration failed"
        notifyListeners("registrationError", data: ["error": message], retainUntilConsumed: true)
    }

    @objc override func checkPermissions(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            call.resolve(["receive": mapAuthorizationStatus(settings.authorizationStatus)])
        }
    }

    @objc override func requestPermissions(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, error in
            if let error = error {
                call.reject(error.localizedDescription)
                return
            }
            call.resolve(["receive": granted ? "granted" : "denied"])
        }
    }

    @objc func register(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            UIApplication.shared.registerForRemoteNotifications()
            call.resolve()
        }
    }

    @objc func unregister(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            UIApplication.shared.unregisterForRemoteNotifications()
            call.resolve()
        }
    }

    @objc func removeAllDeliveredNotifications(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        call.resolve()
    }
}

/// Native Adaptive Light/Dark Capacitor ViewController:
/// - Eliminates white/black flashes on cold boot, theme toggle & orientation change
/// - Adapts dynamically to iOS userInterfaceStyle (Light #f8fafc / Dark #07090d)
/// - Registers native `LocalNotifications` & `PushNotifications` CAPBridgedPlugin instances
/// - Locks edge-to-edge full-screen content inset (`never`) so CSS safe-area insets are pixel-accurate
/// - Enables WebKit remote inspector in DEBUG builds
final class EndlinkViewController: CAPBridgeViewController {
    private static let dynamicCanvasBg = UIColor { traitCollection in
        if traitCollection.userInterfaceStyle == .light {
            return UIColor(red: 248.0 / 255.0, green: 250.0 / 255.0, blue: 252.0 / 255.0, alpha: 1.0)
        }
        return UIColor(red: 7.0 / 255.0, green: 9.0 / 255.0, blue: 13.0 / 255.0, alpha: 1.0)
    }

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        let localPlugin = EndlinkLocalNotificationsPlugin()
        let pushPlugin = EndlinkPushNotificationsPlugin()
        EndlinkNotificationCenterRouter.shared.attach(localPlugin: localPlugin, pushPlugin: pushPlugin)
        bridge?.registerPluginInstance(localPlugin)
        bridge?.registerPluginInstance(pushPlugin)
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        applyAdaptiveAppearance()

        if let webView = self.webView {
            webView.isOpaque = false
            webView.backgroundColor = Self.dynamicCanvasBg
            webView.allowsBackForwardNavigationGestures = false
            webView.scrollView.backgroundColor = Self.dynamicCanvasBg
            webView.scrollView.contentInsetAdjustmentBehavior = .never
            webView.scrollView.keyboardDismissMode = .interactive
            webView.scrollView.showsVerticalScrollIndicator = false
            webView.scrollView.showsHorizontalScrollIndicator = false
            webView.scrollView.bounces = false
            webView.scrollView.alwaysBounceVertical = false
            webView.scrollView.alwaysBounceHorizontal = false
            #if DEBUG
            if #available(iOS 16.4, *) {
                webView.isInspectable = true
            }
            #endif
        }
    }

    override func traitCollectionDidChange(_ previousTraitCollection: UITraitCollection?) {
        super.traitCollectionDidChange(previousTraitCollection)
        if traitCollection.hasDifferentColorAppearance(comparedTo: previousTraitCollection) {
            applyAdaptiveAppearance()
        }
    }

    private func applyAdaptiveAppearance() {
        let isLight = traitCollection.userInterfaceStyle == .light
        self.statusBarStyle = isLight ? .darkContent : .lightContent
        setNeedsStatusBarAppearanceUpdate()
        view.backgroundColor = Self.dynamicCanvasBg
        webView?.backgroundColor = Self.dynamicCanvasBg
        webView?.scrollView.backgroundColor = Self.dynamicCanvasBg
    }
}

/// Backward-compatible alias
typealias AgyViewController = EndlinkViewController
