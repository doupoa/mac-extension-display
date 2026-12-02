import AppKit
import CoreGraphics
import CoreMedia
import CoreVideo
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

enum DisplayError: LocalizedError {
    case permission, create, mirrored, unavailable, wrongSize
    var errorDescription: String? {
        switch self {
        case .permission: return "请在 Mac 的「系统设置 → 隐私与安全性 → 屏幕与系统音频录制」允许 Mac 扩展屏，然后重新打开应用。"
        case .create: return "macOS 未能创建虚拟显示器。"
        case .mirrored: return "检测到显示器处于镜像状态。请在 Mac 的「系统设置 → 显示器」设为扩展显示器。"
        case .unavailable: return "找不到刚创建的虚拟显示器。"
        case .wrongSize: return "macOS 未能按接收屏幕的分辨率创建显示器。"
        }
    }
}

// The one pipe carries length-prefixed JSON events and PNGs to the local server.
final class Wire {
    let handle: FileHandle
    let queue = DispatchQueue(label: "screen-extension.wire")
    init(_ handle: FileHandle) { self.handle = handle }

    func write(_ bytes: Data) {
        var size = UInt32(bytes.count).bigEndian
        let packet = withUnsafeBytes(of: &size) { Data($0) } + bytes
        queue.sync {
            do { try handle.write(contentsOf: packet) }
            catch { DispatchQueue.main.async { NSApp.terminate(nil) } }
        }
    }

    func event(_ type: String, _ values: [String: Any] = [:]) {
        let fields = values.merging(["event": type]) { current, _ in current }
        if let data = try? JSONSerialization.data(withJSONObject: fields) { write(data) }
    }
}

final class CaptureOutput: NSObject, SCStreamOutput, SCStreamDelegate {
    let wire: Wire
    let width: Int
    let height: Int
    let id: String
    let queue = DispatchQueue(label: "screen-extension.png")
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    private let snapshot: NSMutableData
    private var hasFrame = false
    var onError: ((Error) -> Void)?

    init(wire: Wire, width: Int, height: Int, id: String) {
        self.wire = wire
        self.width = width
        self.height = height
        self.id = id
        self.snapshot = NSMutableData(length: width * height * 4)!
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        onError?(error)
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sample.isValid,
              let metadata = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
                as? [[SCStreamFrameInfo: Any]])?.first,
              let status = metadata[.status] as? Int,
              SCFrameStatus(rawValue: status) == .complete,
              let buffer = sample.imageBuffer,
              CVPixelBufferGetWidth(buffer) == width,
              CVPixelBufferGetHeight(buffer) == height,
              CVPixelBufferLockBaseAddress(buffer, .readOnly) == kCVReturnSuccess else { return }

        let bounds: CGRect
        if let base = CVPixelBufferGetBaseAddress(buffer) {
            bounds = ExtensionCopyChangedPixels(base.assumingMemoryBound(to: UInt8.self),
                                                CVPixelBufferGetBytesPerRow(buffer),
                                                snapshot.mutableBytes.assumingMemoryBound(to: UInt8.self),
                                                width, height, !hasFrame)
        } else {
            bounds = .null
        }
        CVPixelBufferUnlockBaseAddress(buffer, .readOnly)
        guard !bounds.isNull else { return }
        hasFrame = true
        send(bounds)
    }

    func keyframe() {
        queue.async {
            if self.hasFrame { self.send(CGRect(x: 0, y: 0, width: self.width, height: self.height)) }
        }
    }

    private func send(_ bounds: CGRect) {
        let full = bounds.width == CGFloat(width) && bounds.height == CGFloat(height)
        guard let provider = CGDataProvider(dataInfo: nil, data: snapshot.bytes, size: snapshot.length, releaseData: { _, _, _ in }),
              let image = CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32,
                                  bytesPerRow: width * 4, space: colorSpace,
                                  bitmapInfo: [.byteOrder32Little, CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipFirst.rawValue)],
                                  provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent),
              let region = full ? image : image.cropping(to: bounds)
        else { return }
        let bytes = NSMutableData()
        guard let encoder = CGImageDestinationCreateWithData(bytes, UTType.png.identifier as CFString, 1, nil) else { return }
        CGImageDestinationAddImage(encoder, region, nil)
        guard CGImageDestinationFinalize(encoder) else { return }

        var packet = Data(id.utf8)
        for value in [bounds.minX, bounds.minY, bounds.width, bounds.height] {
            var number = UInt16(value).bigEndian
            withUnsafeBytes(of: &number) { packet.append(contentsOf: $0) }
        }
        packet.append(bytes as Data)
        wire.write(packet)
    }
}

