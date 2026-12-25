import Foundation

/// Why one of the backend's routes didn't answer.
nonisolated enum BackendFailure: Error, Equatable {
    /// The app is newer than the backend, which doesn't have this route yet.
    case notThere
    /// One of the limits, of this person or of everyone together.
    case limited(ServerLimit)
    case refused(Int, code: String?)

    init(status: Int, code: String?) {
        if let limit = ServerLimit(status: status, code: code) {
            self = .limited(limit)
        } else if status == 404, code == nil || code == "not_found" {
            self = .notThere
        } else {
            self = .refused(status, code: code)
        }
    }
}

/// One Cloud Function, `api`, has a route for everything the app asks (functions/src/api.ts).
extension Backend {
    /// Sends `body` to a route and reads the answer.
    static func post<Reply: Decodable>(_ route: String, _ body: some Encodable, timeout: TimeInterval = 20) async throws -> Reply {
        let request = try await request(route, body, timeout: timeout)
        let (data, response) = try await notOnADeadLine { try await URLSession.shared.data(for: request) }
        return try read(data, status: (response as? HTTPURLResponse)?.statusCode ?? 0)
    }

    /// Turns a response into what was asked for, or into the reason there is none.
    static func read<Reply: Decodable>(_ data: Data, status: Int) throws -> Reply {
        guard status == 200 else { throw BackendFailure(status: status, code: errorCode(in: data)) }
        return try JSONDecoder().decode(Reply.self, from: data)
    }

    /// Sends `body` to a route that answers bit by bit, as Server-Sent Events. `timeout` is for the pauses in between.
    static func stream(_ route: String, _ body: some Encodable, timeout: TimeInterval) async throws -> (URLSession.AsyncBytes, status: Int) {
        var request = try await request(route, body, timeout: timeout)
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        let (bytes, response) = try await begin(request)
        return (bytes, (response as? HTTPURLResponse)?.statusCode ?? 0)
    }

    /// Waits for a reply to begin, which takes a few seconds even for a new guide. If nothing comes, it asks once more
    /// and waits longer, in case the server is only slow.
    static func begin(_ request: URLRequest, within limit: Duration = .seconds(25)) async throws -> (URLSession.AsyncBytes, URLResponse) {
        func ask(_ limit: Duration) async throws -> (URLSession.AsyncBytes, URLResponse) {
            let asking = Task { try await URLSession.shared.bytes(for: request) }
            let alarm = Task {
                try await Task.sleep(for: limit)
                asking.cancel()
            }
            defer { alarm.cancel() }
            do {
                return try await withTaskCancellationHandler { try await asking.value } onCancel: { asking.cancel() }
            } catch {
                throw asking.isCancelled && !Task.isCancelled ? URLError(.timedOut) : error
            }
        }
        do { return try await notOnADeadLine { try await ask(limit) } }
        catch let error as URLError where error.code == .timedOut { return try await notOnADeadLine { try await ask(limit * 2) } }
    }

    /// iOS keeps connections open and doesn't always notice when one has died, for example on the way out of a café's
    /// Wi-Fi. Everything asked on it waits in vain. So after a request without an answer the next one gets a new connection.
    nonisolated static func notOnADeadLine<Reply>(_ ask: () async throws -> Reply) async throws -> Reply {
        do {
            return try await ask()
        } catch let error as URLError where error.code == .timedOut {
            await URLSession.shared.flush()
            throw error
        }
    }

    /// Waits for `work`, but no longer than `limit`. After that it goes on by itself, ready for the next try: Firebase gives
    /// each token up to a minute and can't be stopped, and nobody should look at a spinner that long.
    static func wait<Answer: Sendable>(for limit: Duration, _ work: @escaping () async -> Answer) async throws -> Answer {
        let (answers, inbox) = AsyncStream.makeStream(of: Answer?.self)
        Task { inbox.yield(await work()) }
        let alarm = Task {
            try await Task.sleep(for: limit)
            inbox.yield(nil)
        }
        defer { alarm.cancel() }
        for await answer in answers {
            guard let answer else { throw URLError(.timedOut) }
            return answer
        }
        throw CancellationError()
    }

    static func request(_ route: String, _ body: some Encodable, timeout: TimeInterval = 20) async throws -> URLRequest {
        guard let api = url(for: "api") else { throw BackendFailure.notThere }
        var request = URLRequest(url: api.appending(path: route), timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let headers = try await wait(for: .seconds(min(timeout, 25))) { await BackendAuth.headers() }
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        request.httpBody = try JSONEncoder().encode(body)
        return request
    }

    /// Gets the sign-in tokens and a connection ready, and wakes the server in case it's asleep, so
    /// that nobody waits for that after tapping a place. All routes are one server, and this one
    /// answers a GET at once, saying that it can't be asked that way. It doesn't look for tokens before
    /// that, so the server wakes up while they're on their way.
    static func wakeUp() async {
        guard let api = url(for: "api") else { return }
        async let tokens = BackendAuth.headers()
        let hello = URLRequest(url: api.appending(path: "timings"), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        _ = try? await notOnADeadLine { try await URLSession.shared.data(for: hello) }
        _ = await tokens
    }
}
