import Foundation
import Darwin

/// BitTorrent downloads (magnet links and .torrent files), done by aria2, a separate program that
/// ships inside Castnet.app. Castnet starts one aria2 per torrent and follows it through aria2's
/// local control interface (JSON-RPC on 127.0.0.1 with a random secret): progress, peers, the
/// torrent's name, and the speed limit, which follows Castnet's limiter while the torrent runs.
///
/// Files are written into the download's work folder and moved into place when everything has
/// arrived. Pausing stops aria2, which keeps a control file next to the data, so resuming continues
/// where it left off. Castnet doesn't seed: aria2 stops as soon as the download is complete.
public final class TorrentEngine: AsyncEngine {
    private let request: DownloadRequest
    private let config: EngineConfig
    private let runner = ToolRunner()
    private let finishing = NSLock()
    private var _complete = false
    private var complete: Bool {
        get { finishing.lock(); defer { finishing.unlock() }; return _complete }
        set { finishing.lock(); _complete = newValue; finishing.unlock() }
    }

    /// aria2 processes still shutting down, by work folder (a resumed download waits for them).
    private static var exiting: [String: Process] = [:]
    private static let exitingLock = NSLock()

    public init(request: DownloadRequest, config: EngineConfig, workDir: URL) {
        self.request = request
        self.config = config
        super.init(workDir: workDir)
    }

    var dataDir: URL { workDir.appendingPathComponent("data", isDirectory: true) }
    var metaFile: URL { workDir.appendingPathComponent("meta.torrent") }

    public override func stopProcesses() {
        if let p = runner.process, p.isRunning {
            Self.exitingLock.lock(); Self.exiting[workDir.path] = p; Self.exitingLock.unlock()
        }
        runner.terminate()
    }

    public override func run() async throws -> [URL] {
        guard let aria2 = Tools.find("aria2c") else {
            throw CastnetError.toolMissing("torrent support (aria2)")
        }
        await waitForPreviousRun()
        let fm = FileManager.default
        try fm.createDirectory(at: dataDir, withIntermediateDirectories: true)

        // What to give aria2: the saved .torrent (a resumed magnet, or a .torrent fetched before),
        // a .torrent from the web or the disk, or the magnet link.
        var input: [String]
        if fm.fileExists(atPath: metaFile.path) {
            input = ["--torrent-file=\(metaFile.path)"]
        } else if request.url.lowercased().hasPrefix("magnet:") {
            input = [request.url]
        } else {
            try await saveTorrentFile()
            input = ["--torrent-file=\(metaFile.path)"]
        }
        if fm.fileExists(atPath: metaFile.path), let info = TorrentFile.read(metaFile) {
            events.metadata?(info.name, "application/x-bittorrent")
        } else {
            events.metadata?(nil, "application/x-bittorrent")
        }

        let secret = UUID().uuidString.replacingOccurrences(of: "-", with: "")
        guard let port = Self.freePort() else { throw CastnetError.process("No free local port for the torrent engine") }
        let gid = String(format: "%016llx", UInt64.random(in: 1...UInt64.max))
        let state = Paths.support.appendingPathComponent("Torrents", isDirectory: true)
        try? fm.createDirectory(at: state, withIntermediateDirectories: true)
        let limit = config.speedLimit.map { Int($0) } ?? 0
        let args = [
            "--no-conf", "--enable-rpc", "--rpc-listen-all=false", "--rpc-listen-port=\(port)", "--rpc-secret=\(secret)",
            "--stop-with-process=\(getpid())", "--dir=\(dataDir.path)", "--gid=\(gid)",
            "--continue=true", "--seed-time=0", "--bt-save-metadata=true", "--bt-remove-unselected-file=false",
            "--file-allocation=none", "--auto-save-interval=5", "--summary-interval=0", "--console-log-level=error",
            "--enable-dht=true", "--enable-dht6=true", "--dht-file-path=\(state.appendingPathComponent("dht.dat").path)",
            "--dht-file-path6=\(state.appendingPathComponent("dht6.dat").path)", "--bt-enable-lpd=true",
            // aria2 has no DHT starting point of its own: magnet links without trackers need one.
            "--dht-entry-point=router.bittorrent.com:6881", "--dht-entry-point6=dht.libtorrent.org:25401",
            "--enable-peer-exchange=true", "--listen-port=6881-6999", "--dht-listen-port=6881-6999",
            "--bt-detach-seed-only=true", "--max-overall-download-limit=\(limit)", "--allow-overwrite=false",
            "--auto-file-renaming=false",
        ] + input

        report(0, nil, input.first?.hasPrefix("magnet:") == true ? "Getting torrent info from peers…" : "Looking for peers…")
        let rpc = Aria2RPC(port: port, secret: secret)
        return try await withThrowingTaskGroup(of: [URL]?.self) { group in
            group.addTask {
                let (status, tail) = try await self.runner.run(aria2, args, cwd: self.workDir)
                if self.complete { return nil }   // Castnet stopped it: the torrent is complete
                try Task.checkCancellation()
                if self.isUserCancelled { throw CancellationError() }
                // aria2 only exits by itself when something is wrong (Castnet stops it otherwise).
                throw CastnetError.process(Self.errorText(tail) ?? "The torrent engine stopped (status \(status))")
            }
            group.addTask { try await self.follow(rpc, gid: gid, appliedLimit: limit) }
            defer { group.cancelAll() }
            // The files are returned once aria2 has really exited (its files are closed).
            var files: [URL]?
            var exited = false
            while let r = try await group.next() {
                if let f = r { files = f } else { exited = true }
                if exited, let f = files { return f }
            }
            throw CancellationError()
        }
    }

