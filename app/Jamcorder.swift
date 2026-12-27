// Jamcorder: one app that records everything you play, shows your recordings, and plays your MIDI keyboard
// through any Audio Unit instrument (Noire in Kontakt, Pianoteq, LABS, ...), so you don't need a DAW open.
// Recording and the recordings page are jamcorder.py, which this app starts, restarts and stops.
//
//   Jamcorder --background    start without opening the window (used at login)
//   Jamcorder --list          list the instruments it can see
//   Jamcorder --test NAME [FILE.mid]    load one, play a chord (or that file) silently and print how loud it was
import AppKit
import AVFoundation
import CoreAudio
import CoreAudioKit
import CoreMIDI
import WebKit

struct Failure: LocalizedError {
    let errorDescription: String?
    init(_ text: String) { errorDescription = text }
}

func check(_ status: OSStatus, _ what: String) throws {
    if status != noErr { throw Failure("\(what) failed (error \(status))") }
}

// MARK: - Instruments

func instruments() -> [AVAudioUnitComponent] {
    let any = AudioComponentDescription(componentType: kAudioUnitType_MusicDevice, componentSubType: 0,
                                        componentManufacturer: 0, componentFlags: 0, componentFlagsMask: 0)
    return AVAudioUnitComponentManager.shared().components(matching: any)
        .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
}

extension AVAudioUnitComponent {
    var id: String {
        let d = audioComponentDescription
        return String(format: "%08x-%08x", d.componentSubType, d.componentManufacturer)
    }
}

/// The plug-in being played, and its saved settings (which sound is loaded, knobs, ...).
final class Player {
    let engine = AVAudioEngine()
    private(set) var unit: AVAudioUnit?
    private(set) var component: AVAudioUnitComponent?
    /// 0 to 1, as on a slider. Squared, because that's closer to how loud it sounds.
    var volume: Float = 1 { didSet { engine.mainMixerNode.outputVolume = volume * volume } }
    private var sequencer: AVAudioSequencer?
    private let lock = NSLock()
    private var play: AUScheduleMIDIEventBlock?

    static let folder = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Application Support/Jamcorder/instruments")

    private func stateFile(_ c: AVAudioUnitComponent) -> URL { Self.folder.appendingPathComponent(c.id + ".plist") }

    func load(_ c: AVAudioUnitComponent, done: @escaping (Error?) -> Void) {
        unload()
        AVAudioUnit.instantiate(with: c.audioComponentDescription, options: []) { unit, error in
            DispatchQueue.main.async {
                guard let unit else { return done(error ?? Failure("\(c.name) could not be opened")) }
                if let data = try? Data(contentsOf: self.stateFile(c)),
                   let state = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any] {
                    unit.auAudioUnit.fullState = state
                }
                self.engine.attach(unit)
                self.unit = unit
                self.component = c
                done(nil)
            }
        }
    }

    func unload() {
        save()
        stopRecording()
        setPlay(nil)
        engine.stop()
        if let unit { engine.detach(unit) }
        unit = nil
        component = nil
    }

    func start() throws {
        guard let unit else { return }
        engine.disconnectNodeOutput(unit)
        engine.connect(unit, to: engine.mainMixerNode, format: nil)
        engine.prepare()
        try engine.start()
        setPlay(unit.auAudioUnit.scheduleMIDIEventBlock)
    }

    /// Plays a recording through the plug-in. False if there's no plug-in to play it.
    func playRecording(_ midi: Data, at seconds: Double, pedal: UInt8) -> Bool {
        stopRecording()
        guard let unit, engine.isRunning else { return false }
        let s = AVAudioSequencer(audioEngine: engine)
        do {
            try s.load(from: midi, options: [])
            for track in s.tracks { track.destinationAudioUnit = unit }
            s.currentPositionInSeconds = seconds
            s.prepareToPlay()
            send([0xB0, 64, pedal])
            try s.start()
        } catch {
            NSLog("Could not play the recording: \(error)")
            return false
        }
        sequencer = s
        return true
    }

    func stopRecording() {
        sequencer?.stop()
        sequencer = nil
        panic()
    }

    func save() {
        guard let unit, let component, let state = unit.auAudioUnit.fullState else { return }
        do {
            let data = try PropertyListSerialization.data(fromPropertyList: state, format: .binary, options: 0)
            try FileManager.default.createDirectory(at: Self.folder, withIntermediateDirectories: true)
            try data.write(to: stateFile(component), options: .atomic)
        } catch { NSLog("Could not save \(component.name)'s settings: \(error.localizedDescription)") }
    }

    private func setPlay(_ block: AUScheduleMIDIEventBlock?) {
        lock.lock(); play = block; lock.unlock()
    }

    /// Called from the MIDI thread.
    func send(_ bytes: [UInt8]) {
        lock.lock(); defer { lock.unlock() }
        play?(AUEventSampleTimeImmediate, 0, bytes.count, bytes)
    }

    /// Pedal up and all notes off, so nothing hangs when the keyboard or instrument changes.
    func panic() {
        for ch in UInt8(0)..<16 { send([0xB0 | ch, 64, 0]); send([0xB0 | ch, 123, 0]) }
    }
}

