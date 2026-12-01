// Simulator Tools.app launcher.
//
// Starts the bundled Node server (Contents/Resources/app/server.js) and opens
// its page in the default browser. Clicking the Dock icon opens the page
// again. Quitting the app stops the server, which puts every simulator back
// to normal network first.

import AppKit

private let port = 4747
private let pageURL = URL(string: "http://127.0.0.1:\(port)")!

final class AppDelegate: NSObject, NSApplicationDelegate {
  private var server: Process?
  private var quitting = false

  private let dataDir = FileManager.default
    .urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    .appendingPathComponent("Simulator Tools", isDirectory: true)
  private var capturesDir: URL { dataDir.appendingPathComponent("captures", isDirectory: true) }
  private var logURL: URL { dataDir.appendingPathComponent("server.log") }

  private var termSignal: DispatchSourceSignal?

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.mainMenu = makeMainMenu()
    // Treat `kill`, logout and shutdown like Quit, so the server can clean up.
    signal(SIGTERM, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    source.setEventHandler { NSApp.terminate(nil) }
    source.resume()
    termSignal = source
    DispatchQueue.global(qos: .userInitiated).async { self.start() }
  }

  // MARK: Server

  private func start() {
    guard xcodeInstalled() else {
      fail(
        "Xcode is required",
        "Simulator Tools controls the iOS Simulator, which comes with Xcode. Install Xcode from the App Store, open it once, then open Simulator Tools again.")
      return
    }
    if pageIsUp() {  // already running (another copy, or `npm start`)
      DispatchQueue.main.async { self.openPage() }
      return
    }
    do {
      // Start it from the main thread, whose run loop tracks when it exits.
      try DispatchQueue.main.sync { try self.launchServer() }
    } catch {
      fail("Simulator Tools couldn't start", error.localizedDescription)
      return
    }
    for _ in 0..<80 {
      if pageIsUp() {
        DispatchQueue.main.async { self.openPage() }
        return
      }
      if server?.isRunning == false { break }
      Thread.sleep(forTimeInterval: 0.25)
    }
    fail(
      "Simulator Tools couldn't start",
      "Port \(port) may be used by another app. Details are in:\n\(logURL.path)")
  }

  private func launchServer() throws {
    guard let resources = Bundle.main.resourceURL else { return }
    try FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true)
    FileManager.default.createFile(atPath: logURL.path, contents: nil)
    let log = try FileHandle(forWritingTo: logURL)

    let process = Process()
    process.executableURL = resources.appendingPathComponent("node")
    process.arguments = [resources.appendingPathComponent("app/server.js").path, "--no-open"]
    var env = ProcessInfo.processInfo.environment
    env["SIMTOOLS_DATA_DIR"] = dataDir.path
    env["SIMTOOLS_EXIT_WITH_PARENT"] = "1"
    env["PORT"] = String(port)
    env["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin" + (env["PATH"].map { ":" + $0 } ?? "")
    process.environment = env
    process.standardOutput = log
    process.standardError = log
    process.terminationHandler = { [weak self] _ in
      DispatchQueue.main.async {
        guard let self, !self.quitting else { return }
        self.fail("Simulator Tools stopped", "The server stopped unexpectedly. Details are in:\n\(self.logURL.path)")
      }
    }
    try process.run()
    server = process
  }

  private func xcodeInstalled() -> Bool {
    let check = Process()
    check.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
    check.arguments = ["simctl", "help"]
    check.standardOutput = FileHandle.nullDevice
    check.standardError = FileHandle.nullDevice
    do {
      try check.run()
      check.waitUntilExit()
      return check.terminationStatus == 0
    } catch {
      return false
    }
  }

  private func pageIsUp() -> Bool {
    var request = URLRequest(url: pageURL, timeoutInterval: 1)
    request.cachePolicy = .reloadIgnoringLocalCacheData
    let done = DispatchSemaphore(value: 0)
    var isUp = false
    URLSession.shared.dataTask(with: request) { data, response, _ in
      let ok = (response as? HTTPURLResponse)?.statusCode == 200
      isUp = ok && String(decoding: data ?? Data(), as: UTF8.self).contains("Simulator Tools")
      done.signal()
    }.resume()
    _ = done.wait(timeout: .now() + 2)
    return isUp
  }

  // MARK: Actions

  @objc func openPage() {
    NSWorkspace.shared.open(pageURL)
  }

  @objc func showCaptures() {
    try? FileManager.default.createDirectory(at: capturesDir, withIntermediateDirectories: true)
    NSWorkspace.shared.open(capturesDir)
  }

  private func fail(_ title: String, _ message: String) {
    DispatchQueue.main.async {
      NSApp.activate(ignoringOtherApps: true)
      let alert = NSAlert()
      alert.messageText = title
      alert.informativeText = message
      alert.alertStyle = .warning
      alert.runModal()
      NSApp.terminate(nil)
    }
  }

  // MARK: App lifecycle

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    openPage()
    return false
  }

  func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
    let menu = NSMenu()
    menu.addItem(withTitle: "Open in Browser", action: #selector(openPage), keyEquivalent: "")
    menu.addItem(withTitle: "Show Photos & Screenshots", action: #selector(showCaptures), keyEquivalent: "")
    return menu
  }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    guard let process = server, process.isRunning else { return .terminateNow }
    quitting = true
    process.terminate()  // SIGTERM: the server resets the simulators, then exits
    // The app has no windows, so simply wait here (at most 12 seconds).
    let deadline = Date().addingTimeInterval(12)
    while process.isRunning && Date() < deadline {
      RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.1))
    }
    if process.isRunning { kill(process.processIdentifier, SIGKILL) }
    return .terminateNow
  }

  private func makeMainMenu() -> NSMenu {
    let main = NSMenu()
    let appItem = NSMenuItem()
    main.addItem(appItem)
    let appMenu = NSMenu()
    appMenu.addItem(
      withTitle: "About Simulator Tools",
      action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
    appMenu.addItem(.separator())
    appMenu.addItem(withTitle: "Open in Browser", action: #selector(openPage), keyEquivalent: "o")
    let captures = appMenu.addItem(
      withTitle: "Show Photos & Screenshots", action: #selector(showCaptures), keyEquivalent: "o")
    captures.keyEquivalentModifierMask = [.command, .shift]
    appMenu.addItem(.separator())
    appMenu.addItem(withTitle: "Hide Simulator Tools", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
    appMenu.addItem(.separator())
    appMenu.addItem(withTitle: "Quit Simulator Tools", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    appItem.submenu = appMenu
    return main
  }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
