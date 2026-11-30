import Cocoa
import Foundation
import WebKit

private let reopenNotificationName = Notification.Name("com.sharedagent.bridge.reopen")

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
  private let port = 3847
  private let host = "127.0.0.1"
  private lazy var dashboardURL = URL(string: "http://\(host):\(port)")!

  private var statusItem: NSStatusItem!
  private var statusMenuItem: NSMenuItem!
  private var toggleServerMenuItem: NSMenuItem!
  private var restartMenuItem: NSMenuItem!

  private var mainWindow: NSWindow?
  private var webView: WKWebView?
  private var hasLoadedDashboard = false

  private var serverProcess: Process?
  private var externalServerDetected = false
  private var healthTimer: Timer?

  private lazy var logFileURL: URL = {
    let logsDir = FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent("Library/Logs/AgentBridge", isDirectory: true)
    try? FileManager.default.createDirectory(at: logsDir, withIntermediateDirectories: true)
    return logsDir.appendingPathComponent("server.log")
  }()

  func applicationDidFinishLaunching(_ notification: Notification) {
    // Prevent duplicate instances: ask existing instance to bring its native window to front and exit.
    if let bundleId = Bundle.main.bundleIdentifier {
      let others = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
        .filter { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier }
      if !others.isEmpty {
        DistributedNotificationCenter.default().postNotificationName(
          reopenNotificationName,
          object: nil,
          userInfo: nil,
          deliverImmediately: true
        )
        NSApp.terminate(nil)
        return
      }
    }

    DistributedNotificationCenter.default().addObserver(
      self,
      selector: #selector(handleReopenNotification),
      name: reopenNotificationName,
      object: nil
    )

    setupMainMenu()
    setupStatusItem()
    startServerIfNeeded(openWindowWhenReady: true)

    healthTimer = Timer.scheduledTimer(withTimeInterval: 4.0, repeats: true) { [weak self] _ in
      self?.refreshStatus()
    }
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    openDashboard()
    return true
  }

  func applicationWillTerminate(_ notification: Notification) {
    DistributedNotificationCenter.default().removeObserver(self)
    healthTimer?.invalidate()
    stopOwnedServer()
  }

  @objc private func handleReopenNotification() {
    DispatchQueue.main.async { [weak self] in
      self?.openDashboard()
    }
  }

  // MARK: - Main Menu (Standard macOS Shortcuts for WKWebView)

  private func setupMainMenu() {
    let mainMenu = NSMenu()

    // App Menu
    let appMenuItem = NSMenuItem()
    let appMenu = NSMenu(title: "Agent Bridge")
    appMenu.addItem(withTitle: "关于 Agent Bridge", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
    appMenu.addItem(.separator())
    let hideItem = NSMenuItem(title: "隐藏 Agent Bridge", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
    appMenu.addItem(hideItem)
    let hideOthersItem = NSMenuItem(title: "隐藏其他", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
    hideOthersItem.keyEquivalentModifierMask = [.command, .option]
    appMenu.addItem(hideOthersItem)
    appMenu.addItem(withTitle: "全部显示", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
    appMenu.addItem(.separator())
    let quitItem = NSMenuItem(title: "退出 Agent Bridge", action: #selector(quitApp), keyEquivalent: "q")
    quitItem.target = self
    appMenu.addItem(quitItem)
    appMenuItem.submenu = appMenu
    mainMenu.addItem(appMenuItem)

    // Edit Menu (essential for Cmd+C/V/X/A/Z inside WKWebView)
    let editMenuItem = NSMenuItem()
    let editMenu = NSMenu(title: "编辑")
    editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
    let redoItem = NSMenuItem(title: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
    redoItem.keyEquivalentModifierMask = [.command, .shift]
    editMenu.addItem(redoItem)
    editMenu.addItem(.separator())
    editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    editMenuItem.submenu = editMenu
    mainMenu.addItem(editMenuItem)

    // View Menu
    let viewMenuItem = NSMenuItem()
    let viewMenu = NSMenu(title: "显示")
    let reloadItem = NSMenuItem(title: "重新加载页面", action: #selector(reloadDashboard), keyEquivalent: "r")
    reloadItem.target = self
    viewMenu.addItem(reloadItem)
    let openInBrowserItem = NSMenuItem(title: "在浏览器中打开", action: #selector(openInBrowser), keyEquivalent: "O")
    openInBrowserItem.keyEquivalentModifierMask = [.command, .shift]
    openInBrowserItem.target = self
    viewMenu.addItem(openInBrowserItem)
    viewMenu.addItem(.separator())
    let zoomInItem = NSMenuItem(title: "放大", action: #selector(zoomIn), keyEquivalent: "+")
    zoomInItem.target = self
    viewMenu.addItem(zoomInItem)
    let zoomOutItem = NSMenuItem(title: "缩小", action: #selector(zoomOut), keyEquivalent: "-")
    zoomOutItem.target = self
    viewMenu.addItem(zoomOutItem)
    let resetZoomItem = NSMenuItem(title: "实际大小", action: #selector(resetZoom), keyEquivalent: "0")
    resetZoomItem.target = self
    viewMenu.addItem(resetZoomItem)
    viewMenuItem.submenu = viewMenu
    mainMenu.addItem(viewMenuItem)

    // Window Menu
    let windowMenuItem = NSMenuItem()
    let windowMenu = NSMenu(title: "窗口")
    windowMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
    windowMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    windowMenuItem.submenu = windowMenu
    mainMenu.addItem(windowMenuItem)

    NSApp.mainMenu = mainMenu
    NSApp.windowsMenu = windowMenu
  }

  // MARK: - Status Bar UI

  private func setupStatusItem() {
    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    if let button = statusItem.button {
      if let symbol = NSImage(systemSymbolName: "arrow.triangle.2.circlepath", accessibilityDescription: "Agent Bridge") {
        symbol.isTemplate = true
        button.image = symbol
      } else {
        button.title = "AB"
      }
      button.toolTip = "Agent Bridge"
    }

    let menu = NSMenu()

    statusMenuItem = NSMenuItem(title: "状态：正在启动…", action: nil, keyEquivalent: "")
    statusMenuItem.isEnabled = false
    menu.addItem(statusMenuItem)

    menu.addItem(.separator())

    let openItem = NSMenuItem(title: "打开控制台窗口", action: #selector(openDashboard), keyEquivalent: "o")
    openItem.target = self
    menu.addItem(openItem)

    let browserItem = NSMenuItem(title: "在浏览器中打开", action: #selector(openInBrowser), keyEquivalent: "")
    browserItem.target = self
    menu.addItem(browserItem)

    menu.addItem(.separator())

    toggleServerMenuItem = NSMenuItem(title: "停止后台服务", action: #selector(toggleServer), keyEquivalent: "")
    toggleServerMenuItem.target = self
    menu.addItem(toggleServerMenuItem)

    restartMenuItem = NSMenuItem(title: "重启后台服务", action: #selector(restartServer), keyEquivalent: "")
    restartMenuItem.target = self
    menu.addItem(restartMenuItem)

    menu.addItem(.separator())

    let logItem = NSMenuItem(title: "查看运行日志", action: #selector(openLogFile), keyEquivalent: "l")
    logItem.target = self
    menu.addItem(logItem)

    menu.addItem(.separator())

    let quitItem = NSMenuItem(title: "退出 Agent Bridge", action: #selector(quitApp), keyEquivalent: "q")
    quitItem.target = self
    menu.addItem(quitItem)

    statusItem.menu = menu
  }

  // MARK: - Native Dashboard Window (WKWebView)

  private func ensureDashboardWindow() -> NSWindow {
    if let existing = mainWindow {
      return existing
    }

    let config = WKWebViewConfiguration()
    let userContentController = WKUserContentController()
    userContentController.add(self, name: "copyText")
    config.userContentController = userContentController
    config.preferences.setValue(true, forKey: "developerExtrasEnabled")

    let initialFrame = NSRect(x: 0, y: 0, width: 1280, height: 820)
    let webView = WKWebView(frame: initialFrame, configuration: config)
    webView.navigationDelegate = self
    webView.uiDelegate = self
    webView.autoresizingMask = [.width, .height]
    webView.allowsBackForwardNavigationGestures = false
    if #available(macOS 13.3, *) {
      webView.isInspectable = true
    }

    let window = NSWindow(
      contentRect: initialFrame,
      styleMask: [.titled, .closable, .miniaturizable, .resizable],
      backing: .buffered,
      defer: false
    )
    window.title = "Agent Bridge"
    window.minSize = NSSize(width: 960, height: 640)
    window.backgroundColor = NSColor(calibratedRed: 0.06, green: 0.07, blue: 0.09, alpha: 1.0)
    window.isReleasedWhenClosed = false
    window.delegate = self
    window.contentView = webView
    window.center()
    window.setFrameAutosaveName("AgentBridgeMainWindow")

    self.webView = webView
    self.mainWindow = window
    return window
  }

  private func showDashboardWindow(forceReload: Bool = false) {
    let window = ensureDashboardWindow()
    if !hasLoadedDashboard || forceReload {
      loadDashboardPage()
    }

    NSApp.setActivationPolicy(.regular)
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }

  private func loadDashboardPage() {
    guard let webView = webView else { return }
    let request = URLRequest(
      url: dashboardURL,
      cachePolicy: .reloadIgnoringLocalCacheData,
      timeoutInterval: 15
    )
    webView.load(request)
    hasLoadedDashboard = true
  }

  // MARK: - NSWindowDelegate

  func windowShouldClose(_ sender: NSWindow) -> Bool {
    // Keep background server running in the menu bar when closing the window.
    sender.orderOut(nil)
    NSApp.setActivationPolicy(.accessory)
    return false
  }

  // MARK: - WKScriptMessageHandler

  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    if message.name == "copyText", let text = message.body as? String {
      let pasteboard = NSPasteboard.general
      pasteboard.clearContents()
      pasteboard.setString(text, forType: .string)
    }
  }

  // MARK: - WKNavigationDelegate

  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    guard let url = navigationAction.request.url else {
      decisionHandler(.allow)
      return
    }

    let isLocalDashboard =
      (url.host == host || url.host == "localhost") &&
      (url.port == port)

    if isLocalDashboard || url.scheme == "about" {
      decisionHandler(.allow)
      return
    }

    if url.scheme == "http" || url.scheme == "https" {
      NSWorkspace.shared.open(url)
      decisionHandler(.cancel)
      return
    }

    decisionHandler(.allow)
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    let nsError = error as NSError
    if nsError.code == NSURLErrorCancelled { return }
    hasLoadedDashboard = false
  }

  // MARK: - WKUIDelegate

  func webView(
    _ webView: WKWebView,
    createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    if let url = navigationAction.request.url {
      NSWorkspace.shared.open(url)
    }
    return nil
  }

  func webView(
    _ webView: WKWebView,
    runJavaScriptAlertPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping () -> Void
  ) {
    let alert = NSAlert()
    alert.messageText = "Agent Bridge"
    alert.informativeText = message
    alert.addButton(withTitle: "好")
    alert.runModal()
    completionHandler()
  }

  func webView(
    _ webView: WKWebView,
    runJavaScriptConfirmPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping (Bool) -> Void
  ) {
    let alert = NSAlert()
    alert.messageText = "Agent Bridge"
    alert.informativeText = message
    alert.addButton(withTitle: "确定")
    alert.addButton(withTitle: "取消")
    let response = alert.runModal()
    completionHandler(response == .alertFirstButtonReturn)
  }

  func webView(
    _ webView: WKWebView,
    runJavaScriptTextInputPanelWithPrompt prompt: String,
    defaultText: String?,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping (String?) -> Void
  ) {
    let alert = NSAlert()
    alert.messageText = "Agent Bridge"
    alert.informativeText = prompt
    alert.addButton(withTitle: "确定")
    alert.addButton(withTitle: "取消")
    let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 24))
    input.stringValue = defaultText ?? ""
    alert.accessoryView = input
    let response = alert.runModal()
    completionHandler(response == .alertFirstButtonReturn ? input.stringValue : nil)
  }

  // MARK: - Actions

  @objc private func openDashboard() {
    if !isServerReachable() && serverProcess == nil {
      startServerIfNeeded(openWindowWhenReady: true)
      return
    }
    showDashboardWindow()
  }

  @objc private func openInBrowser() {
    if !isServerReachable() && serverProcess == nil {
      startServerIfNeeded(openWindowWhenReady: false)
    }
    NSWorkspace.shared.open(dashboardURL)
  }

  @objc private func reloadDashboard() {
    if webView == nil {
      openDashboard()
      return
    }
    webView?.reloadFromOrigin()
  }

  @objc private func zoomIn() {
    guard let webView = webView else { return }
    webView.pageZoom = min(webView.pageZoom + 0.1, 2.0)
  }

  @objc private func zoomOut() {
    guard let webView = webView else { return }
    webView.pageZoom = max(webView.pageZoom - 0.1, 0.7)
  }

  @objc private func resetZoom() {
    webView?.pageZoom = 1.0
  }

  @objc private func toggleServer() {
    if serverProcess?.isRunning == true {
      stopOwnedServer()
      refreshStatus()
    } else {
      startServerIfNeeded(openWindowWhenReady: false)
    }
  }

  @objc private func restartServer() {
    stopOwnedServer()
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
      self?.startServerIfNeeded(openWindowWhenReady: false) {
        if self?.mainWindow?.isVisible == true {
          self?.loadDashboardPage()
        }
      }
    }
  }

  @objc private func openLogFile() {
    if !FileManager.default.fileExists(atPath: logFileURL.path) {
      FileManager.default.createFile(atPath: logFileURL.path, contents: Data())
    }
    NSWorkspace.shared.open(logFileURL)
  }

  @objc private func quitApp() {
    stopOwnedServer()
    NSApp.terminate(nil)
  }

  // MARK: - Server Lifecycle

  private func startServerIfNeeded(openWindowWhenReady: Bool, onReady: (() -> Void)? = nil) {
    if isServerReachable() {
      externalServerDetected = (serverProcess?.isRunning != true)
      refreshStatus()
      if openWindowWhenReady {
        showDashboardWindow()
      }
      onReady?()
      return
    }

    guard let resourceURL = Bundle.main.resourceURL else {
      showErrorAlert(title: "应用包结构异常", message: "无法定位内置 Resources 目录。")
      return
    }

    let appRootURL = resourceURL.appendingPathComponent("app", isDirectory: true)
    let serverEntryURL = appRootURL.appendingPathComponent("packages/web/dist/server.js")
    guard FileManager.default.fileExists(atPath: serverEntryURL.path) else {
      showErrorAlert(
        title: "缺少服务端文件",
        message: "未找到 \(serverEntryURL.path)，请重新运行打包脚本。"
      )
      return
    }

    guard let nodePath = resolveNodeBinary() else {
      showMissingNodeAlert()
      return
    }

    let process = Process()
    process.executableURL = URL(fileURLWithPath: nodePath)
    process.arguments = ["--no-warnings", serverEntryURL.path]
    process.currentDirectoryURL = appRootURL

    var env = ProcessInfo.processInfo.environment
    env["PORT"] = String(port)
    env["HOST"] = host
    let extraPaths = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]
    let existingPath = env["PATH"] ?? ""
    env["PATH"] = (extraPaths + (existingPath.isEmpty ? [] : [existingPath])).joined(separator: ":")
    process.environment = env

    FileManager.default.createFile(atPath: logFileURL.path, contents: nil)
    if let logHandle = try? FileHandle(forWritingTo: logFileURL) {
      try? logHandle.truncate(atOffset: 0)
      process.standardOutput = logHandle
      process.standardError = logHandle
    }

    process.terminationHandler = { [weak self] _ in
      DispatchQueue.main.async {
        self?.serverProcess = nil
        self?.refreshStatus()
      }
    }

    do {
      try process.run()
      serverProcess = process
      externalServerDetected = false
      waitForServerReady(attemptsLeft: 30, openWindowWhenReady: openWindowWhenReady, onReady: onReady)
    } catch {
      showErrorAlert(title: "启动服务失败", message: error.localizedDescription)
      refreshStatus()
    }
  }

  private func waitForServerReady(attemptsLeft: Int, openWindowWhenReady: Bool, onReady: (() -> Void)? = nil) {
    if isServerReachable() {
      refreshStatus()
      if openWindowWhenReady {
        showDashboardWindow(forceReload: true)
      }
      onReady?()
      return
    }

    if attemptsLeft <= 0 || serverProcess?.isRunning != true {
      refreshStatus()
      if serverProcess?.isRunning != true {
        showErrorAlert(
          title: "后台服务意外退出",
          message: "请点击菜单栏中的「查看运行日志」排查原因。"
        )
      }
      return
    }

    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
      self?.waitForServerReady(
        attemptsLeft: attemptsLeft - 1,
        openWindowWhenReady: openWindowWhenReady,
        onReady: onReady
      )
    }
  }

  private func stopOwnedServer() {
    guard let process = serverProcess, process.isRunning else {
      serverProcess = nil
      return
    }
    process.terminate()
    process.waitUntilExit()
    serverProcess = nil
  }

  private func refreshStatus() {
    let ownedRunning = serverProcess?.isRunning == true
    let reachable = isServerReachable()

    if ownedRunning && reachable {
      statusMenuItem.title = "● 运行中 (\(host):\(port))"
      toggleServerMenuItem.title = "停止后台服务"
      toggleServerMenuItem.isEnabled = true
      restartMenuItem.isEnabled = true
    } else if reachable {
      externalServerDetected = true
      statusMenuItem.title = "● 外部服务运行中 (\(host):\(port))"
      toggleServerMenuItem.title = "启动后台服务"
      toggleServerMenuItem.isEnabled = false
      restartMenuItem.isEnabled = false
    } else {
      externalServerDetected = false
      statusMenuItem.title = "○ 已停止"
      toggleServerMenuItem.title = "启动后台服务"
      toggleServerMenuItem.isEnabled = true
      restartMenuItem.isEnabled = false
    }
  }

  private func isServerReachable() -> Bool {
    let semaphore = DispatchSemaphore(value: 0)
    var reachable = false

    var request = URLRequest(url: dashboardURL)
    request.httpMethod = "GET"
    request.timeoutInterval = 0.6

    let task = URLSession.shared.dataTask(with: request) { _, response, error in
      if error == nil, let http = response as? HTTPURLResponse, http.statusCode < 500 {
        reachable = true
      }
      semaphore.signal()
    }
    task.resume()
    _ = semaphore.wait(timeout: .now() + 0.8)
    return reachable
  }

  // MARK: - Node.js Resolution

  private func resolveNodeBinary() -> String? {
    var candidates: [String] = []

    if let bundledNode = Bundle.main.resourceURL?.appendingPathComponent("runtime/bin/node").path {
      candidates.append(bundledNode)
    }

    candidates.append(contentsOf: [
      "/opt/homebrew/bin/node",
      "/usr/local/bin/node",
      "/usr/bin/node",
    ])

    let home = FileManager.default.homeDirectoryForCurrentUser.path
    let nvmVersionsDir = "\(home)/.nvm/versions/node"
    if let versions = try? FileManager.default.contentsOfDirectory(atPath: nvmVersionsDir) {
      for version in versions.sorted().reversed() {
        candidates.append("\(nvmVersionsDir)/\(version)/bin/node")
      }
    }

    let voltaNode = "\(home)/.volta/tools/image/node"
    if let versions = try? FileManager.default.contentsOfDirectory(atPath: voltaNode) {
      for version in versions.sorted().reversed() {
        candidates.append("\(voltaNode)/\(version)/bin/node")
      }
    }

    if let shellNode = resolveNodeFromLoginShell() {
      candidates.append(shellNode)
    }

    for path in candidates where FileManager.default.isExecutableFile(atPath: path) {
      if isSupportedNodeVersion(at: path) {
        return path
      }
    }

    return nil
  }

  private func resolveNodeFromLoginShell() -> String? {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/bin/zsh")
    process.arguments = ["-l", "-c", "command -v node"]
    let pipe = Pipe()
    process.standardOutput = pipe
    process.standardError = Pipe()
    do {
      try process.run()
      process.waitUntilExit()
      guard process.terminationStatus == 0 else { return nil }
      let data = pipe.fileHandleForReading.readDataToEndOfFile()
      let output = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
      return output?.isEmpty == false ? output : nil
    } catch {
      return nil
    }
  }

  private func isSupportedNodeVersion(at path: String) -> Bool {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: path)
    process.arguments = ["-v"]
    let pipe = Pipe()
    process.standardOutput = pipe
    process.standardError = Pipe()
    do {
      try process.run()
      process.waitUntilExit()
      guard process.terminationStatus == 0 else { return false }
      let raw = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .trimmingCharacters(in: CharacterSet(charactersIn: "v")) ?? ""
      let parts = raw.split(separator: ".").compactMap { Int($0) }
      guard parts.count >= 2 else { return false }
      if parts[0] > 22 { return true }
      if parts[0] == 22 && parts[1] >= 5 { return true }
      return false
    } catch {
      return false
    }
  }

  // MARK: - Alerts

  private func showMissingNodeAlert() {
    let alert = NSAlert()
    alert.alertStyle = .warning
    alert.messageText = "需要 Node.js 22.5 或更高版本"
    alert.informativeText = "Agent Bridge 使用了 Node.js 内置 SQLite，未在本机检测到 ≥ 22.5.0 的 Node.js 运行时。"
    alert.addButton(withTitle: "前往下载 Node.js")
    alert.addButton(withTitle: "退出")
    let response = alert.runModal()
    if response == .alertFirstButtonReturn, let url = URL(string: "https://nodejs.org/") {
      NSWorkspace.shared.open(url)
    }
    NSApp.terminate(nil)
  }

  private func showErrorAlert(title: String, message: String) {
    let alert = NSAlert()
    alert.alertStyle = .critical
    alert.messageText = title
    alert.informativeText = message
    alert.addButton(withTitle: "好")
    alert.runModal()
  }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