// MARK: - Keyboard

/// Listens to every MIDI keyboard, including ones plugged in later. Virtual ports are skipped, as in the recorder.
final class Keyboard {
    private var client = MIDIClientRef()
    private var port = MIDIPortRef()
    private var connected: [MIDIEndpointRef: String] = [:]
    private let onUnplug: () -> Void
    var onChange: () -> Void = {}
    var names: [String] { connected.values.sorted() }

    init(send: @escaping ([UInt8]) -> Void, onUnplug: @escaping () -> Void) throws {
        self.onUnplug = onUnplug
        try check(MIDIClientCreateWithBlock("Jamcorder" as CFString, &client) { [weak self] note in
            if note.pointee.messageID == .msgSetupChanged { DispatchQueue.main.async { self?.refresh() } }
        }, "Opening MIDI")
        try check(MIDIInputPortCreateWithProtocol(client, "in" as CFString, ._1_0, &port) { list, _ in
            for packet in list.unsafeSequence() {
                withUnsafeBytes(of: packet.pointee.words) { raw in
                    let words = raw.bindMemory(to: UInt32.self)
                    let count = min(Int(packet.pointee.wordCount), words.count)
                    let sizes = [1, 1, 1, 2, 2, 4, 1, 1, 2, 2, 2, 3, 3, 4, 4, 4]  // words per message type
                    var i = 0
                    while i < count {
                        let w = words[i]
                        if w >> 28 == 2 {  // MIDI 1.0 notes, pedals, ...
                            let status = UInt8(truncatingIfNeeded: w >> 16)
                            let a = UInt8(truncatingIfNeeded: w >> 8), b = UInt8(truncatingIfNeeded: w)
                            send(status & 0xE0 == 0xC0 ? [status, a] : [status, a, b])  // Cx and Dx have one data byte
                        }
                        i += sizes[Int(w >> 28)]
                    }
                }
            }
        }, "Opening the MIDI input")
        refresh()
    }

    private func refresh() {
        var found: [MIDIEndpointRef: String] = [:]
        for i in 0..<MIDIGetNumberOfSources() {
            let source = MIDIGetSource(i)
            var name: Unmanaged<CFString>?
            MIDIObjectGetStringProperty(source, kMIDIPropertyDisplayName, &name)
            let text = name?.takeRetainedValue() as String? ?? "MIDI keyboard"
            let skip = ["through", "iac", "logic pro virtual"].contains { text.lowercased().contains($0) }
            if !skip { found[source] = text }
        }
        let lost = connected.keys.filter { found[$0] == nil }
        for s in lost { MIDIPortDisconnectSource(port, s); connected[s] = nil }
        if !lost.isEmpty { onUnplug() }
        for (s, name) in found where connected[s] == nil {
            if MIDIPortConnectSource(port, s, nil) == noErr { connected[s] = name }
        }
        onChange()
    }
}

