// Jamcorder Piano: a menu bar app that plays your MIDI keyboard through any Audio Unit instrument
// (Noire in Kontakt, Pianoteq, LABS, ...), so you don't need a DAW open just to play.
// It is separate from the recorder: if a plug-in crashes, recording carries on.
//
//   JamcorderPiano --list          list the instruments it can see
//   JamcorderPiano --test NAME     load one, play a chord silently and print how loud it was
import AppKit
import AVFoundation
import CoreAudio
import CoreAudioKit
import CoreMIDI
import ServiceManagement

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
        panic()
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
    var names: [String] { connected.values.sorted() }

    init(send: @escaping ([UInt8]) -> Void, onUnplug: @escaping () -> Void) throws {
        self.onUnplug = onUnplug
        try check(MIDIClientCreateWithBlock("Jamcorder Piano" as CFString, &client) { [weak self] note in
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

// MARK: - App

final class App: NSObject, NSApplicationDelegate, NSMenuDelegate, NSWindowDelegate {
    let settings = UserDefaults.standard
    let player = Player()
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    var keyboard: Keyboard?
    var window: NSWindow?
    var problem: String?
    var loading = false

    func applicationDidFinishLaunching(_: Notification) {
        item.button?.title = "🎹"
        let menu = NSMenu()
        menu.delegate = self
        menu.autoenablesItems = false
        item.menu = menu
        do {
            keyboard = try Keyboard(send: { [player] in player.send($0) }, onUnplug: { [player] in player.panic() })
        } catch { problem = error.localizedDescription }
        NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: player.engine,
                                               queue: .main) { [weak self] _ in self?.startAudio() }
        Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in
            if self?.window?.isVisible == true { self?.player.save() }
        }
        guard let saved = settings.string(forKey: "instrument"), let c = instruments().first(where: { $0.id == saved })
        else {  // first start: show where the app lives
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { self.item.button?.performClick(nil) }
            return
        }
        if settings.bool(forKey: "opening") {  // it crashed last time: don't get stuck crashing at every start
            settings.set(false, forKey: "opening")
            problem = "\(c.name) crashed last time. Pick it again to retry."
        } else { open(c, showWindow: false) }
    }

    /// Opening the app again while it runs (Spotlight, Finder) shows the instrument, or the menu if there's none yet.
    func applicationShouldHandleReopen(_: NSApplication, hasVisibleWindows _: Bool) -> Bool {
        if player.unit != nil { showWindow() } else if !loading { item.button?.performClick(nil) }
        return false
    }

    func applicationWillTerminate(_: Notification) { player.unload() }

    func open(_ c: AVAudioUnitComponent, showWindow: Bool) {
        guard !loading else { return }
        loading = true
        problem = nil
        window?.delegate = nil
        window?.close()
        window = nil
        item.button?.title = "🎹…"
        settings.set(true, forKey: "opening")
        settings.synchronize()
        player.load(c) { error in
            self.loading = false
            self.item.button?.title = "🎹"
            if let error { self.problem = error.localizedDescription } else {
                self.settings.set(c.id, forKey: "instrument")
                self.startAudio()
                if showWindow { self.showWindow() }
            }
            self.settings.set(false, forKey: "opening")
        }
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
            NSLog("Playing \(player.component?.name ?? "?") through \(device.flatMap { Output.text($0, kAudioObjectPropertyName) } ?? "?")")
        } catch { problem = "No sound: \(error.localizedDescription)" }
    }

    // MARK: menu

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        func add(_ title: String, _ action: Selector? = nil, on: Bool = false, value: Any? = nil, to m: NSMenu? = nil) {
            let i = NSMenuItem(title: title, action: action, keyEquivalent: "")
            i.target = self
            i.isEnabled = action != nil
            i.state = on ? .on : .off
            i.representedObject = value
            (m ?? menu).addItem(i)
        }
        if let problem { add("⚠️ " + problem) }
        let keys = keyboard?.names ?? []
        add(keys.isEmpty ? "No keyboard connected" : "Keyboard: " + keys.joined(separator: ", "))
        menu.addItem(.separator())
        add("Instrument")
        for c in instruments() {
            add(c.name, #selector(pick), on: c.id == player.component?.id, value: c.id)
        }
        if player.unit != nil {
            menu.addItem(.separator())
            add("Choose Sound…", #selector(showWindow))
        }
        menu.addItem(.separator())
        let outputs = NSMenu()
        outputs.autoenablesItems = false
        let chosen = settings.string(forKey: "output")
        add("Same as Mac", #selector(pickOutput), on: chosen == nil, to: outputs)
        for d in Output.all() {
            add(d.name + (Output.isBluetooth(d.id) ? " (Bluetooth: expect a delay)" : ""), #selector(pickOutput),
                on: d.uid == chosen, value: d.uid, to: outputs)
        }
        let sound = NSMenuItem(title: "Play Through", action: nil, keyEquivalent: "")
        sound.submenu = outputs
        menu.addItem(sound)
        add("Open at Login", #selector(toggleLogin), on: SMAppService.mainApp.status == .enabled)
        menu.addItem(.separator())
        add("Show Recordings", #selector(showRecordings))
        add("Quit", #selector(quit))
    }

    @objc func pick(_ i: NSMenuItem) {
        guard let c = instruments().first(where: { $0.id == i.representedObject as? String }) else { return }
        if c.id == player.component?.id { showWindow() } else { open(c, showWindow: true) }
    }

    @objc func pickOutput(_ i: NSMenuItem) {
        settings.set(i.representedObject as? String, forKey: "output")
        startAudio()
    }

    @objc func toggleLogin() {
        do {
            if SMAppService.mainApp.status == .enabled { try SMAppService.mainApp.unregister() }
            else { try SMAppService.mainApp.register() }
        } catch { problem = "Open at Login: \(error.localizedDescription)" }
    }

    @objc func showRecordings() { NSWorkspace.shared.open(URL(string: "http://localhost:8765")!) }
    @objc func quit() { NSApp.terminate(nil) }

    @objc func showWindow() {
        guard let unit = player.unit, let name = player.component?.name else { return }
        if let window {
            NSApp.activate(ignoringOtherApps: true)
            return window.makeKeyAndOrderFront(nil)
        }
        unit.auAudioUnit.requestViewController { vc in
            DispatchQueue.main.async {
                guard unit === self.player.unit, self.window == nil else { return }
                let content: NSViewController
                if let vc { content = vc } else {  // the plug-in has no window of its own: show plain sliders
                    content = NSViewController()
                    content.view = AUGenericView(audioUnit: unit.audioUnit)
                }
                let w = NSWindow(contentViewController: content)
                w.title = name
                w.styleMask = [.titled, .closable, .miniaturizable]
                w.isReleasedWhenClosed = false
                w.delegate = self
                w.center()
                self.window = w
                NSApp.activate(ignoringOtherApps: true)
                w.makeKeyAndOrderFront(nil)
            }
        }
    }

    func windowWillClose(_: Notification) { player.save() }  // the window is kept, and hidden, until the instrument changes
}

// MARK: - Command line

func wait(_ seconds: Double, until done: () -> Bool = { false }) {
    let end = Date().addingTimeInterval(seconds)
    while !done(), Date() < end { RunLoop.main.run(until: Date().addingTimeInterval(0.02)) }
}

func test(_ name: String) throws {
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
    for n: UInt8 in [60, 64, 67] { player.send([0x90, n, 90]) }
    let during = try peak(1.5)
    let state = player.unit?.auAudioUnit.fullState.flatMap {
        try? PropertyListSerialization.data(fromPropertyList: $0, format: .binary, options: 0) }
    print("\(c.name): silence \(before), chord \(during), settings \(state?.count ?? 0) bytes")
}

setvbuf(stdout, nil, _IOLBF, 0)
let args = CommandLine.arguments
if args.contains("--list") {
    for c in instruments() { print("\(c.name) (\(c.manufacturerName)) \(c.id)") }
} else if let i = args.firstIndex(of: "--test"), args.count > i + 1 {
    do { try test(args[i + 1]) } catch { print("FAILED: \(error.localizedDescription)"); exit(1) }
    exit(0)
} else {
    let app = NSApplication.shared
    let delegate = App()
    app.delegate = delegate
    app.setActivationPolicy(.accessory)
    app.run()
}