    /// Polls aria2 once a second until the torrent is complete, then stops it and returns the files.
    private func follow(_ rpc: Aria2RPC, gid start: String, appliedLimit: Int) async throws -> [URL]? {
        var gid = start
        var applied = appliedLimit
        var named = false
        var silent = 0
        while true {
            try await Task.sleep(nanoseconds: 1_000_000_000)
            try Task.checkCancellation()
            guard let s = try? await rpc.call("aria2.tellStatus", [gid]) as? [String: Any] else {
                silent += 1
                if silent > 30 { throw CastnetError.process("The torrent engine stopped answering") }
                continue
            }
            silent = 0
            // Castnet's speed limiter applies to the torrent while it runs.
            let want = config.speedLimit.map { Int($0) } ?? 0
            if want != applied, (try? await rpc.call("aria2.changeGlobalOption", [["max-overall-download-limit": String(want)]])) != nil {
                applied = want
            }
            let status = s["status"] as? String ?? ""
            let followed = (s["followedBy"] as? [String])?.first
            // The magnet's first step only fetches the torrent's description; the files follow.
            if status == "complete", let next = followed {
                gid = next
                saveMetadata()
                continue
            }
            if status == "error" || status == "removed" {
                let msg = (s["errorMessage"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                throw CastnetError.process(msg.map { "Torrent: \($0)" } ?? "The torrent stopped with an error")
            }
            let isMeta = gid == start && request.url.lowercased().hasPrefix("magnet:") && !FileManager.default.fileExists(atPath: metaFile.path)
            let total = Int64(s["totalLength"] as? String ?? "") ?? 0
            let done = Int64(s["completedLength"] as? String ?? "") ?? 0
            let peers = Int(s["connections"] as? String ?? "") ?? 0
            let seeds = Int(s["numSeeders"] as? String ?? "") ?? 0
            if !named, !isMeta, let name = ((s["bittorrent"] as? [String: Any])?["info"] as? [String: Any])?["name"] as? String, !name.isEmpty {
                named = true
                saveMetadata()
                events.metadata?(name, "application/x-bittorrent")
            }
            if status == "complete" {
                complete = true
                report(done, total > 0 ? total : nil, "Finishing…")
                if (try? await rpc.call("aria2.forceShutdown", [])) == nil { runner.terminate() }
                return finishedFiles()
            }
            if isMeta {
                report(0, nil, peers > 0 ? "Getting torrent info from \(peers) peer\(peers == 1 ? "" : "s")…" : "Getting torrent info from peers…")
            } else {
                let who = total > 0 && done >= total ? "Finishing…"
                    : peers == 0 ? "Looking for peers…"
                    : "\(peers) peer\(peers == 1 ? "" : "s")" + (seeds > 0 ? " · \(seeds) seed\(seeds == 1 ? "" : "s")" : "")
                report(done, total > 0 ? total : nil, who)
            }
        }
    }

    /// Keeps the torrent's description (aria2 saved it as <info hash>.torrent) so a resumed magnet
    /// download doesn't have to ask peers again.
    private func saveMetadata() {
        let fm = FileManager.default
        guard !fm.fileExists(atPath: metaFile.path),
              let saved = (try? fm.contentsOfDirectory(at: dataDir, includingPropertiesForKeys: nil))?
                .first(where: { Self.isMetadataName($0.lastPathComponent) }) else { return }
        try? fm.copyItem(at: saved, to: metaFile)
    }

    static func isMetadataName(_ name: String) -> Bool {
        name.range(of: "^[0-9a-fA-F]{40}\\.torrent$", options: .regularExpression) != nil
    }

    /// The torrent's top-level files and folders (without aria2's own files).
    private func finishedFiles() -> [URL] {
        let all = (try? FileManager.default.contentsOfDirectory(at: dataDir, includingPropertiesForKeys: nil)) ?? []
        return all.filter { u in
            let n = u.lastPathComponent
            return !n.hasSuffix(".aria2") && !Self.isMetadataName(n) && !n.hasPrefix(".")
        }.sorted { $0.lastPathComponent < $1.lastPathComponent }
    }

    /// A .torrent on the web (fetched with the browser's cookies, once) or on the disk.
    private func saveTorrentFile() async throws {
        guard let url = URL(string: request.url) else { throw CastnetError.invalid("Bad torrent address") }
        let data: Data
        if url.isFileURL {
            data = try Data(contentsOf: url)
        } else {
            let session = URLSession(configuration: RequestContext.sessionConfiguration(maxConnectionsPerHost: 2))
            defer { session.finishTasksAndInvalidate() }
            do { (data, _) = try await RequestContext(request: request).fetch(url, session: session) }
            catch CastnetError.http(let code, _) where isLinkError(code) { throw CastnetError.linkExpired }
        }
        guard TorrentFile.parse(data) != nil else {
            throw CastnetError.invalid("That link didn’t give a .torrent file (maybe a sign-in page)")
        }
        try data.write(to: metaFile, options: .atomic)
    }

    private static func previousRunActive(_ key: String) -> Bool {
        exitingLock.lock(); defer { exitingLock.unlock() }
        guard let p = exiting[key], p.isRunning else { exiting.removeValue(forKey: key); return false }
        return true
    }

    private func waitForPreviousRun() async {
        for _ in 0..<100 {
            guard Self.previousRunActive(workDir.path) else { return }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
    }

    static func errorText(_ tail: String) -> String? {
        let lines = tail.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
        return lines.last(where: { $0.contains("errorCode=") || $0.hasPrefix("Exception") || $0.contains("ERROR") })
            .map { $0.replacingOccurrences(of: #"^.*?\] ?"#, with: "", options: .regularExpression) }
    }

    /// A port nothing listens on (the kernel picks one).
    static func freePort() -> Int? {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        addr.sin_port = 0
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        let bound = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, len) } }
        guard bound == 0 else { return nil }
        let got = withUnsafeMutablePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &len) } }
        guard got == 0 else { return nil }
        return Int(UInt16(bigEndian: addr.sin_port))
    }
}