@MainActor
final class Capture {
    let wire: Wire
    private var display: ExtensionDisplay?
    private var stream: SCStream?
    private var output: CaptureOutput?
    private var activeID: String?
    private var job: Task<Void, Never>?

    init(wire: Wire) { self.wire = wire }

    func checkPermission(prompt: Bool) -> Bool {
        if CGPreflightScreenCaptureAccess() { return true }
        return prompt && CGRequestScreenCaptureAccess()
    }

    func start(id: String, width: Int, height: Int, probe: Bool = false) {
        guard activeID == nil else { return }
        activeID = id
        job = Task { [self] in
            do {
                if !probe && !checkPermission(prompt: true) { throw DisplayError.permission }
                let native = try await makeDisplay(width: width, height: height)
                wire.event("display", ["id": id, "displayID": native.displayID, "width": width, "height": height])
                if probe { return }

                let source = try await captureSource(id: native.displayID)
                try Task.checkCancellation()
                let filter = SCContentFilter(display: source, excludingWindows: [])
                let config = SCStreamConfiguration()
                config.width = width
                config.height = height
                config.minimumFrameInterval = CMTime(value: 1, timescale: 24)
                config.queueDepth = 3
                config.pixelFormat = kCVPixelFormatType_32BGRA
                config.colorSpaceName = CGColorSpace.sRGB
                config.showsCursor = true

                let receiver = CaptureOutput(wire: wire, width: width, height: height, id: id)
                receiver.onError = { [weak self] error in
                    Task { @MainActor in
                        guard let self, self.activeID == id else { return }
                        self.wire.event("error", ["id": id, "message": error.localizedDescription])
                    }
                }
                let next = SCStream(filter: filter, configuration: config, delegate: receiver)
                try next.addStreamOutput(receiver, type: .screen, sampleHandlerQueue: receiver.queue)
                output = receiver
                stream = next
                try await next.startCapture()
                try Task.checkCancellation()
                wire.event("capturing", ["id": id])
            } catch is CancellationError {
                // stop() waits for this task before cleaning up.
            } catch {
                wire.event("error", ["id": id, "message": error.localizedDescription])
            }
        }
    }

    private func makeDisplay(width: Int, height: Int) async throws -> ExtensionDisplay {
        guard let next = ExtensionDisplay(width: UInt32(width), height: UInt32(height)) else {
            throw DisplayError.create
        }
        display = next
        let id = next.displayID
        for _ in 0..<30 {
            if CGDisplayIsActive(id) != 0, CGDisplayPixelsWide(id) == width, CGDisplayPixelsHigh(id) == height {
                guard CGDisplayIsInMirrorSet(id) == 0 else { throw DisplayError.mirrored }
                return next
            }
            try await Task.sleep(for: .milliseconds(100))
        }
        if CGDisplayIsActive(id) == 0 { throw DisplayError.unavailable }
        throw DisplayError.wrongSize
    }

    private func captureSource(id: CGDirectDisplayID) async throws -> SCDisplay {
        for _ in 0..<16 {
            let shareable = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            if let source = shareable.displays.first(where: { $0.displayID == id }) { return source }
            try await Task.sleep(for: .milliseconds(250))
        }
        throw DisplayError.unavailable
    }

    func keyframe(id: String) {
        if activeID == id { output?.keyframe() }
    }

    func stop(id: String) async {
        guard activeID == id else { return }
        job?.cancel()
        await job?.value
        if let stream { try? await stream.stopCapture() }
        stream = nil
        output = nil
        display = nil
        job = nil
        activeID = nil
        wire.event("stopped", ["id": id])
    }
}

