import Cocoa
import Foundation

final class AppDelegate: NSObject, NSApplicationDelegate {
  private let port = 3847
  private let host = "127.0.0.1"
  private lazy var dashboardURL = URL(string: "http://\(host):\(port)")!

  private var statusItem: NSStatusItem!
  private var statusMenuItem: NSMenuItem!
  private var toggleServerMenuItem: NSMenuItem!
  private var restartMenuItem: NSMenuItem!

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
    // Prevent duplicate instances: if already running, just open the dashboard and exit.
    if let bundleId = Bundle.main.bundleIdentifier {
      let others = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
        .filter { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier }
      if !others.isEmpty {
        NSWorkspace.shared.open(dashboardURL)
        NSApp.terminate(nil)
        return
      }
    }

    setupStatusItem()
    startServerIfNeeded(openBrowserWhenReady: true)

    healthTimer = Timer.scheduledTimer(withTimeInterval: 4.0, repeats: true) { [weak self] _ in
      self?.refreshStatus()
    }
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    NSWorkspace.shared.open(dashboardURL)
    return true
  }

  func applicationWillTerminate(_ notification: Notification) {
    healthTimer?.invalidate()
    stopOwnedServer()
  }

  // MARK: - UI Setup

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

    let openItem = NSMenuItem(title: "打开控制台", action: #selector(openDashboard), keyEquivalent: "o")
    openItem.target = self
    menu.addItem(openItem)

    toggleServerMenuItem = NSMenuItem(title: "停止后台服务", action: #selector(toggleServer), keyEquivalent: "")
    toggleServerMenuItem.target = self
    menu.addItem(toggleServerMenuItem)

    restartMenuItem = NSMenuItem(title: "重启后台服务", action: #selector(restartServer), keyEquivalent: "r")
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

  // MARK: - Actions

  @objc private func openDashboard() {
    if !isServerReachable() && serverProcess == nil {
      startServerIfNeeded(openBrowserWhenReady: true)
      return
    }
    NSWorkspace.shared.open(dashboardURL)
  }

  @objc private func toggleServer() {
    if serverProcess?.isRunning == true {
      stopOwnedServer()
      refreshStatus()
    } else {
      startServerIfNeeded(openBrowserWhenReady: false)
    }
  }

  @objc private func restartServer() {
    stopOwnedServer()
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
      self?.startServerIfNeeded(openBrowserWhenReady: false)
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

  private func startServerIfNeeded(openBrowserWhenReady: Bool) {
    if isServerReachable() {
      externalServerDetected = (serverProcess?.isRunning != true)
      refreshStatus()
      if openBrowserWhenReady {
        NSWorkspace.shared.open(dashboardURL)
      }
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
      waitForServerReady(attemptsLeft: 25, openBrowserWhenReady: openBrowserWhenReady)
    } catch {
      showErrorAlert(title: "启动服务失败", message: error.localizedDescription)
      refreshStatus()
    }
  }

  private func waitForServerReady(attemptsLeft: Int, openBrowserWhenReady: Bool) {
    if isServerReachable() {
      refreshStatus()
      if openBrowserWhenReady {
        NSWorkspace.shared.open(dashboardURL)
      }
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
      self?.waitForServerReady(attemptsLeft: attemptsLeft - 1, openBrowserWhenReady: openBrowserWhenReady)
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