/// aria2's JSON-RPC interface on 127.0.0.1.
struct Aria2RPC {
    let port: Int
    let secret: String
    private static let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 5
        c.connectionProxyDictionary = [:]
        return URLSession(configuration: c)
    }()

    func call(_ method: String, _ params: [Any]) async throws -> Any? {
        var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/jsonrpc")!)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["jsonrpc": "2.0", "id": "castnet", "method": method,
                                                                     "params": ["token:\(secret)"] + params])
        let (data, _) = try await Self.session.data(for: req)
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw CastnetError.invalid("Bad answer") }
        if let err = obj["error"] as? [String: Any] { throw CastnetError.process(err["message"] as? String ?? "aria2 error") }
        return obj["result"]
    }
}

/// Reads what Castnet needs from a .torrent file (bencoded): the name, the size and the file list.
public struct TorrentFile {
    public var name: String
    public var size: Int64
    public var files: [(path: String, size: Int64)]

    public static func read(_ url: URL) -> TorrentFile? { (try? Data(contentsOf: url)).flatMap(parse) }

    public static func parse(_ data: Data) -> TorrentFile? {
        var p = Bencode(bytes: [UInt8](data))
        guard case let .dict(top)? = p.value(), case let .dict(info)? = top["info"] else { return nil }
        guard case let .bytes(nameBytes)? = info["name.utf-8"] ?? info["name"] else { return nil }
        let name = String(decoding: nameBytes, as: UTF8.self)
        if case let .int(len)? = info["length"] { return TorrentFile(name: name, size: len, files: [(name, len)]) }
        guard case let .list(list)? = info["files"] else { return nil }
        var files: [(String, Int64)] = []
        for case let .dict(f) in list {
            guard case let .int(len)? = f["length"], case let .list(parts)? = f["path.utf-8"] ?? f["path"] else { continue }
            let path = parts.compactMap { v -> String? in if case let .bytes(b) = v { return String(decoding: b, as: UTF8.self) }; return nil }
            files.append((([name] + path).joined(separator: "/"), len))
        }
        return files.isEmpty ? nil : TorrentFile(name: name, size: files.reduce(0) { $0 + $1.1 }, files: files)
    }
}

