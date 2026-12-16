import XCTest

final class AgyMobileUITests: XCTestCase {
    private let artifactDir: String = {
        let base = ProcessInfo.processInfo.environment["ENDLINK_UITEST_ARTIFACTS"]
            ?? (NSTemporaryDirectory() as NSString).appendingPathComponent("endlink-xcuitest")
        return base
    }()

    override func setUpWithError() throws {
        continueAfterFailure = false
        try FileManager.default.createDirectory(atPath: artifactDir, withIntermediateDirectories: true)
        XCUIDevice.shared.orientation = .portrait
    }

    override func tearDownWithError() throws {
        XCUIDevice.shared.orientation = .portrait
    }

    private func saveScreenshot(_ name: String) {
        let img = XCUIScreen.main.screenshot()
        let path = "\(artifactDir)/\(name).png"
        try? img.pngRepresentation.write(to: URL(fileURLWithPath: path))
        let attachment = XCTAttachment(screenshot: img)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func waitTap(_ el: XCUIElement, timeout: TimeInterval = 8, desc: String = "") {
        XCTAssertTrue(el.waitForExistence(timeout: timeout), "Element not found: \(desc) (\(el))")
        if el.isHittable {
            el.tap()
        } else {
            el.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        }
    }

    // =========================================================================
    // SUITE 1: Native ENDLINK Capacitor App Launch & Core Navigation Smoke E2E
    // =========================================================================
    func test01_NativeApp_LaunchAndPairingModal() throws {
        let app = XCUIApplication(bundleIdentifier: "dev.dsh.mobile")
        app.launch()

        // Wait for either the pairing modal ("连接 ENDLINK 服务端") or the main chat header
        let pairTitle = app.staticTexts["连接 ENDLINK 服务端"]
        let sidebarBtn = app.buttons["打开会话侧栏"]
        let loaded = pairTitle.waitForExistence(timeout: 15) || sidebarBtn.waitForExistence(timeout: 15)
        XCTAssertTrue(loaded, "ENDLINK native shell must render either pairing sheet or main console")
        saveScreenshot("native_01_launch")

        // If ENDLINK_TEST_PAIR_URL is supplied, complete pairing automatically
        if pairTitle.exists,
           let pairUrl = ProcessInfo.processInfo.environment["ENDLINK_TEST_PAIR_URL"],
           !pairUrl.isEmpty {
            let manualTab = app.buttons["手动输入"]
            if manualTab.exists { waitTap(manualTab, desc: "Manual pairing tab") }
            let pasteField = app.textFields.firstMatch
            if pasteField.waitForExistence(timeout: 5) {
                pasteField.tap()
                pasteField.typeText(pairUrl)
                let connectBtn = app.buttons["保存并连接"]
                if connectBtn.waitForExistence(timeout: 5) {
                    waitTap(connectBtn, desc: "Save and connect")
                }
            }
            XCTAssertTrue(sidebarBtn.waitForExistence(timeout: 15), "Main chat header must appear after pairing")
            saveScreenshot("native_02_paired_chat")
        }

        if sidebarBtn.exists {
            // Open drawer & navigate to Settings
            waitTap(sidebarBtn, desc: "Open session drawer")
            let settingsBtn = app.buttons["打开设置"]
            if settingsBtn.waitForExistence(timeout: 6) {
                waitTap(settingsBtn, desc: "Open settings screen")
                let badge = app.staticTexts["NATIVE"].exists || app.staticTexts["PWA"].exists
                XCTAssertTrue(badge || app.buttons["返回上一页"].waitForExistence(timeout: 6), "Settings screen must render")
                saveScreenshot("native_03_settings")
                let backBtn = app.buttons["返回上一页"]
                if backBtn.exists { waitTap(backBtn, desc: "Back from settings") }
            }
        }
    }

    // =========================================================================
    // SUITE 2: Home Screen Standalone PWA ("ENDLINK" Safari WebClip) Smoke E2E
    // =========================================================================
    func test02_StandalonePWA_Smoke() throws {
        guard ProcessInfo.processInfo.environment["ENDLINK_RUN_PWA_UITEST"] == "1" else {
            throw XCTSkip("Set ENDLINK_RUN_PWA_UITEST=1 to run Home Screen WebClip E2E")
        }
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        springboard.activate()
        sleep(1)

        var icon = springboard.icons["ENDLINK"]
        var swipes = 0
        while (!icon.exists || !icon.isHittable) && swipes < 4 {
            springboard.swipeLeft()
            sleep(1)
            swipes += 1
            icon = springboard.icons["ENDLINK"]
        }
        XCTAssertTrue(icon.exists && icon.isHittable, "ENDLINK WebClip icon must exist on SpringBoard")
        icon.tap()

        let webapp = XCUIApplication(bundleIdentifier: "com.apple.webapp")
        let sidebarBtn = webapp.buttons["打开会话侧栏"]
        XCTAssertTrue(sidebarBtn.waitForExistence(timeout: 15), "ENDLINK PWA chat header must load")
        saveScreenshot("pwa_01_chat")
    }
}
