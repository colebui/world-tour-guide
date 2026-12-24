import Foundation

/// Why one of the backend's routes didn't answer.
nonisolated enum BackendFailure: Error, Equatable {
    /// The app is newer than the backend, which doesn't have this route yet.
    case notThere
    /// This person's limit for the day is used up.
    case limitReached
    case status(Int)
}

extension Backend {
    /// Sends `body` to one of the `api` function's routes (functions/src/api.ts) and reads the answer.
    static func post<Reply: Decodable>(_ route: String, _ body: some Encodable, timeout: TimeInterval = 20) async throws -> Reply {
        guard let api = url(for: "api") else { throw BackendFailure.notThere }
        var request = URLRequest(url: api.appending(path: route), timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        for (key, value) in await BackendAuth.headers() { request.setValue(value, forHTTPHeaderField: key) }
        request.httpBody = try JSONEncoder().encode(body)
        let (data, response) = try await URLSession.shared.data(for: request)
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
}