/// A minimal bencode reader (enough for .torrent files).
struct Bencode {
    indirect enum Value { case int(Int64), bytes([UInt8]), list([Value]), dict([String: Value]) }
    let bytes: [UInt8]
    var i = 0
    init(bytes: [UInt8]) { self.bytes = bytes }

    mutating func value(depth: Int = 0) -> Value? {
        guard i < bytes.count, depth < 64 else { return nil }
        switch bytes[i] {
        case UInt8(ascii: "i"):
            i += 1
            guard let end = bytes[i...].firstIndex(of: UInt8(ascii: "e")),
                  let n = Int64(String(decoding: bytes[i..<end], as: UTF8.self)) else { return nil }
            i = end + 1
            return .int(n)
        case UInt8(ascii: "l"):
            i += 1
            var out: [Value] = []
            while i < bytes.count, bytes[i] != UInt8(ascii: "e") {
                guard let v = value(depth: depth + 1) else { return nil }
                out.append(v)
            }
            guard i < bytes.count else { return nil }
            i += 1
            return .list(out)
        case UInt8(ascii: "d"):
            i += 1
            var out: [String: Value] = [:]
            while i < bytes.count, bytes[i] != UInt8(ascii: "e") {
                guard case let .bytes(k)? = value(depth: depth + 1), let v = value(depth: depth + 1) else { return nil }
                out[String(decoding: k, as: UTF8.self)] = v
            }
            guard i < bytes.count else { return nil }
            i += 1
            return .dict(out)
        case UInt8(ascii: "0")...UInt8(ascii: "9"):
            guard let colon = bytes[i...].firstIndex(of: UInt8(ascii: ":")),
                  let len = Int(String(decoding: bytes[i..<colon], as: UTF8.self)), len >= 0,
                  colon + 1 + len <= bytes.count else { return nil }
            let s = Array(bytes[(colon + 1)..<(colon + 1 + len)])
            i = colon + 1 + len
            return .bytes(s)
        default:
            return nil
        }
    }
}

/// Magnet links: the display name and info hash.
public enum Magnet {
    public static func isMagnet(_ s: String) -> Bool {
        s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().hasPrefix("magnet:?") && infoHash(s) != nil
    }

    public static func infoHash(_ s: String) -> String? {
        guard let items = URLComponents(string: s.trimmingCharacters(in: .whitespacesAndNewlines))?.queryItems else { return nil }
        for it in items where it.name.lowercased() == "xt" {
            let v = it.value ?? ""
            for prefix in ["urn:btih:", "urn:btmh:"] where v.lowercased().hasPrefix(prefix) {
                return String(v.dropFirst(prefix.count))
            }
        }
        return nil
    }

    public static func displayName(_ s: String) -> String? {
        // Magnet links write spaces as "+" (form encoding), which URLComponents leaves alone.
        guard let raw = URLComponents(string: s)?.percentEncodedQueryItems?.first(where: { $0.name.lowercased() == "dn" })?.value else { return nil }
        let name = (raw.replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? raw).trimmingCharacters(in: .whitespaces)
        return name.isEmpty ? nil : name
    }
}
