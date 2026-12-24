import Foundation

/// Why one of the backend's routes didn't answer.
nonisolated enum BackendFailure: Error, Equatable {
    /// The app is newer than the backend, which doesn't have this route yet.
    case notThere
    /// This person's limit for the day is used up.
    case limitReached
    case status(Int)
}

/// One Cloud Function, `api`, has a route for everything the app asks (functions/src/api.ts). A
/// backend from before December 2026 doesn't have it. Its few routes were functions of their own, so
/// those are asked next.
extension Backend {
    /// Sends `body` to a route and reads the answer.
    static func post<Reply: Decodable>(_ route: String, _ body: some Encodable, timeout: TimeInterval = 20) async throws -> Reply {
        var request = try await request(route, body, timeout: timeout)
        var (data, response) = try await notOnADeadLine { try await URLSession.shared.data(for: request) }
        if hasNoAPI(response) {
            request.url = url(for: route)
            (data, response) = try await notOnADeadLine { try await URLSession.shared.data(for: request) }
        }
        return try read(data, status: (response as? HTTPURLResponse)?.statusCode ?? 0)
    }

    /// Turns a response into what was asked for, or into the reason there is none.
    static func read<Reply: Decodable>(_ data: Data, status: Int) throws -> Reply {
        switch status {
        case 200: return try JSONDecoder().decode(Reply.self, from: data)
        case 404: throw BackendFailure.notThere
        // The other 429s pass sooner: too many requests in a minute, or from one network in an hour.
        case 429 where errorCode(in: data) == "daily_cap_reached": throw BackendFailure.limitReached
        default: throw BackendFailure.status(status)
        }
    }

    /// Sends `body` to a route that answers bit by bit, as Server-Sent Events. `timeout` is for the pauses in between.
    static func stream(_ route: String, _ body: some Encodable, timeout: TimeInterval) async throws -> (URLSession.AsyncBytes, status: Int) {
        var request = try await request(route, body, timeout: timeout)
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        var (bytes, response) = try await begin(request)
        if hasNoAPI(response) {
            request.url = url(for: route)
            (bytes, response) = try await begin(request)
        }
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

    /// For a function that isn't there Google answers with a web page. Our own 404s are JSON and say something else, for
    /// example that Google Maps no longer has a place.
    static func hasNoAPI(_ response: URLResponse) -> Bool {
        (response as? HTTPURLResponse)?.statusCode == 404 && response.mimeType != "application/json"
    }

    static func request(_ route: String, _ body: some Encodable, timeout: TimeInterval = 20) async throws -> URLRequest {
        guard let api = url(for: "api") else { throw BackendFailure.notThere }
        var request = URLRequest(url: api.appending(path: route), timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        for (name, value) in await BackendAuth.headers() { request.setValue(value, forHTTPHeaderField: name) }
        request.httpBody = try JSONEncoder().encode(body)
        return request
    }

    /// Gets the sign-in tokens and a connection ready, and wakes the server in case it's asleep, so
    /// that nobody waits for that after tapping a place. All routes are one server, and this one
    /// answers a GET at once, saying that it can't be asked that way.
    static func wakeUp() async {
        guard var request = try? await request("timings", [String: String](), timeout: 10) else { return }
        request.httpMethod = "GET"
        request.httpBody = nil
        request.cachePolicy = .reloadIgnoringLocalCacheData
        _ = try? await notOnADeadLine { try await URLSession.shared.data(for: request) }
    }
}
