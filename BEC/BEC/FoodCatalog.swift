import Foundation
import UIKit

enum FoodCatalog {
    private static let endpoint = URL(string: "https://zpstulodssnymskvjuya.supabase.co/functions/v1/food-catalog")!

    enum CatalogError: LocalizedError {
        case unknownFood, rateLimited, unavailable

        var errorDescription: String? {
            switch self {
            case .unknownFood: return "Try a dish or cuisine like dumplings or Thai."
            case .rateLimited: return "Too many requests. Try again later."
            case .unavailable: return "Couldn’t check that food. Try again."
            }
        }
    }

    private struct Entry: Decodable {
        enum Status: String, Decodable { case queued, processing, fallback, ready }
        let key: String
        let label: String
        let artStatus: Status
        let imageURL: String?
    }

    private static func request(_ body: [String: String]) async throws -> Entry {
        var request = URLRequest(url: endpoint, timeoutInterval: 20)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(body)
        let (data, response) = try await URLSession.shared.data(for: request, delegate: NoRedirects())
        switch (response as? HTTPURLResponse)?.statusCode ?? 0 {
        case 200..<300: return try JSONDecoder().decode(Entry.self, from: data)
        case 400, 422: throw CatalogError.unknownFood
        case 429: throw CatalogError.rateLimited
        default: throw CatalogError.unavailable
        }
    }

    static func resolve(name: String) async throws -> Category {
        let entry = try await request(["name": name])
        let category = Category(key: entry.key, label: entry.label)
        guard category.isValid else { throw CatalogError.unavailable }
        return category
    }

    // Status requests never enqueue new artwork. The visibility task cancels
    // when we swipe away, so a long-running drawing can't block a place search.
    static func artwork(for key: String) async throws -> UIImage? {
        for delay in [0, 5, 10, 15, 30, 45, 60] {
            try await Task.sleep(for: .seconds(delay))
            let entry = try await request(["key": key])
            guard entry.key == key else { return nil }
            switch entry.artStatus {
            case .processing, .queued: continue
            case .fallback: return nil
            case .ready:
                guard let url = artworkURL(entry.imageURL, for: key) else { return nil }
                let request = URLRequest(url: url, timeoutInterval: 15)
                let (data, response) = try await URLSession.shared.data(for: request, delegate: NoRedirects())
                guard (response as? HTTPURLResponse)?.statusCode == 200,
                      response.mimeType == "image/png", data.count <= 6 * 1024 * 1024,
                      let image = UIImage(data: data),
                      image.size == CGSize(width: 1024, height: 1024)
                        || image.size == CGSize(width: 1254, height: 1254)
                else { return nil }
                return image
            }
        }
        return nil
    }

    static func artworkURL(_ value: String?, for key: String) -> URL? {
        guard let value, let url = URL(string: value),
              url.scheme == "https", url.host == endpoint.host, url.port == nil,
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              url.path(percentEncoded: true).range(
                of: #"^/storage/v1/object/public/food-art/v[0-9]+/[a-z0-9-]+/[a-z0-9-]+\.png\z"#,
                options: .regularExpression) != nil,
              url.deletingLastPathComponent().lastPathComponent == key
        else { return nil }
        return url
    }

    private final class NoRedirects: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask,
                        willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URL, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }
}