// MARK: - Audio output

enum Output {
    static func address(_ selector: AudioObjectPropertySelector,
                        _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    }

    static func text(_ id: AudioDeviceID, _ selector: AudioObjectPropertySelector) -> String? {
        var a = address(selector), size = UInt32(MemoryLayout<CFString?>.size), value: Unmanaged<CFString>?
        guard AudioObjectGetPropertyData(id, &a, 0, nil, &size, &value) == noErr else { return nil }
        return value?.takeRetainedValue() as String?
    }

    static func number(_ id: AudioDeviceID, _ selector: AudioObjectPropertySelector) -> UInt32? {
        var a = address(selector), size = UInt32(4), value = UInt32(0)
        return AudioObjectGetPropertyData(id, &a, 0, nil, &size, &value) == noErr ? value : nil
    }

    static var current: AudioDeviceID? {
        number(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultOutputDevice)
    }

    static func all() -> [(id: AudioDeviceID, uid: String, name: String)] {
        var a = address(kAudioHardwarePropertyDevices), size = UInt32(0)
        let system = AudioObjectID(kAudioObjectSystemObject)
        guard AudioObjectGetPropertyDataSize(system, &a, 0, nil, &size) == noErr else { return [] }
        var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
        guard AudioObjectGetPropertyData(system, &a, 0, nil, &size, &ids) == noErr else { return [] }
        return ids.compactMap { id in
            var streams = address(kAudioDevicePropertyStreams, kAudioObjectPropertyScopeOutput), bytes = UInt32(0)
            guard AudioObjectGetPropertyDataSize(id, &streams, 0, nil, &bytes) == noErr, bytes > 0,
                  let uid = text(id, kAudioDevicePropertyDeviceUID), let name = text(id, kAudioObjectPropertyName)
            else { return nil }
            return (id, uid, name)
        }
    }

    static func isBluetooth(_ id: AudioDeviceID) -> Bool {
        let t = number(id, kAudioDevicePropertyTransportType)
        return t == kAudioDeviceTransportTypeBluetooth || t == kAudioDeviceTransportTypeBluetoothLE
    }

    /// Ask for small buffers, so there is little delay between key and sound.
    static func lowLatency(_ id: AudioDeviceID) {
        guard !isBluetooth(id) else { return }
        var a = address(kAudioDevicePropertyBufferFrameSize), frames = UInt32(128)
        AudioObjectSetPropertyData(id, &a, 0, nil, 4, &frames)
    }
}

// MARK: - Recorder and recordings page

/// Runs `jamcorder.py app`, which lives as long as our end of its stdin is open.
final class Recorder {
    static let home = FileManager.default.homeDirectoryForCurrentUser
    private var process: Process?
    private var input: Pipe?
    private var quitting = false

    func start() {
        let folder = Self.home.appendingPathComponent(".jamcorder")
        let options = (try? String(contentsOf: folder.appendingPathComponent("options"), encoding: .utf8)) ?? ""
        let p = Process(), pipe = Pipe()
        p.executableURL = folder.appendingPathComponent("venv/bin/python")
        p.arguments = ["-u", folder.appendingPathComponent("jamcorder.py").path, "app"]
            + options.split(separator: "\n").map(String.init)  // one argument per line, written by install.sh
        p.standardInput = pipe
        if let log = Self.openLog() { p.standardOutput = log; p.standardError = log }
        p.terminationHandler = { [weak self] _ in
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) { if self?.quitting == false { self?.start() } }
        }
        do { try p.run(); process = p; input = pipe } catch { NSLog("Could not start the recorder: \(error)") }
    }

    private static func openLog() -> FileHandle? {
        // The same folder as recordings_folder() in jamcorder.py.
        let chosen = (try? String(contentsOf: home.appendingPathComponent(".jamcorder/recordings"), encoding: .utf8))?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let folder = chosen.isEmpty ? home.appendingPathComponent("jamcorder-recordings") : URL(fileURLWithPath: chosen), file = folder.appendingPathComponent("jamcorder.log")
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let fd = open(file.path, O_WRONLY | O_CREAT | O_APPEND, 0o644)
        return fd < 0 ? nil : FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    }

    /// Lets it save what's being recorded, and finish a backup if one is running.
    func stop() {
        quitting = true
        try? input?.fileHandleForWriting.close()
        let end = Date().addingTimeInterval(12)
        while process?.isRunning == true, Date() < end { usleep(50_000) }
    }
}

