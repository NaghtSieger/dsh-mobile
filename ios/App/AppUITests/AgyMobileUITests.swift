import XCTest

final class AgyMobileUITests: XCTestCase {
    private let artifactDir = "/Users/raphael/.gemini/antigravity/scratch/teamwork/48e0c437-286f-467d-b930-5f4314222b22/.agents/teamwork/orchestrator/xcuitest"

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
    }

    private func dumpTree(_ app: XCUIApplication, _ name: String) {
        let path = "\(artifactDir)/\(name).txt"
        try? app.debugDescription.write(toFile: path, atomically: true, encoding: .utf8)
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
    // SUITE 1: Home Screen Standalone PWA ("AGY" fresh Safari WebClip) Full Automated E2E
    // =========================================================================
    func test01_StandalonePWA_FullE2E() throws {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        springboard.activate()
        sleep(1)

        // Prefer the real Safari-created "AGY" WebClip; fallback to "AGY PWA"
        var icon = springboard.icons["AGY"]
        if !icon.exists { icon = springboard.icons["AGY PWA"] }
        var swipes = 0
        while (!icon.exists || !icon.isHittable) && swipes < 4 {
            springboard.swipeLeft()
            sleep(1)
            swipes += 1
            icon = springboard.icons["AGY"]
            if !icon.exists { icon = springboard.icons["AGY PWA"] }
        }
        XCTAssertTrue(icon.exists && icon.isHittable, "AGY PWA icon must exist on SpringBoard")
        icon.tap()

        let webapp = XCUIApplication(bundleIdentifier: "com.apple.webapp")
        let sidebarBtn = webapp.buttons["打开会话侧栏"]
        XCTAssertTrue(sidebarBtn.waitForExistence(timeout: 15), "PWA chat header must load")

        // Wait for live sessions to hydrate
        let hostsBtn = webapp.buttons["主机管理"]
        XCTAssertTrue(hostsBtn.waitForExistence(timeout: 10))
        sleep(3)

        // 1. Assert full-screen root document (873pt below opaque 59pt status bar)
        let docRoot = webapp.otherElements["AGY Mobile · PRTS Terminal"].firstMatch
        XCTAssertTrue(docRoot.exists, "PWA document root must exist")
        XCTAssertGreaterThanOrEqual(
            docRoot.frame.height, 865.0,
            "Standalone PWA root height must fill viewport (got \(docRoot.frame.height))"
        )

        // Assert header sits strictly below iPhone 14 Pro Max 59pt status bar (not clipped & not pushed low)
        XCTAssertGreaterThanOrEqual(sidebarBtn.frame.minY, 59.0, "Header button must clear 59pt status bar")
        XCTAssertLessThanOrEqual(sidebarBtn.frame.minY, 76.0, "Header must not sit too low below status bar (got \(sidebarBtn.frame.minY))")
        XCTAssertLessThanOrEqual(sidebarBtn.frame.maxY, 108.0, "Header must stay compact like official AGY")

        // Fresh UIWebClipStatusBarStyleDefault PWA must NOT show legacy translucent blur warning
        XCTAssertFalse(webapp.buttons["忽略提示"].exists, "Fresh Default WebClip must not trigger legacy blur warning")

        // Assert bottom floating dock has proper 12px horizontal margin and clears 34pt Home Indicator
        let forkBtn = webapp.buttons["Fork 接管"]
        let sendBtn = webapp.buttons["发送"]
        if forkBtn.exists {
            XCTAssertLessThanOrEqual(forkBtn.frame.maxY, 904.0, "Fork button must clear 34pt bottom safe area (got \(forkBtn.frame.maxY))")
            XCTAssertGreaterThanOrEqual(forkBtn.frame.minY, 815.0, "Fork button should sit in floating bottom dock")
            XCTAssertLessThanOrEqual(forkBtn.frame.maxX, 412.0, "Floating dock must have horizontal side margin (got maxX \(forkBtn.frame.maxX))")
        } else if sendBtn.exists {
            XCTAssertLessThanOrEqual(sendBtn.frame.maxY, 904.0, "Send button must clear 34pt bottom safe area (got \(sendBtn.frame.maxY))")
            XCTAssertLessThanOrEqual(sendBtn.frame.maxX, 412.0, "Floating composer must have horizontal side margin (got maxX \(sendBtn.frame.maxX))")
        }
        saveScreenshot("e2e_pwa_01_chat_dark")
        dumpTree(webapp, "e2e_pwa_01_tree")

        // 2. Tap Git button (verifies IconGit is visible & GitSheet works)
        let gitBtn = webapp.buttons["查看 Git 变更"]
        if gitBtn.exists {
            waitTap(gitBtn, desc: "PWA Git button")
            sleep(1)
            let closeGit = webapp.buttons["关闭 Git 变更"]
            XCTAssertTrue(closeGit.waitForExistence(timeout: 6), "GitSheet must open")
            saveScreenshot("e2e_pwa_02_git_sheet")
            waitTap(closeGit, desc: "Close GitSheet")
            sleep(1)
        }

        // 3. Tap Hosts button -> verify HostsSheet
        waitTap(hostsBtn, desc: "PWA Hosts button")
        sleep(1)
        let closeHosts = webapp.buttons["关闭主机管理"]
        XCTAssertTrue(closeHosts.waitForExistence(timeout: 6), "HostsSheet must open")
        saveScreenshot("e2e_pwa_03_hosts_sheet")
        waitTap(closeHosts, desc: "Close HostsSheet")
        sleep(1)

        // 4. Open SessionDrawer -> verify dark drawer & switch to Light theme
        waitTap(sidebarBtn, desc: "PWA Sidebar button")
        sleep(1)
        let themeBtn = webapp.buttons["切换主题"]
        XCTAssertTrue(themeBtn.waitForExistence(timeout: 6), "SessionDrawer must open")
        saveScreenshot("e2e_pwa_04_drawer_dark")

        waitTap(themeBtn, desc: "Toggle Light Theme")
        sleep(1)
        saveScreenshot("e2e_pwa_05_drawer_light")

        // 5. Open Settings -> verify settings screen in Light theme -> switch back to Dark -> return to Chat
        waitTap(webapp.buttons["设置"], desc: "Open Settings")
        sleep(1)
        let backBtn = webapp.buttons["返回对话"]
        XCTAssertTrue(backBtn.waitForExistence(timeout: 6), "SettingsScreen must open")
        saveScreenshot("e2e_pwa_06_settings_light")

        let darkThemeBtn = webapp.buttons["终端暗"]
        if darkThemeBtn.exists {
            waitTap(darkThemeBtn, desc: "Restore Dark Theme")
            sleep(1)
        }
        waitTap(backBtn, desc: "Return to Chat from Settings")
        sleep(1)
        XCTAssertTrue(sidebarBtn.waitForExistence(timeout: 6), "Must return cleanly to Chat")
        saveScreenshot("e2e_pwa_07_chat_roundtrip")
    }

    // =========================================================================
    // SUITE 2: Native iOS App ("AGY Mobile" / dev.agy.mobile) Full E2E
    // =========================================================================
    func test02_NativeIosApp_FullE2E() throws {
        let app = XCUIApplication()
        app.launch()

        // 1. Wait for WebView to render: either Onboarding QrSheet (first launch) or Chat (if already paired)
        let pairTitle = app.staticTexts["连接 AGY 服务端"]
        let sidebarBtn = app.buttons["打开会话侧栏"]

        let appeared = pairTitle.waitForExistence(timeout: 12) || sidebarBtn.waitForExistence(timeout: 3)
        XCTAssertTrue(appeared, "Native iOS App must show Onboarding or Chat")

        if pairTitle.exists {
            saveScreenshot("e2e_ios_01_onboarding")

            // 2. Test invalid token guard (must NOT falsely succeed or dismiss modal)
            let tokenField = app.textFields.element(boundBy: 2)
            let urlField = app.textFields.element(boundBy: 1)
            if urlField.exists && tokenField.exists {
                urlField.tap()
                urlField.typeText("https://raphael-precision-7920-tower.tail942687.ts.net")
                tokenField.tap()
                tokenField.typeText("invalid-token-0000")
                let connectBtn = app.buttons["保存并连接"]
                waitTap(connectBtn, desc: "Submit invalid token")
                let errBanner = app.staticTexts.containing(NSPredicate(format: "label CONTAINS '无法验证'")).firstMatch
                XCTAssertTrue(errBanner.waitForExistence(timeout: 10), "Invalid token must show inline error")
                saveScreenshot("e2e_ios_02_invalid_token_guard")
            }

            // 3. Pair via real manual paste / deep link from environment
            let pairUrl = ProcessInfo.processInfo.environment["AGY_TEST_PAIR_URL"]
                ?? ProcessInfo.processInfo.environment["SIMCTL_CHILD_AGY_TEST_PAIR_URL"]
                ?? ""
            XCTAssertFalse(pairUrl.isEmpty, "AGY_TEST_PAIR_URL must be supplied for automated pairing")

            let pasteField = app.textFields.element(boundBy: 0)
            XCTAssertTrue(pasteField.waitForExistence(timeout: 5))
            pasteField.tap()
            pasteField.typeText(pairUrl)
            let connectBtn = app.buttons["保存并连接"]
            waitTap(connectBtn, desc: "Submit valid pairing URL")
        }

        // Wait for live Chat screen after pairing
        XCTAssertTrue(sidebarBtn.waitForExistence(timeout: 15), "Native iOS App must connect and render Chat")
        sleep(3)

        // Assert full edge-to-edge 430x932 frame in native iOS app
        XCTAssertEqual(app.windows.firstMatch.frame.width, 430.0, accuracy: 2.0)
        XCTAssertEqual(app.windows.firstMatch.frame.height, 932.0, accuracy: 2.0)

        // Assert native iOS App header aligns strictly with 59pt HIG Dynamic Island safe area
        XCTAssertGreaterThanOrEqual(sidebarBtn.frame.minY, 59.0, "Native iOS header must clear 59pt status bar")
        XCTAssertLessThanOrEqual(sidebarBtn.frame.minY, 76.0, "Native iOS header must not sit too low (got \(sidebarBtn.frame.minY))")
        XCTAssertLessThanOrEqual(sidebarBtn.frame.maxY, 108.0, "Native iOS header must stay compact")
        let iosForkBtn = app.buttons["Fork 接管"]
        let iosSendBtn = app.buttons["发送"]
        if iosForkBtn.exists {
            XCTAssertLessThanOrEqual(iosForkBtn.frame.maxY, 904.0, "Native iOS Fork button must clear 34pt bottom safe area")
            XCTAssertLessThanOrEqual(iosForkBtn.frame.maxX, 412.0, "Native iOS floating dock must have horizontal side margin")
        } else if iosSendBtn.exists {
            XCTAssertLessThanOrEqual(iosSendBtn.frame.maxY, 904.0, "Native iOS Send button must clear 34pt bottom safe area")
            XCTAssertLessThanOrEqual(iosSendBtn.frame.maxX, 412.0, "Native iOS floating composer must have horizontal side margin")
        }
        saveScreenshot("e2e_ios_03_chat_dark")
        dumpTree(app, "e2e_ios_03_tree")

        // 4. Test GitSheet in native iOS App
        let gitBtn = app.buttons["查看 Git 变更"]
        if gitBtn.exists {
            waitTap(gitBtn, desc: "iOS Git button")
            sleep(1)
            let closeGit = app.buttons["关闭 Git 变更"]
            XCTAssertTrue(closeGit.waitForExistence(timeout: 6), "iOS GitSheet must open")
            saveScreenshot("e2e_ios_04_git_sheet")
            waitTap(closeGit, desc: "Close iOS GitSheet")
            sleep(1)
        }

        // 5. Test HostsSheet in native iOS App
        waitTap(app.buttons["主机管理"], desc: "iOS Hosts button")
        sleep(1)
        let closeHosts = app.buttons["关闭主机管理"]
        XCTAssertTrue(closeHosts.waitForExistence(timeout: 6), "iOS HostsSheet must open")
        saveScreenshot("e2e_ios_05_hosts_sheet")
        waitTap(closeHosts, desc: "Close iOS HostsSheet")
        sleep(1)

        // 6. Test SessionDrawer + Search + NewSessionSheet
        waitTap(sidebarBtn, desc: "iOS Sidebar button")
        sleep(1)
        XCTAssertTrue(app.buttons["切换主题"].waitForExistence(timeout: 6))
        saveScreenshot("e2e_ios_06_drawer_dark")

        let newSessionBtn = app.buttons.containing(NSPredicate(format: "label CONTAINS '新会话'")).firstMatch
        waitTap(newSessionBtn, desc: "Open NewSessionSheet")
        sleep(1)
        let closeNew = app.buttons["关闭新建会话面板"]
        XCTAssertTrue(closeNew.waitForExistence(timeout: 6), "NewSessionSheet must open")
        saveScreenshot("e2e_ios_07_new_session_sheet")
        waitTap(closeNew, desc: "Close NewSessionSheet")
        sleep(1)

        // 7. Test SettingsScreen in native iOS App: verify IOS badge + Light theme + inline Rotate Token confirm
        waitTap(app.buttons["设置"], desc: "Open iOS Settings")
        sleep(1)
        XCTAssertTrue(app.staticTexts["IOS"].waitForExistence(timeout: 6), "Native iOS App must show IOS badge")
        let lightBtn = app.buttons["档案亮"]
        waitTap(lightBtn, desc: "Switch Native iOS App to Rhine Archive Light")
        sleep(1)
        saveScreenshot("e2e_ios_08_settings_light")

        // Return to Chat in Light theme
        waitTap(app.buttons["返回对话"], desc: "Return to Chat in Light theme")
        sleep(1)
        saveScreenshot("e2e_ios_09_chat_light")

        // 8. Test Landscape orientation safe-area handling
        XCUIDevice.shared.orientation = .landscapeLeft
        sleep(2)
        saveScreenshot("e2e_ios_10_landscape_light")

        // Restore Portrait & Dark theme
        XCUIDevice.shared.orientation = .portrait
        sleep(1)
        waitTap(sidebarBtn, desc: "Open sidebar to restore dark theme")
        sleep(1)
        waitTap(app.buttons["切换主题"], desc: "Restore Dark theme")
        sleep(1)
        // Close drawer via backdrop tap so app ends cleanly on Dark Chat
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.94, dy: 0.5)).tap()
        sleep(1)

        // 9. Verify Home Screen custom PRTS AppIcon
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        springboard.activate()
        sleep(1)
        var appIcon = springboard.icons["AGY Mobile"]
        var tries = 0
        while (!appIcon.exists || !appIcon.isHittable) && tries < 4 {
            springboard.swipeLeft()
            sleep(1)
            tries += 1
            appIcon = springboard.icons["AGY Mobile"]
        }
        XCTAssertTrue(appIcon.exists, "AGY Mobile native app icon must be installed on Home Screen")
        saveScreenshot("e2e_ios_11_home_icon")
    }

    // =========================================================================
    // SUITE 3: Edge Cases — Legacy Translucent WebClip Banner, Editable Composer + iOS Accessory Bar, Landscape Drawer Safe Area
    // =========================================================================
    func test03_EdgeCases_LegacyBlur_Composer_Landscape() throws {
        let acpTitle = ProcessInfo.processInfo.environment["AGY_TEST_ACP_TITLE"]
            ?? ProcessInfo.processInfo.environment["SIMCTL_CHILD_AGY_TEST_ACP_TITLE"]
            ?? "__e2e_keyboard_probe__"

        // 1. Legacy Translucent WebClip ("AGY PWA" with UIWebClipStatusBarStyleLegacyBlackTranslucent)
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        springboard.activate()
        sleep(1)
        var legacyIcon = springboard.icons["AGY PWA"]
        var swipes = 0
        while (!legacyIcon.exists || !legacyIcon.isHittable) && swipes < 4 {
            springboard.swipeLeft()
            sleep(1)
            swipes += 1
            legacyIcon = springboard.icons["AGY PWA"]
        }
        XCTAssertTrue(legacyIcon.exists && legacyIcon.isHittable, "Legacy AGY PWA icon must exist for legacy blur test")
        legacyIcon.tap()
        let legacyWebapp = XCUIApplication(bundleIdentifier: "com.apple.webapp")
        XCTAssertTrue(legacyWebapp.buttons["打开会话侧栏"].waitForExistence(timeout: 15), "Legacy PWA header must load")
        sleep(3)
        saveScreenshot("verify_01_legacy_pwa_banner")
        dumpTree(legacyWebapp, "verify_01_legacy_tree")

        // Legacy BlackTranslucent WebClip must stay clean (no intrusive top banner) AND fill full 932pt height
        // so the bottom floating dock sits at Official AGY height (~894pt) instead of floating 94pt above bottom.
        XCTAssertFalse(legacyWebapp.buttons["忽略提示"].exists, "Intrusive legacy banner must be removed from chat UI")
        let legacyForkBtn = legacyWebapp.buttons["Fork 接管"]
        let legacySendBtn = legacyWebapp.buttons["发送"]
        if legacyForkBtn.exists {
            XCTAssertGreaterThanOrEqual(legacyForkBtn.frame.maxY, 865.0, "Legacy WebClip bottom dock must not float high with 59pt gap (got \(legacyForkBtn.frame.maxY))")
            XCTAssertLessThanOrEqual(legacyForkBtn.frame.maxY, 912.0, "Legacy WebClip bottom dock must clear bottom safe area (got \(legacyForkBtn.frame.maxY))")
        } else if legacySendBtn.exists {
            XCTAssertGreaterThanOrEqual(legacySendBtn.frame.maxY, 865.0, "Legacy WebClip Composer must not float high with 59pt gap (got \(legacySendBtn.frame.maxY))")
            XCTAssertLessThanOrEqual(legacySendBtn.frame.maxY, 912.0, "Legacy WebClip Composer must clear bottom safe area (got \(legacySendBtn.frame.maxY))")
        }

        // 2. Fresh Default Standalone PWA ("AGY") + Editable ACP Composer + Floating Accessory Bar (^ v ✓) + Slash Popup
        springboard.activate()
        sleep(1)
        var freshIcon = springboard.icons["AGY"]
        swipes = 0
        while (!freshIcon.exists || !freshIcon.isHittable) && swipes < 4 {
            springboard.swipeRight()
            sleep(1)
            swipes += 1
            freshIcon = springboard.icons["AGY"]
        }
        if !freshIcon.exists || !freshIcon.isHittable {
            swipes = 0
            while (!freshIcon.exists || !freshIcon.isHittable) && swipes < 4 {
                springboard.swipeLeft()
                sleep(1)
                swipes += 1
                freshIcon = springboard.icons["AGY"]
            }
        }
        XCTAssertTrue(freshIcon.exists && freshIcon.isHittable, "Fresh AGY icon must exist")
        freshIcon.tap()

        let webapp = XCUIApplication(bundleIdentifier: "com.apple.webapp")
        let sidebarBtn = webapp.buttons["打开会话侧栏"]
        XCTAssertTrue(sidebarBtn.waitForExistence(timeout: 15), "Fresh PWA header must load")
        sleep(2)
        // Fresh Default WebClip must NEVER trigger the legacy blur warning
        XCTAssertFalse(webapp.buttons["忽略提示"].exists, "Fresh Default WebClip must NOT show legacy blur warning")

        waitTap(sidebarBtn, desc: "PWA open drawer for ACP session")
        sleep(1)
        let acpRow = webapp.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", acpTitle)).firstMatch
        XCTAssertTrue(acpRow.waitForExistence(timeout: 8), "Temp ACP session must appear in PWA drawer")
        waitTap(acpRow, desc: "Select ACP session in PWA")
        sleep(2)

        let pwaSendBtn = webapp.buttons["发送"]
        XCTAssertTrue(pwaSendBtn.waitForExistence(timeout: 6), "Composer Send button must exist")
        XCTAssertLessThanOrEqual(pwaSendBtn.frame.maxY, 904.0, "Unfocused Composer must clear 34pt Home Indicator")
        XCTAssertLessThanOrEqual(pwaSendBtn.frame.maxX, 412.0, "Composer must have 12px horizontal margin")
        saveScreenshot("verify_02_pwa_composer_closed")

        let pwaInput = webapp.textViews.firstMatch
        XCTAssertTrue(pwaInput.waitForExistence(timeout: 6), "Composer textarea must exist")
        pwaInput.tap()
        sleep(1)
        pwaInput.typeText("hello")
        sleep(1)
        saveScreenshot("verify_03_pwa_composer_focused")
        dumpTree(webapp, "verify_03_pwa_focused_tree")

        // STRICT: Composer row 2 buttons MUST lift cleanly above the ~58pt iOS 27 floating (^ v ✓) accessory bar (y ~874pt)
        XCTAssertLessThanOrEqual(
            pwaSendBtn.frame.maxY, 870.0,
            "Focused PWA Composer Send button must lift above floating iOS accessory bar (got maxY \(pwaSendBtn.frame.maxY))"
        )

        let pwaSlashBtn = webapp.buttons["斜杠指令"]
        XCTAssertTrue(pwaSlashBtn.exists && pwaSlashBtn.frame.maxY <= 870.0, "Slash button must sit clear of accessory bar")
        waitTap(pwaSlashBtn, desc: "Tap Slash Command button while focused")
        sleep(1)
        let closeSlashBtn = webapp.buttons["关闭斜杠指令面板"]
        XCTAssertTrue(closeSlashBtn.waitForExistence(timeout: 5), "Slash command popup MUST open unobstructed above accessory bar")
        saveScreenshot("verify_04_pwa_slash_open")
        waitTap(closeSlashBtn, desc: "Close Slash Command popup")

        // 3. Native iOS App + Editable ACP Composer + Slash Popup + LandscapeLeft SessionDrawer Dynamic Island Safe Area
        let app = XCUIApplication()
        app.launch()
        let iosSidebar = app.buttons["打开会话侧栏"]
        XCTAssertTrue(iosSidebar.waitForExistence(timeout: 15), "Native iOS App must load")
        sleep(2)
        waitTap(iosSidebar, desc: "iOS open drawer for ACP session")
        sleep(1)
        let iosAcpRow = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", acpTitle)).firstMatch
        XCTAssertTrue(iosAcpRow.waitForExistence(timeout: 8), "Temp ACP session must appear in iOS drawer")
        waitTap(iosAcpRow, desc: "Select ACP session in iOS")
        sleep(2)

        let iosInput = app.textViews.firstMatch
        XCTAssertTrue(iosInput.waitForExistence(timeout: 6))
        iosInput.tap()
        sleep(1)
        iosInput.typeText("hello")
        sleep(1)
        let iosSlashBtn = app.buttons["斜杠指令"]
        waitTap(iosSlashBtn, desc: "iOS Slash button")
        sleep(1)
        let iosCloseSlash = app.buttons["关闭斜杠指令面板"]
        XCTAssertTrue(iosCloseSlash.waitForExistence(timeout: 5), "iOS Slash popup must open")
        saveScreenshot("verify_05_ios_slash_open")
        waitTap(iosCloseSlash, desc: "Close iOS Slash popup")
        sleep(1)

        // LandscapeLeft SessionDrawer safe-area check (must clear 59pt Dynamic Island on left edge)
        XCUIDevice.shared.orientation = .landscapeLeft
        sleep(2)
        waitTap(iosSidebar, desc: "iOS open drawer in landscapeLeft")
        sleep(1)
        saveScreenshot("verify_06_ios_drawer_landscape")
        dumpTree(app, "verify_06_ios_drawer_landscape_tree")

        let allTab = app.buttons["全部"]
        XCTAssertTrue(allTab.waitForExistence(timeout: 5))
        XCTAssertGreaterThanOrEqual(
            allTab.frame.minX, 59.0,
            "Landscape SessionDrawer '全部' tab must clear 59pt Dynamic Island (got minX \(allTab.frame.minX))"
        )
        let drawerNewBtn = app.buttons.containing(NSPredicate(format: "label CONTAINS '新会话'")).firstMatch
        XCTAssertTrue(drawerNewBtn.exists)
        XCTAssertGreaterThanOrEqual(
            drawerNewBtn.frame.minX, 59.0,
            "Landscape SessionDrawer '新会话' button must clear 59pt Dynamic Island (got minX \(drawerNewBtn.frame.minX))"
        )
        XCUIDevice.shared.orientation = .portrait
        sleep(1)
    }

    // =========================================================================
    // SUITE 4: Official AGY Web 1:1 Feature Parity (Home, Pinned/Idle, Plugins+MCP,
    //          Model+ThinkingLevel+Mode, @Mentions, Session Actions, Artifacts, No Forced Fork)
    // =========================================================================
    func test04_OfficialAgyWeb_1to1_FeatureParity() throws {
        // Test inside fresh Standalone PWA ("AGY") first
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        springboard.activate()
        sleep(1)
        var freshIcon = springboard.icons["AGY"]
        var swipes = 0
        while (!freshIcon.exists || !freshIcon.isHittable) && swipes < 4 {
            springboard.swipeLeft()
            sleep(1)
            swipes += 1
            freshIcon = springboard.icons["AGY"]
        }
        if !freshIcon.exists || !freshIcon.isHittable {
            swipes = 0
            while (!freshIcon.exists || !freshIcon.isHittable) && swipes < 4 {
                springboard.swipeRight()
                sleep(1)
                swipes += 1
                freshIcon = springboard.icons["AGY"]
            }
        }
        XCTAssertTrue(freshIcon.exists && freshIcon.isHittable, "Fresh AGY icon must exist")
        freshIcon.tap()

        let webapp = XCUIApplication(bundleIdentifier: "com.apple.webapp")
        let sidebarBtn = webapp.buttons["打开会话侧栏"]
        XCTAssertTrue(sidebarBtn.waitForExistence(timeout: 15), "PWA chat must load")
        sleep(3)

        // 1. Verify NO forced "Fork 接管" blocker — Composer Send button is directly available!
        XCTAssertFalse(webapp.buttons["Fork 接管"].exists, "Forced Fork blocker must be eliminated")
        XCTAssertTrue(webapp.buttons["发送"].waitForExistence(timeout: 6), "Interactive Composer must be directly visible")

        // 2. Test @ Mentions popup (files + conversations)
        let mentionBtn = webapp.buttons["引用文件或会话"]
        waitTap(mentionBtn, desc: "Open @ Mentions popup")
        sleep(1)
        let closeMention = webapp.buttons["关闭提及面板"]
        XCTAssertTrue(closeMention.waitForExistence(timeout: 6), "@ Mentions popup must open")
        saveScreenshot("verify_official_04_mentions_popup")
        waitTap(closeMention, desc: "Close @ Mentions popup")
        sleep(1)

        // 3. Test Session Actions Menu (...) & Artifacts Sheet
        let moreBtn = webapp.buttons["会话操作"]
        if moreBtn.exists {
            waitTap(moreBtn, desc: "Open Session Actions menu")
            sleep(1)
            let artifactsItem = webapp.buttons["查看会话制品 (Artifacts)"]
            XCTAssertTrue(artifactsItem.waitForExistence(timeout: 6), "Session menu must include Artifacts")
            saveScreenshot("verify_official_05_session_menu")
            waitTap(artifactsItem, desc: "Open Artifacts sheet")
            sleep(1)
            let closeArt = webapp.buttons["关闭制品面板"]
            XCTAssertTrue(closeArt.waitForExistence(timeout: 6), "ArtifactsSheet must open")
            saveScreenshot("verify_official_06_artifacts_sheet")
            waitTap(closeArt, desc: "Close ArtifactsSheet")
            sleep(1)
        }

        // 4. Open Official AGY Home Screen (Pinned / Idle / Filters / Plugins & MCP / Live Home Composer)
        let homeBtn = webapp.buttons["所有会话首页"]
        waitTap(homeBtn, desc: "Navigate to Official AGY Home Screen")
        sleep(2)
        let pluginsRow = webapp.buttons["打开插件与 MCP"]
        XCTAssertTrue(pluginsRow.waitForExistence(timeout: 6), "HomeScreen must show Plugins & MCP row")
        XCTAssertTrue(webapp.buttons["发送"].exists, "HomeScreen must include live instant Composer")
        saveScreenshot("verify_official_01_home_dark")

        // 5. Open Model + Thinking Level + Agent Mode (including Turbo!) Sheet directly from Home Screen
        let modelBtn = webapp.buttons["切换模型与思考强度"]
        waitTap(modelBtn, desc: "Open Model + Effort + Mode Sheet from Home")
        sleep(1)
        let closeModel = webapp.buttons["关闭模型面板"]
        XCTAssertTrue(closeModel.waitForExistence(timeout: 6), "ModelSheet must open from HomeScreen")
        XCTAssertTrue(webapp.staticTexts["THINKING LEVEL · 思考强度"].exists, "Thinking Level selector must exist")
        XCTAssertTrue(webapp.staticTexts["AGENT 模式"].exists, "Agent Mode selector must exist")
        let turboModeBtn = webapp.buttons.containing(NSPredicate(format: "label CONTAINS 'Turbo'")).firstMatch
        XCTAssertTrue(turboModeBtn.waitForExistence(timeout: 4), "⚡ Turbo mode option must exist in ModelSheet")
        waitTap(turboModeBtn, desc: "Select ⚡ Turbo mode in ModelSheet")
        sleep(1)
        saveScreenshot("verify_official_03_model_effort")
        waitTap(closeModel, desc: "Close ModelSheet")
        sleep(1)
        let turboBadge = webapp.buttons["Turbo 模式已开启"]
        XCTAssertTrue(turboBadge.waitForExistence(timeout: 5), "Composer must display ⚡ Turbo indicator pill when Turbo is active")
        // Restore Default mode cleanly so test leaves state untouched
        waitTap(turboBadge, desc: "Re-open ModelSheet via Turbo pill")
        sleep(1)
        let defaultModeBtn = webapp.buttons.containing(NSPredicate(format: "label CONTAINS 'Default'")).firstMatch
        if defaultModeBtn.waitForExistence(timeout: 4) {
            waitTap(defaultModeBtn, desc: "Restore Default mode")
            sleep(1)
        }
        waitTap(closeModel, desc: "Close ModelSheet after restoring Default")
        sleep(1)

        // 6. Open dedicated Plugins & MCP screen from Home
        waitTap(pluginsRow, desc: "Open Plugins & MCP screen")
        sleep(2)
        let backHomeBtn = webapp.buttons["返回首页"]
        XCTAssertTrue(backHomeBtn.waitForExistence(timeout: 6), "PluginsScreen must open")
        saveScreenshot("verify_official_02_plugins_mcp")
        waitTap(backHomeBtn, desc: "Return to HomeScreen")
        sleep(1)
        XCTAssertTrue(pluginsRow.waitForExistence(timeout: 6), "Must return cleanly to HomeScreen")
    }

    private func findElement(in app: XCUIApplication, label: String) -> XCUIElement {
        let pred = NSPredicate(format: "label == %@ OR identifier == %@", label, label)
        return app.descendants(matching: .any).matching(pred).firstMatch
    }

    private func scrollDownUntilHittable(_ el: XCUIElement, in app: XCUIApplication, maxSwipes: Int = 5) {
        var swipes = 0
        while (!el.exists || !el.isHittable) && swipes < maxSwipes {
            app.swipeUp()
            usleep(450_000)
            swipes += 1
        }
    }

    private func launchWebClip(_ name: String) -> XCUIApplication {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        springboard.activate()
        sleep(1)
        var icon = springboard.icons[name]
        var swipes = 0
        while (!icon.exists || !icon.isHittable) && swipes < 4 {
            springboard.swipeLeft()
            sleep(1)
            swipes += 1
            icon = springboard.icons[name]
        }
        if !icon.exists || !icon.isHittable {
            swipes = 0
            while (!icon.exists || !icon.isHittable) && swipes < 4 {
                springboard.swipeRight()
                sleep(1)
                swipes += 1
                icon = springboard.icons[name]
            }
        }
        XCTAssertTrue(icon.exists && icon.isHittable, "\(name) WebClip icon must exist on SpringBoard")
        icon.tap()
        return XCUIApplication(bundleIdentifier: "com.apple.webapp")
    }

    private func verifyParitySurface(in app: XCUIApplication, prefix: String) {
        let sidebarBtn = app.buttons["打开会话侧栏"]
        let cmdBtn = app.buttons["全局命令面板"]
        let backHomeBtn = app.buttons["返回首页"]
        let backChatBtn = app.buttons["返回对话"]

        let loaded = sidebarBtn.waitForExistence(timeout: 15)
            || cmdBtn.waitForExistence(timeout: 2)
            || backHomeBtn.waitForExistence(timeout: 2)
            || backChatBtn.waitForExistence(timeout: 2)
        XCTAssertTrue(loaded, "\(prefix): app must finish loading")
        sleep(2)

        // Normalize starting screen to HomeScreen
        if backHomeBtn.exists {
            waitTap(backHomeBtn, desc: "\(prefix): return to Home from Plugins")
            sleep(1)
        } else if backChatBtn.exists {
            waitTap(backChatBtn, desc: "\(prefix): return to Chat from Settings")
            sleep(1)
        }
        if sidebarBtn.exists {
            waitTap(app.buttons["所有会话首页"], desc: "\(prefix): open HomeScreen")
            sleep(1)
        }

        // 1. Home: Command Palette, Inbox/Feeds, Running Tasks, Automations, Sort/GroupBy, New Group, Mark All Read
        XCTAssertTrue(cmdBtn.waitForExistence(timeout: 8), "\(prefix): Home command palette button must exist")
        waitTap(cmdBtn, desc: "\(prefix): open CommandPalette")
        sleep(1)
        let closeCmd = app.buttons["关闭命令面板"]
        XCTAssertTrue(closeCmd.waitForExistence(timeout: 6), "\(prefix): CommandPalette must open")
        saveScreenshot("\(prefix)_01_command_palette")
        waitTap(closeCmd, desc: "\(prefix): close CommandPalette")
        sleep(1)

        let feedsBtn = app.buttons["收件箱动态"]
        waitTap(feedsBtn, desc: "\(prefix): open FeedsSheet")
        sleep(1)
        let closeFeeds = app.buttons["关闭收件箱面板"]
        XCTAssertTrue(closeFeeds.waitForExistence(timeout: 6), "\(prefix): FeedsSheet must open")
        saveScreenshot("\(prefix)_02_feeds_sheet")
        waitTap(closeFeeds, desc: "\(prefix): close FeedsSheet")
        sleep(1)

        let runningBtn = app.buttons["运行中任务"]
        waitTap(runningBtn, desc: "\(prefix): open RunningTasksSheet")
        sleep(1)
        let closeRunning = app.buttons["关闭运行中任务面板"]
        XCTAssertTrue(closeRunning.waitForExistence(timeout: 6), "\(prefix): RunningTasksSheet must open")
        saveScreenshot("\(prefix)_03_running_tasks")
        waitTap(closeRunning, desc: "\(prefix): close RunningTasksSheet")
        sleep(1)

        let sortSelect = findElement(in: app, label: "排序方式")
        XCTAssertTrue(sortSelect.waitForExistence(timeout: 5), "\(prefix): Home sort selector must exist")
        let groupSelect = findElement(in: app, label: "分组方式")
        XCTAssertTrue(groupSelect.waitForExistence(timeout: 5), "\(prefix): Home groupBy selector must exist")

        let newGroupBtn = app.buttons["新建会话分组"]
        XCTAssertTrue(newGroupBtn.waitForExistence(timeout: 5), "\(prefix): New group button must exist")
        waitTap(newGroupBtn, desc: "\(prefix): toggle new group form")
        usleep(400_000)
        waitTap(newGroupBtn, desc: "\(prefix): collapse new group form")

        let markAllReadBtn = app.buttons["全部标为已读"]
        if markAllReadBtn.exists {
            XCTAssertTrue(markAllReadBtn.isHittable, "\(prefix): Mark All Read button must be hittable when unread sessions exist")
        }

        // Automations quick tile -> Customizations hub -> back to Home
        let autoBtn = app.buttons["自动化定时任务"]
        waitTap(autoBtn, desc: "\(prefix): open Automations via Home tile")
        sleep(1)
        XCTAssertTrue(backHomeBtn.waitForExistence(timeout: 6), "\(prefix): Automations hub must open")
        saveScreenshot("\(prefix)_04_automations")
        waitTap(backHomeBtn, desc: "\(prefix): return Home from Automations")
        sleep(1)

        // 2. Customizations (Plugins / Skills / Rules / Workflows / Sidecars) & Settings (Shortcuts / Diagnostics)
        let pluginsRow = app.buttons["打开插件与 MCP"]
        waitTap(pluginsRow, desc: "\(prefix): open Customizations & Plugins")
        sleep(1)
        XCTAssertTrue(backHomeBtn.waitForExistence(timeout: 6), "\(prefix): PluginsScreen must open")
        let skillsTab = app.buttons["Skills · Rules · Workflows"]
        if skillsTab.waitForExistence(timeout: 4) {
            waitTap(skillsTab, desc: "\(prefix): switch to Skills/Rules/Workflows tab")
            sleep(1)
        }
        let sidecarsTab = app.buttons["Sidecars"]
        if sidecarsTab.waitForExistence(timeout: 4) {
            waitTap(sidecarsTab, desc: "\(prefix): switch to Sidecars tab")
            sleep(1)
        }
        saveScreenshot("\(prefix)_05_customizations")
        waitTap(backHomeBtn, desc: "\(prefix): return Home from Customizations")
        sleep(1)

        let settingsBtn = app.buttons["设置"]
        waitTap(settingsBtn, desc: "\(prefix): open Settings")
        sleep(1)
        XCTAssertTrue(backChatBtn.waitForExistence(timeout: 6), "\(prefix): SettingsScreen must open")

        let shortcutsBtn = app.buttons["快捷键一览"]
        scrollDownUntilHittable(shortcutsBtn, in: app)
        waitTap(shortcutsBtn, desc: "\(prefix): open ShortcutsModal")
        sleep(1)
        let closeShortcuts = app.buttons["关闭快捷键面板"]
        XCTAssertTrue(closeShortcuts.waitForExistence(timeout: 6), "\(prefix): ShortcutsModal must open")
        saveScreenshot("\(prefix)_06_shortcuts")
        waitTap(closeShortcuts, desc: "\(prefix): close ShortcutsModal")
        sleep(1)

        let diagBtn = app.buttons["诊断信息"]
        scrollDownUntilHittable(diagBtn, in: app)
        waitTap(diagBtn, desc: "\(prefix): open Diagnostics modal")
        sleep(1)
        let diagTitle = app.staticTexts["主机与连接诊断"]
        XCTAssertTrue(diagTitle.waitForExistence(timeout: 6), "\(prefix): Diagnostics modal must open")
        saveScreenshot("\(prefix)_07_diagnostics")
        // Dismiss diagnostics modal by tapping scrim outside centered dialog
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08)).tap()
        usleep(500_000)
        if diagTitle.exists {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.94)).tap()
            usleep(500_000)
        }

        waitTap(backChatBtn, desc: "\(prefix): return to Chat from Settings")
        sleep(1)
        XCTAssertTrue(sidebarBtn.waitForExistence(timeout: 8), "\(prefix): must return cleanly to ChatScreen")

        // 3. Chat & Composer: Turn Navigator, /btw Side Question, Attach File, Context Usage, AuxPane 5 tabs
        let navBtn = app.buttons["对话导航与搜索"]
        XCTAssertTrue(navBtn.waitForExistence(timeout: 6), "\(prefix): Turn navigator trigger must exist")
        waitTap(navBtn, desc: "\(prefix): open TurnNavigatorBar")
        sleep(1)
        let closeNav = app.buttons["关闭对话导航"]
        XCTAssertTrue(closeNav.waitForExistence(timeout: 5), "\(prefix): TurnNavigatorBar must open")
        saveScreenshot("\(prefix)_08_turn_nav")
        waitTap(closeNav, desc: "\(prefix): close TurnNavigatorBar")
        sleep(1)

        let btwBtn = app.buttons["打开旁白追问 (/btw)"]
        XCTAssertTrue(btwBtn.waitForExistence(timeout: 5), "\(prefix): /btw trigger must exist")
        waitTap(btwBtn, desc: "\(prefix): open SideQuestionPanel")
        sleep(1)
        let closeBtw = app.buttons["关闭旁白追问面板"]
        XCTAssertTrue(closeBtw.waitForExistence(timeout: 6), "\(prefix): SideQuestionPanel must open")
        saveScreenshot("\(prefix)_09_side_question")
        waitTap(closeBtw, desc: "\(prefix): close SideQuestionPanel")
        sleep(1)

        let attachFileBtn = app.buttons["附加文件"]
        XCTAssertTrue(attachFileBtn.waitForExistence(timeout: 6), "\(prefix): Composer Attach File button must exist")

        let contextUsageBtn = app.buttons["上下文用量详情"]
        if contextUsageBtn.waitForExistence(timeout: 2) {
            waitTap(contextUsageBtn, desc: "\(prefix): open ContextUsagePopover")
            sleep(1)
            let closeCtx = app.buttons["关闭上下文用量面板"]
            XCTAssertTrue(closeCtx.waitForExistence(timeout: 5), "\(prefix): ContextUsagePopover must open")
            saveScreenshot("\(prefix)_10_context_usage")
            waitTap(closeCtx, desc: "\(prefix): close ContextUsagePopover")
            sleep(1)
        }

        let auxBtn = app.buttons["打开工作区辅助面板"]
        XCTAssertTrue(auxBtn.waitForExistence(timeout: 6), "\(prefix): AuxPane trigger must exist")
        waitTap(auxBtn, desc: "\(prefix): open AuxPaneSheet")
        sleep(1)

        let filesTab = app.buttons["Files 标签"]
        let gitTab = app.buttons["Git 标签"]
        let termTab = app.buttons["Terminal 标签"]
        let artTab = app.buttons["Artifacts 标签"]
        let previewTab = app.buttons["Preview 标签"]

        XCTAssertTrue(filesTab.waitForExistence(timeout: 6), "\(prefix): AuxPane Files tab must exist")
        XCTAssertTrue(gitTab.exists, "\(prefix): AuxPane Git tab must exist")
        XCTAssertTrue(termTab.exists, "\(prefix): AuxPane Terminal tab must exist")
        XCTAssertTrue(artTab.exists, "\(prefix): AuxPane Artifacts tab must exist")
        XCTAssertTrue(previewTab.exists, "\(prefix): AuxPane Preview tab must exist")

        waitTap(gitTab, desc: "\(prefix): switch AuxPane to Git")
        usleep(400_000)
        waitTap(termTab, desc: "\(prefix): switch AuxPane to Terminal")
        usleep(400_000)
        saveScreenshot("\(prefix)_11_aux_terminal")
        waitTap(artTab, desc: "\(prefix): switch AuxPane to Artifacts")
        usleep(400_000)
        waitTap(previewTab, desc: "\(prefix): switch AuxPane to Preview")
        sleep(1)
        saveScreenshot("\(prefix)_12_aux_preview")

        let closeAux = app.buttons["关闭辅助面板"]
        XCTAssertTrue(closeAux.waitForExistence(timeout: 5), "\(prefix): AuxPane close button must exist on Preview tab")
        waitTap(closeAux, desc: "\(prefix): close AuxPaneSheet")
        sleep(1)
        XCTAssertTrue(sidebarBtn.waitForExistence(timeout: 5), "\(prefix): ChatScreen must remain intact after AuxPane close")
    }

    // =========================================================================
    // SUITE 5: Full 1:1 Parity Surfaces (AuxPane 5-Tab, Home Feeds/Running/CmdPalette/Sort/Group,
    //          Chat TurnNav/SideQuestion/ContextUsage/AttachFile, Customizations & Settings)
    // =========================================================================
    func test05_FullParity_Aux_Queue_Customizations_Feeds() throws {
        // 1. Fresh Standalone PWA ("AGY")
        let webapp = launchWebClip("AGY")
        verifyParitySurface(in: webapp, prefix: "pwa_parity")

        // 2. Native iOS App ("dev.agy.mobile")
        let app = XCUIApplication()
        app.launch()
        verifyParitySurface(in: app, prefix: "ios_parity")
    }
}
