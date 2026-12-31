// The window of the Hydra app `hydra web app` makes (mac-app.ts): hydra's own page and nothing else, in an app of its own, so the Dock and the app
// switcher show Hydra and not a browser. WebKit draws the page; what is here is what it leaves to an app. Compiled on the Mac it runs on.

import Foundation

enum Opens: String { case here, outside, nowhere }
enum Asked: String { case link, page, frame, window }

/// What becomes of an address: `here`, `outside` in the Mac's own app for it (the usual browser), or `nowhere`. It is asked for in place of hydra's page,
/// by a `link` clicked on that page or any other way (`page`), in a `frame` of it (a preview), or in a new `window`.
func opens(_ url: URL, as asked: Asked, own: URL) -> Opens {
  let scheme = url.scheme?.lowercased() ?? ""
  // Which frames the page may show is its own policy's to say (framePolicy in web/build.ts).
  if asked == .frame { return ["http", "https", "blob", "data", "about"].contains(scheme) ? .here : .nowhere }
  let ours = scheme == own.scheme && url.host == own.host && url.port == own.port
  if asked != .window && (ours || url.absoluteString == "about:blank") { return .here }
  // The one other scheme let out, and only from hydra's own page: its Open in Cursor button (app/web-cited.ts) is such a link.
  if asked == .link && scheme == "cursor" && url.host == "file" { return .outside }
  return ["http", "https", "mailto"].contains(scheme) ? .outside : .nowhere
}

#if CHECK
// For the test: own address, then pairs of how it is asked for and the address.
let given = Array(CommandLine.arguments.dropFirst()), home = URL(string: given[0])!
for i in stride(from: 1, to: given.count, by: 2) { print(opens(URL(string: given[i + 1])!, as: Asked(rawValue: given[i])!, own: home).rawValue) }
#else
import AppKit
import WebKit