// MARK: - App

final class App: NSObject, NSApplicationDelegate, NSMenuDelegate, NSWindowDelegate {
    static let page = URL(string: "http://localhost:8765/")!
    let settings = UserDefaults.standard
    let player = Player()
    let recorder = Recorder()
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    let instrumentMenu = NSPopUpButton(), outputMenu = NSPopUpButton()
    let volume = NSSlider(value: 1, minValue: 0, maxValue: 1, target: nil, action: nil)
    let soundButton = NSButton(title: "Choose Sound…", target: nil, action: nil)
    var keyboard: Keyboard?
    var main: NSWindow?
    var web: WKWebView?
    var plugin: NSWindow?
    var quitSignal: DispatchSourceSignal?
    var problem: String? { didSet { refresh() } }
    var loading = false { didSet { refresh() } }
    var downloaded: URL?

    func applicationDidFinishLaunching(_: Notification) {
        player.volume = settings.object(forKey: "volume") as? Float ?? 1
        signal(SIGTERM, SIG_IGN)
        quitSignal = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        quitSignal?.setEventHandler { NSApp.terminate(nil) }
        quitSignal?.resume()

        recorder.start()
        NSApp.mainMenu = mainMenu()
        item.button?.title = "🎹"
        let menu = NSMenu()
        menu.delegate = self
        item.menu = menu
        do {
            keyboard = try Keyboard(send: { [player] in player.send($0) }, onUnplug: { [player] in player.panic() })
            keyboard?.onChange = { [weak self] in self?.refresh() }
        } catch { problem = error.localizedDescription }
        NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: player.engine,
                                               queue: .main) { [weak self] _ in self?.startAudio() }
        Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in
            if self?.plugin?.isVisible == true { self?.player.save() }
        }
        if let saved = settings.string(forKey: "instrument"), let c = instruments().first(where: { $0.id == saved }) {
            if settings.bool(forKey: "opening") {  // it crashed last time: don't get stuck crashing at every start
                settings.set(false, forKey: "opening")
                problem = "\(c.name) crashed while opening. Pick it again to retry."
            } else { open(c, showWindow: false) }
        }
        if !CommandLine.arguments.contains("--background") { showMain() }
    }

    func applicationShouldHandleReopen(_: NSApplication, hasVisibleWindows _: Bool) -> Bool {
        showMain()
        return false
    }

    func applicationWillTerminate(_: Notification) {
        player.unload()
        recorder.stop()
    }

    // MARK: instrument

    func open(_ c: AVAudioUnitComponent, showWindow: Bool) {
        guard !loading else { return }
        closePlugin()
        settings.set(true, forKey: "opening")
        settings.synchronize()
        problem = nil
        loading = true
        player.load(c) { error in
            if let error { self.problem = error.localizedDescription } else {
                self.settings.set(c.id, forKey: "instrument")
                self.startAudio()
                if showWindow { self.showPlugin() }
            }
            self.settings.set(false, forKey: "opening")
            self.loading = false
        }
    }

    func closePlugin() {
        plugin?.delegate = nil
        plugin?.close()
        plugin = nil
    }

    func startAudio() {
        guard player.unit != nil else { return }
        problem = nil
        let chosen = settings.string(forKey: "output")
        let device = Output.all().first { $0.uid == chosen }?.id ?? Output.current
        do {
            player.engine.stop()
            if let device {
                Output.lowLatency(device)
                try player.engine.outputNode.auAudioUnit.setDeviceID(device)
            }
            try player.start()
        } catch { problem = "No sound: \(error.localizedDescription)" }
    }

    @objc func pickInstrument() {
        guard !loading else { return refresh() }
        let id = instrumentMenu.selectedItem?.representedObject as? String
        if let c = instruments().first(where: { $0.id == id }) {
            if c.id == player.component?.id { showPlugin() } else { open(c, showWindow: true) }
        } else {
            closePlugin()
            player.unload()
            settings.removeObject(forKey: "instrument")
            problem = nil
        }
    }

    @objc func pickOutput() {
        settings.set(outputMenu.selectedItem?.representedObject as? String, forKey: "output")
        startAudio()
        refresh()
    }

    @objc func setVolume() {
        player.volume = volume.floatValue
        settings.set(player.volume, forKey: "volume")
        sendVolume()
    }

    /// The page has its own piano, for when there's no plug-in.
    func sendVolume() { web?.evaluateJavaScript("Piano.setVolume(\(player.volume))") }

    @objc func showPlugin() {
        guard let unit = player.unit, let name = player.component?.name else { return }
        if let plugin { return present(plugin) }
        unit.auAudioUnit.requestViewController { vc in
            DispatchQueue.main.async {
                guard unit === self.player.unit, self.plugin == nil else { return }
                let content: NSViewController
                if let vc { content = vc } else {  // the plug-in has no window of its own: show plain sliders
                    content = NSViewController()
                    content.view = AUGenericView(audioUnit: unit.audioUnit)
                }
                let w = NSWindow(contentViewController: content)
                w.title = name + " – close this window when you've chosen a sound"
                w.styleMask = [.titled, .closable, .miniaturizable]
                w.isReleasedWhenClosed = false
                w.delegate = self
                w.center()
                self.plugin = w
                self.present(w)
            }
        }
    }

    // MARK: windows

    func present(_ w: NSWindow) {
        NSApp.setActivationPolicy(.regular)  // in the Dock while a window is open, only in the menu bar otherwise
        NSApp.activate(ignoringOtherApps: true)
        w.makeKeyAndOrderFront(nil)
    }

    func windowWillClose(_ note: Notification) {
        let closing = note.object as? NSWindow
        if closing === plugin { player.save() }
        if closing === main { web?.evaluateJavaScript("Clip.pauseAll()") }
        if ![main, plugin].contains(where: { $0 != nil && $0 !== closing && $0!.isVisible }) {
            NSApp.setActivationPolicy(.accessory)
        }
    }

    @objc func showMain() {
        if main == nil { buildMain() }
        refresh()
        present(main!)
    }

    func buildMain() {
        for (popup, action) in [(instrumentMenu, #selector(pickInstrument)), (outputMenu, #selector(pickOutput))] {
            popup.target = self
            popup.action = action
            popup.widthAnchor.constraint(lessThanOrEqualToConstant: 190).isActive = true
        }
        instrumentMenu.toolTip = "The plug-in you hear when you play"
        outputMenu.toolTip = "Where its sound plays"
        volume.floatValue = player.volume
        volume.target = self
        volume.action = #selector(setVolume)
        volume.toolTip = "Volume in Jamcorder, for your playing and your recordings"
        volume.setAccessibilityLabel("Volume")
        volume.widthAnchor.constraint(equalToConstant: 90).isActive = true
        soundButton.bezelStyle = .texturedRounded
        soundButton.target = self
        soundButton.action = #selector(showPlugin)

        let config = WKWebViewConfiguration()
        config.mediaTypesRequiringUserActionForPlayback = []
        config.userContentController.add(self, name: "copy")
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "plugin")
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.load(URLRequest(url: Self.page))
        self.web = web

        web.underPageBackgroundColor = .windowBackgroundColor

        let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1000, height: 760),
                         styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        w.title = "Jamcorder"
        w.contentView = web
        w.minSize = NSSize(width: 880, height: 400)
        let toolbar = NSToolbar(identifier: "main")
        toolbar.delegate = self
        toolbar.displayMode = .iconOnly
        w.toolbar = toolbar
        w.toolbarStyle = .unified
        w.isReleasedWhenClosed = false
        w.delegate = self
        w.center()
        w.setFrameAutosaveName("main")
        main = w
    }

    var keyboardText: String {
        let names = keyboard?.names ?? []
        return names.isEmpty ? "No keyboard connected" : names.joined(separator: ", ") + " connected"
    }

    /// Bring the top of the window, and the menu bar icon, up to date.
    func refresh() {
        item.button?.title = loading ? "🎹…" : "🎹"
        guard let main else { return }
        main.subtitle = loading ? "Opening…" : problem.map { "⚠️ " + $0 } ?? keyboardText
        func fill(_ popup: NSPopUpButton, _ rows: [(String, String?)], selected: String?) {
            popup.removeAllItems()
            for (title, value) in rows {
                let i = NSMenuItem(title: title, action: nil, keyEquivalent: "")
                i.representedObject = value
                popup.menu?.addItem(i)
            }
            popup.selectItem(at: rows.firstIndex { $0.1 == selected } ?? 0)
        }
        fill(instrumentMenu, [("None (just record)", nil)] + instruments().map { ($0.name, $0.id) },
             selected: player.component?.id)
        fill(outputMenu, [("Same as Mac", nil)] + Output.all().map {
            ($0.name + (Output.isBluetooth($0.id) ? " (Bluetooth: expect a delay)" : ""), $0.uid)
        }, selected: settings.string(forKey: "output"))
        instrumentMenu.isEnabled = !loading
        soundButton.isEnabled = player.unit != nil && !loading
    }

    func windowDidBecomeKey(_ note: Notification) {
        if note.object as? NSWindow === main { refresh() }  // speakers may have come or gone
    }

    // MARK: menus

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        func add(_ title: String, _ action: Selector?) {
            menu.addItem(withTitle: title, action: action, keyEquivalent: "").target = self
        }
        add("Open Jamcorder", #selector(showMain))
        if player.unit != nil { add("Choose Sound…", #selector(showPlugin)) }
        menu.addItem(.separator())
        add(problem.map { "⚠️ " + $0 } ?? keyboardText, nil)
        menu.addItem(.separator())
        add("Quit Jamcorder", #selector(quit))
    }

    func mainMenu() -> NSMenu {
        let bar = NSMenu()
        func menu(_ title: String, _ rows: [(String, Selector, String)]) {
            let m = NSMenu(title: title)
            for (name, action, key) in rows { m.addItem(withTitle: name, action: action, keyEquivalent: key) }
            let i = NSMenuItem()
            i.submenu = m
            bar.addItem(i)
        }
        menu("Jamcorder", [("Hide Jamcorder", #selector(NSApplication.hide(_:)), "h"), ("Quit Jamcorder", #selector(quit), "q")])
        menu("Edit", [("Cut", #selector(NSText.cut(_:)), "x"), ("Copy", #selector(NSText.copy(_:)), "c"),
                      ("Paste", #selector(NSText.paste(_:)), "v"), ("Select All", #selector(NSText.selectAll(_:)), "a")])
        menu("Window", [("Close", #selector(NSWindow.performClose(_:)), "w"),
                        ("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m")])
        return bar
    }

    @objc func quit() {
        let alert = NSAlert()
        alert.messageText = "Quit Jamcorder?"
        alert.informativeText = "Nothing you play will be recorded until you open it again. To keep recording, just close the window."
        alert.addButton(withTitle: "Keep Recording")
        alert.addButton(withTitle: "Quit")
        NSApp.activate(ignoringOtherApps: true)
        if alert.runModal() == .alertSecondButtonReturn { NSApp.terminate(nil) }
    }
}

// MARK: - Toolbar

extension App: NSToolbarDelegate {
    static let sound = NSToolbarItem.Identifier("sound"), output = NSToolbarItem.Identifier("output")

    func toolbarDefaultItemIdentifiers(_: NSToolbar) -> [NSToolbarItem.Identifier] { [.flexibleSpace, Self.sound, .space, Self.output] }
    func toolbarAllowedItemIdentifiers(_ t: NSToolbar) -> [NSToolbarItem.Identifier] { toolbarDefaultItemIdentifiers(t) }

    func toolbar(_: NSToolbar, itemForItemIdentifier id: NSToolbarItem.Identifier, willBeInsertedIntoToolbar _: Bool) -> NSToolbarItem? {
        let (symbol, name, views) = id == Self.sound ? ("pianokeys", "Piano sound", [instrumentMenu, soundButton] as [NSView])
            : ("speaker.wave.2", "Play through", [outputMenu, volume])
        let icon = NSImageView(image: NSImage(systemSymbolName: symbol, accessibilityDescription: name) ?? NSImage())
        icon.contentTintColor = .secondaryLabelColor
        icon.toolTip = name
        let stack = NSStackView(views: [icon] + views)
        stack.spacing = 6
        stack.edgeInsets = NSEdgeInsets(top: 0, left: 10, bottom: 0, right: 10)
        let item = NSToolbarItem(itemIdentifier: id)
        item.label = name
        item.view = stack
        return item
    }
}

// MARK: - Recordings page inside the window

extension App: WKScriptMessageHandler, WKScriptMessageHandlerWithReply {
    /// The page plays recordings through the chosen plug-in.
    func userContentController(_: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, let m = message.body as? [String: Any] else { return replyHandler(false, nil) }
        if m["do"] as? String == "play", let text = m["midi"] as? String, let midi = Data(base64Encoded: text),
           let at = m["at"] as? Double, let pedal = m["pedal"] as? Int {
            return replyHandler(player.playRecording(midi, at: max(0, at), pedal: UInt8(clamping: min(pedal, 127))), nil)
        }
        player.stopRecording()
        replyHandler(true, nil)
    }

    /// The page's copy buttons.
    func userContentController(_: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let text = message.body as? String else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }
}

extension App: WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    func webView(_ web: WKWebView, didFailProvisionalNavigation _: WKNavigation!, withError error: Error) {
        guard (error as NSError).domain == NSURLErrorDomain else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { web.load(URLRequest(url: Self.page)) }  // still starting up
    }

    func webView(_: WKWebView, didFinish _: WKNavigation!) { sendVolume() }

    func webViewWebContentProcessDidTerminate(_ web: WKWebView) { web.load(URLRequest(url: Self.page)) }

    func webView(_: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if action.shouldPerformDownload { return decisionHandler(.download) }
        if action.targetFrame?.isMainFrame != false, let url = action.request.url, url.host != Self.page.host {
            NSWorkspace.shared.open(url)  // other sites open in the browser
            return decisionHandler(.cancel)
        }
        decisionHandler(.allow)
    }

    func webView(_: WKWebView, navigationAction _: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }

    func download(_: WKDownload, decideDestinationUsing _: URLResponse, suggestedFilename name: String,
                  completionHandler: @escaping (URL?) -> Void) {
        let folder = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0]
        let file = URL(fileURLWithPath: name)
        var target = folder.appendingPathComponent(name), n = 2
        while FileManager.default.fileExists(atPath: target.path) {
            target = folder.appendingPathComponent("\(file.deletingPathExtension().lastPathComponent) \(n).\(file.pathExtension)")
            n += 1
        }
        downloaded = target
        completionHandler(target)
    }

    func downloadDidFinish(_: WKDownload) {
        if let downloaded { NSWorkspace.shared.activateFileViewerSelecting([downloaded]) }
    }

    func webView(_: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame _: WKFrameInfo,
                 completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        let ok = alert.addButton(withTitle: message.hasPrefix("Delete") ? "Delete" : "OK")
        ok.hasDestructiveAction = message.hasPrefix("Delete")
        alert.addButton(withTitle: "Cancel")
        completionHandler(alert.runModal() == .alertFirstButtonReturn)
    }
}

/// A 🎹 app icon, drawn when the app is built.
func writeIcon(_ path: String) throws {
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 1024, pixelsHigh: 1024, bitsPerSample: 8, samplesPerPixel: 4,
                               hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    let text = NSAttributedString(string: "🎹", attributes: [.font: NSFont.systemFont(ofSize: 780)])
    let size = text.size()
    text.draw(at: NSPoint(x: (1024 - size.width) / 2, y: (1024 - size.height) / 2))
    try rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: path))
}

// MARK: - Command line

func wait(_ seconds: Double, until done: () -> Bool = { false }) {
    let end = Date().addingTimeInterval(seconds)
    while !done(), Date() < end { RunLoop.main.run(until: Date().addingTimeInterval(0.02)) }
}

func test(_ name: String, file: String?) throws {
    guard let c = instruments().first(where: { $0.name.localizedCaseInsensitiveContains(name) })
    else { throw Failure("No instrument called \(name)") }
    let player = Player()
    var result: Error??
    player.load(c) { result = .some($0) }
    wait(40) { result != nil }
    guard let outcome = result else { throw Failure("\(c.name) took too long to open") }
    if let error = outcome { throw error }
    let format = AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 2)!
    try player.engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 512)
    try player.start()
    wait(5)  // let it load samples
    let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 512)!
    func peak(_ seconds: Double) throws -> Float {
        var top: Float = 0
        for _ in 0..<Int(seconds * 48000 / 512) {
            guard try player.engine.renderOffline(512, to: buffer) == .success else { continue }
            for ch in 0..<2 { for i in 0..<Int(buffer.frameLength) { top = max(top, abs(buffer.floatChannelData![ch][i])) } }
            usleep(1000)  // plug-ins stream samples from disk in real time
        }
        return top
    }
    let before = try peak(0.5)
    if let file {
        let midi = try Data(contentsOf: URL(fileURLWithPath: file))
        guard player.playRecording(midi, at: 0, pedal: 0) else { throw Failure("Could not play \(file)") }
        let start = try peak(3)
        guard player.playRecording(midi, at: 1, pedal: 0) else { throw Failure("Could not play from the middle") }
        let middle = try peak(1)
        player.stopRecording()
        _ = try peak(6)  // let it ring out
        print("\(c.name): silence \(before), start \(start), from the middle \(middle), after stopping \(try peak(0.5))")
        return
    }
    func chord(_ volume: Float) throws -> Float {
        player.volume = volume
        _ = try peak(0.5)  // the mixer glides to a new volume
        for n: UInt8 in [60, 64, 67] { player.send([0x90, n, 90]) }
        let top = try peak(1.5)
        for n: UInt8 in [60, 64, 67] { player.send([0x80, n, 0]) }
        _ = try peak(4)
        return top
    }
    _ = try chord(1)  // the first one can be quiet while samples load
    let during = try chord(1), quieter = try chord(0.5), muted = try chord(0)
    let state = player.unit?.auAudioUnit.fullState.flatMap {
        try? PropertyListSerialization.data(fromPropertyList: $0, format: .binary, options: 0) }
    print("\(c.name): silence \(before), chord \(during), at half volume \(quieter), at zero \(muted), settings \(state?.count ?? 0) bytes")
}

setvbuf(stdout, nil, _IOLBF, 0)
let args = CommandLine.arguments
if args.contains("--list") {
    for c in instruments() { print("\(c.name) (\(c.manufacturerName)) \(c.id)") }
} else if let i = args.firstIndex(of: "--test"), args.count > i + 1 {
    do { try test(args[i + 1], file: args.count > i + 2 ? args[i + 2] : nil) } catch { print("FAILED: \(error.localizedDescription)"); exit(1) }
    exit(0)
} else if let i = args.firstIndex(of: "--icon"), args.count > i + 1 {
    try writeIcon(args[i + 1])
} else {
    let me = NSRunningApplication.current
    if let other = NSRunningApplication.runningApplications(withBundleIdentifier: "com.jamcorder.app").first(where: { $0 != me }) {
        other.activate()  // already running: two recorders would save everything twice
        exit(0)
    }
    let app = NSApplication.shared
    let delegate = App()
    app.delegate = delegate
    app.setActivationPolicy(.accessory)
    app.run()
}
