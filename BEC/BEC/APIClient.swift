import Foundation

// One place for the Supabase origin, the client header and error mapping.
// Services take a transport so tests can count requests without the network.

protocol HTTPTransport {
    func send(_ request: URLRequest) async throws -> (Data, URLResponse)
}

struct URLSessionTransport: HTTPTransport {
    var session: URLSession = .shared

    func send(_ request: URLRequest) async throws -> (Data, URLResponse) {
        try await session.data(for: request, delegate: NoRedirects.shared)
    }

    // Provider-backed responses never redirect. Refuse instead of following.
    private final class NoRedirects: NSObject, URLSessionTaskDelegate {
        static let shared = NoRedirects()
        func urlSession(_ session: URLSession, task: URLSessionTask,
                        willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest,
                        completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }
}

enum APIError: Error, Equatable {
    case offline
    /// Burst filter or shared spending cap. Seconds from Retry-After when sent.
    case throttled(retryAfter: Int?)
    case notFound
    /// A server switch turned this feature off.
    case disabled
    case unavailable
    case invalidResponse
}

struct APIClient {
    static let baseURL = URL(string: "https://zpstulodssnymskvjuya.supabase.co/functions/v1/")!
    static let clientHeader = "x-bec-client"
    static let clientVersion = "2"

    var transport: HTTPTransport = URLSessionTransport()

    static func url(_ function: String) -> URL {
        baseURL.appendingPathComponent(function)
    }

    func makeRequest<Body: Encodable>(_ function: String, body: Body, timeout: TimeInterval = 15) throws -> URLRequest {
        var request = URLRequest(url: Self.url(function), timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(Self.clientVersion, forHTTPHeaderField: Self.clientHeader)
        request.httpBody = try JSONEncoder().encode(body)
        return request
    }

    /// Sends a POST and returns the body of a 200 response. Every other status
    /// becomes an APIError before anything is decoded.
    func post<Body: Encodable>(_ function: String, body: Body, timeout: TimeInterval = 15) async throws -> (Data, HTTPURLResponse) {
        let request = try makeRequest(function, body: body, timeout: timeout)
        let result: (Data, URLResponse)
        do {
            result = try await transport.send(request)
        } catch let error as URLError {
            switch error.code {
            case .cancelled:
                throw CancellationError()
            case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed,
                 .internationalRoamingOff, .cannotFindHost, .cannotConnectToHost:
                throw APIError.offline
            default:
                throw APIError.unavailable
            }
        }
        let (data, response) = result
        guard let http = response as? HTTPURLResponse else { throw APIError.invalidResponse }
        switch http.statusCode {
        case 200:
            return (data, http)
        case 404:
            throw APIError.notFound
        case 429:
            let seconds = http.value(forHTTPHeaderField: "Retry-After").flatMap { Int($0) }
            throw APIError.throttled(retryAfter: seconds.map { max(0, $0) })
        case 503 where Self.errorCode(in: data) == "disabled":
            throw APIError.disabled
        default:
            throw APIError.unavailable
        }
    }

    func decode<Response: Decodable, Body: Encodable>(_ type: Response.Type, from function: String,
                                                       body: Body, timeout: TimeInterval = 15) async throws -> Response {
        let (data, _) = try await post(function, body: body, timeout: timeout)
        do {
            return try JSONDecoder().decode(Response.self, from: data)
        } catch {
            throw APIError.invalidResponse
        }
    }

    static func errorCode(in data: Data) -> String? {
        struct Body: Decodable { let code: String? }
        return (try? JSONDecoder().decode(Body.self, from: data))?.code
    }
}

// Third-party credits that Google returns with Places content. Shown with it.
struct ProviderAttribution: Codable, Hashable {
    let provider: String
    let providerUri: String?

    var url: URL? {
        guard let providerUri, let url = URL(string: providerUri),
              url.scheme == "https" else { return nil }
        return url
    }
}