// The main actor is named here, and assumed below, for the macOS 14 SDK: later ones work it out from AppKit.
@MainActor final class Hydra: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
  let own = URL(string: Bundle.main.object(forInfoDictionaryKey: "HydraAddress") as! String)!
  let page = WKWebView(frame: NSRect(x: 0, y: 0, width: 1200, height: 800))
  let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 800), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
  /// Hydra did not answer, so the window says so and asks again.
  var waiting = false
  var next: Timer?

  func applicationDidFinishLaunching(_ note: Notification) {
    page.navigationDelegate = self
    page.uiDelegate = self
    window.title = "Hydra"
    window.contentView = page
    window.center()
    window.setFrameAutosaveName("Hydra")
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    load()
  }
  func applicationShouldTerminateAfterLastWindowClosed(_ app: NSApplication) -> Bool { true }

  func load() {
    next?.invalidate()
    page.load(URLRequest(url: own))
  }
  @objc func reload() { if waiting { load() } else { page.reload() } }

  // Where an address goes.
  func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
    // No frame of its own: a new window, which createWebViewWith answers.
    guard let url = action.request.url, let frame = action.targetFrame else { return decisionHandler(.allow) }
    if action.shouldPerformDownload { return decisionHandler(.download) }
    let clicked = action.navigationType == .linkActivated && action.sourceFrame.isMainFrame && isOwn(action.sourceFrame.securityOrigin)
    let to = opens(url, as: !frame.isMainFrame ? .frame : clicked ? .link : .page, own: own)
    if to == .outside { openOutside(url) }
    decisionHandler(to == .here ? .allow : .cancel)
  }
  func webView(_ view: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    if let url = action.request.url, opens(url, as: .window, own: own) == .outside { openOutside(url) }
    return nil
  }
  func isOwn(_ origin: WKSecurityOrigin) -> Bool { origin.protocol == own.scheme && origin.host == own.host && origin.port == own.port ?? 0 }
  func openOutside(_ url: URL) { if !NSWorkspace.shared.open(url) { say("No app on this Mac opens \(url.scheme ?? ""): links.") } }

  // Hydra not running.
  func webView(_ view: WKWebView, didCommit navigation: WKNavigation!) { if view.url?.host == own.host { waiting = false } }
  func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { unanswered(error) }
  // It stopped partway through its answer.
  func webView(_ view: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { unanswered(error) }
  func unanswered(_ error: Error) {
    let why = error as NSError
    // A page left for another, or turned into a download, is no failure to answer.
    guard why.domain == NSURLErrorDomain, why.code != NSURLErrorCancelled else { return }
    if !waiting {
      waiting = true
      page.loadHTMLString("<meta name='color-scheme' content='light dark'><body style='font:16px -apple-system;display:grid;place-content:center;height:90vh;text-align:center'><h1 style='font-size:20px'>Hydra isn't answering</h1><p>Nothing answers at \(own.absoluteString). Start it with <code>hydra up web</code>.<p>This window keeps trying.", baseURL: nil)
    }
    next?.invalidate()
    next = Timer.scheduledTimer(withTimeInterval: 3, repeats: false) { _ in MainActor.assumeIsolated { self.load() } }
  }
  func webViewWebContentProcessDidTerminate(_ view: WKWebView) { load() }

  // What the page asks a browser for.
  func say(_ text: String, then done: @escaping () -> Void = {}) {
    let alert = NSAlert()
    alert.messageText = text
    alert.beginSheetModal(for: window) { _ in done() }
  }
  func webView(_ view: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor () -> Void) { say(message) { completionHandler() } }
  func webView(_ view: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor ([URL]?) -> Void) {
    let panel = NSOpenPanel()
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection
    panel.beginSheetModal(for: window) { completionHandler($0 == .OK ? panel.urls : nil) }
  }
  /// The microphone, for hydra's own page and not a preview in it. macOS then asks the person itself.
  func webView(_ view: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void) {
    decisionHandler(type == .microphone && frame.isMainFrame && isOwn(origin) ? .grant : .deny)
  }

  // Downloads: the person says where each goes.
  func webView(_ view: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void) {
    // Shown here, a file hydra sends to be saved would take the page's place, with no way back.
    let toSave = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")?.lowercased().hasPrefix("attachment") ?? false
    decisionHandler(toSave || !response.canShowMIMEType ? .download : .allow)
  }
  func webView(_ view: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
  func webView(_ view: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }
  func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename name: String, completionHandler: @escaping @MainActor (URL?) -> Void) {
    let panel = NSSavePanel()
    panel.nameFieldStringValue = name
    panel.beginSheetModal(for: window) { answer in
      guard answer == .OK, let to = panel.url else { return completionHandler(nil) }
      // WebKit writes only a new file. The panel has asked before replacing one, which goes to the Trash in case the download fails.
      try? FileManager.default.trashItem(at: to, resultingItemURL: nil)
      completionHandler(to)
    }
  }
  func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) { if (error as NSError).code != NSURLErrorCancelled { say("Not saved: \(error.localizedDescription)") } }
}

/// The keys a Mac app has only through its menus.
@MainActor func menus(_ hydra: Hydra) -> NSMenu {
  let bar = NSMenu()
  func menu(_ title: String, _ items: [(String, Selector, String)?]) {
    let menu = NSMenu(title: title)
    for item in items { if let (name, act, key) = item { menu.addItem(withTitle: name, action: act, keyEquivalent: key) } else { menu.addItem(.separator()) } }
    let place = NSMenuItem()
    place.submenu = menu
    bar.addItem(place)
  }
  menu("Hydra", [("Hide Hydra", #selector(NSApplication.hide(_:)), "h"), nil, ("Quit Hydra", #selector(NSApplication.terminate(_:)), "q")])
  menu("Edit", [("Undo", Selector(("undo:")), "z"), ("Redo", Selector(("redo:")), "Z"), nil, ("Cut", #selector(NSText.cut(_:)), "x"), ("Copy", #selector(NSText.copy(_:)), "c"), ("Paste", #selector(NSText.paste(_:)), "v"), ("Select All", #selector(NSText.selectAll(_:)), "a")])
  menu("View", [("Reload", #selector(Hydra.reload), "r")])
  menu("Window", [("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"), ("Close", #selector(NSWindow.performClose(_:)), "w")])
  return bar
}

let hydra = MainActor.assumeIsolated { Hydra() }
NSApplication.shared.delegate = hydra
NSApp.setActivationPolicy(.regular)
MainActor.assumeIsolated { NSApp.mainMenu = menus(hydra) }
NSApp.run()
#endif