@MainActor
final class App: NSObject, NSApplicationDelegate {
    private let child = Process()
    private var capture: Capture?
    private var incoming = Data()
    private var output: FileHandle?
    private var diagnostics: FileHandle?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let options = CommandLine.arguments.dropFirst()
        if options.contains("--probe-display") || options.contains("--probe-capture") {
            let wire = Wire(.standardOutput)
            let capture = Capture(wire: wire)
            self.capture = capture
            let probe = options.contains("--probe-display")
            let probeID = String(repeating: "0", count: 32)
            capture.start(id: probeID, width: 1920, height: 1080, probe: probe)
            Task {
                try? await Task.sleep(for: .seconds(probe ? 3 : 10))
                await capture.stop(id: probeID)
                NSApp.terminate(nil)
            }
            return
        }
        do { try launchServer(autoOpen: !options.contains("--no-open")) }
        catch {
            let alert = NSAlert(error: error)
            NSApp.activate(ignoringOtherApps: true)
            alert.runModal()
            NSApp.terminate(nil)
        }
    }

    private func launchServer(autoOpen: Bool) throws {
        let env = ProcessInfo.processInfo.environment
        let home = FileManager.default.homeDirectoryForCurrentUser
        let pathCandidates = (env["PATH"] ?? "").split(separator: ":").map { String($0) + "/node" }
        let candidates = [env["MAC_EXTENSION_NODE"]].compactMap { $0 } + [home.appendingPathComponent(".local/bin/node").path,
                          "/opt/homebrew/bin/node", "/usr/local/bin/node"] + pathCandidates
        guard let node = candidates.first(where: FileManager.default.isExecutableFile(atPath:)) else {
            throw NSError(domain: "Mac 扩展屏", code: 1, userInfo: [NSLocalizedDescriptionKey: "未找到 Node.js 22。"])
        }

        let resources = Bundle.main.resourceURL!
        let dataDir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("MacExtensionDisplay")
        try FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])

        let frames = Pipe()
        let commands = Pipe()
        let errors = Pipe()
        let wire = Wire(frames.fileHandleForWriting)
        let capture = Capture(wire: wire)
        self.capture = capture

        child.executableURL = URL(fileURLWithPath: node)
        child.arguments = [resources.appendingPathComponent("server.mjs").path, dataDir.path]
        child.standardInput = frames
        child.standardOutput = commands
        child.standardError = errors
        diagnostics = errors.fileHandleForReading
        diagnostics?.readabilityHandler = { handle in
            let data = handle.availableData
            if !data.isEmpty { FileHandle.standardError.write(data) }
        }
        child.terminationHandler = { process in
            let status = process.terminationStatus
            DispatchQueue.main.async {
                if status != 0 {
                    let alert = NSAlert()
                    alert.messageText = "Mac 扩展屏未能继续运行"
                    alert.informativeText = "请确认 Node.js 22 可用，以及 TCP 端口 48764 和 48765 空闲。"
                    NSApp.activate(ignoringOtherApps: true)
                    alert.runModal()
                }
                NSApp.terminate(nil)
            }
        }
        output = commands.fileHandleForReading
        output?.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if !data.isEmpty {
                DispatchQueue.main.async { self?.readCommands(data, autoOpen: autoOpen) }
            }
        }
        try child.run()
    }

    private func readCommands(_ data: Data, autoOpen: Bool) {
        incoming.append(data)
        while let end = incoming.firstIndex(of: 10) {
            let line = Data(incoming[..<end])
            incoming.removeSubrange(...end)
            guard let command = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any],
                  let action = command["action"] as? String, let capture else { continue }
            switch action {
            case "ready":
                if autoOpen { NSWorkspace.shared.open(URL(string: "http://127.0.0.1:48764/")!) }
                capture.wire.event("permission", ["granted": capture.checkPermission(prompt: false)])
            case "permission":
                capture.wire.event("permission", ["granted": capture.checkPermission(prompt: true)])
            case "settings":
                NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")!)
            case "start":
                if let id = command["id"] as? String, let width = command["width"] as? Int, let height = command["height"] as? Int {
                    capture.start(id: id, width: width, height: height)
                }
            case "keyframe":
                if let id = command["id"] as? String { capture.keyframe(id: id) }
            case "stop":
                if let id = command["id"] as? String { Task { await capture.stop(id: id) } }
            case "quit": NSApp.terminate(nil)
            default: break
            }
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        NSWorkspace.shared.open(URL(string: "http://127.0.0.1:48764/")!)
        return false
    }

    func applicationWillTerminate(_ notification: Notification) {
        output?.readabilityHandler = nil
        diagnostics?.readabilityHandler = nil
        if child.isRunning { child.terminate() }
    }
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    let delegate = App()
    app.setActivationPolicy(.accessory)
    app.delegate = delegate
    app.run()
}
