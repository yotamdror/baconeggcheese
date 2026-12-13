import SwiftUI
import CoreLocation

// MARK: - Search helpers shared by "Search near" and "Find a spot"

enum SearchQuery {
    /// Trimmed text with single spaces, or nil when outside 2...maxLength characters.
    static func clean(_ raw: String, maxLength: Int) -> String? {
        let text = raw.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard (2...maxLength).contains(text.count) else { return nil }
        return text
    }
}

/// One explicit submission. A new generation replaces any reply still in flight.
struct SearchSubmission: Equatable {
    let text: String
    let generation: Int
}

enum SearchStatus: Equatable {
    case idle, tooShort, searching, done, empty, offline, failed, throttled

    init(_ error: Error) {
        switch error as? APIError {
        case .offline: self = .offline
        case .throttled: self = .throttled
        default: self = .failed
        }
    }

    func message(empty: String) -> String? {
        switch self {
        case .idle, .searching, .done: return nil
        case .tooShort: return "Type at least two characters."
        case .empty: return empty
        case .offline: return "You’re offline. Check your connection and try again."
        case .failed: return "Search isn’t working right now. Try again in a minute."
        case .throttled: return "Too many searches right now. Try again in a minute."
        }
    }
}

/// Google's permitted text credit where the logo does not fit, plus any
/// third-party credits that came with the content.
struct GoogleAttribution: View {
    var credits: [ProviderAttribution] = []

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text("Google Maps")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(Color.textMuted)
            ForEach(credits, id: \.self) { credit in
                if let url = credit.url {
                    Link(credit.provider, destination: url)
                        .font(.system(size: 11))
                        .foregroundStyle(Color.textMuted)
                } else {
                    Text(credit.provider)
                        .font(.system(size: 11))
                        .foregroundStyle(Color.textMuted)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

/// The original manual-location layout: small kicker, Cooper Black prompt,
/// one field. Searching happens only on the keyboard's Search key or the button.
struct SearchScaffold<Results: View>: View {
    let kicker: String
    let headline: String
    let placeholder: String
    @Binding var query: String
    let status: SearchStatus
    let emptyMessage: String
    var onCancel: (() -> Void)?
    let onSubmit: () -> Void
    @ViewBuilder let results: () -> Results

    @FocusState private var focused: Bool
    private var accent: Color { Category.bec.accentColor }

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.bg.ignoresSafeArea()
            VStack(spacing: 0) {
                Text(kicker)
                    .font(.system(size: 11, weight: .black))
                    .tracking(3)
                    .foregroundStyle(accent)
                    .padding(.top, 72)
                    .padding(.bottom, 16)

                Text(headline)
                    .font(.custom("Cooper Black", size: 26))
                    .foregroundStyle(Color.textMain)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 24)
                    .padding(.bottom, 24)

                HStack(spacing: 10) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(Color.textMuted)
                    TextField("", text: $query, prompt: Text(placeholder)
                        .foregroundColor(Color.textMuted.opacity(0.5)))
                        .font(.system(size: 15))
                        .foregroundStyle(Color.textMain)
                        .textInputAutocapitalization(.words)
                        .autocorrectionDisabled()
                        .submitLabel(.search)
                        .focused($focused)
                        .onSubmit(onSubmit)
                    if status == .searching {
                        ProgressView().tint(Color.textMuted)
                    } else {
                        Button("Search", action: onSubmit)
                            .font(.system(size: 13, weight: .bold))
                            .foregroundStyle(accent)
                            .frame(minWidth: 44, minHeight: 44)
                    }
                }
                .padding(.leading, 16)
                .padding(.trailing, 8)
                .padding(.vertical, 4)
                .background(Color.white.opacity(0.05))
                .cornerRadius(10)
                .padding(.horizontal, 24)

                if let message = status.message(empty: emptyMessage) {
                    Text(message)
                        .font(.system(size: 13))
                        .foregroundStyle(Color.textMuted)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 32)
                        .padding(.top, 16)
                }

                ScrollView(.vertical, showsIndicators: false) {
                    VStack(spacing: 0) {
                        results()
                    }
                    .padding(.top, 12)
                }

                Spacer(minLength: 0)
            }

            if let onCancel {
                Button("Cancel", action: onCancel)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(Color.textMuted)
                    .frame(minWidth: 44, minHeight: 44)
                    .padding(.horizontal, 16)
                    .padding(.top, 8)
            }
        }
        .onAppear { focused = true }
    }
}

/// A result row: name or address in bold, address beneath.
struct SearchResultRow: View {
    let title: String
    let subtitle: String
    let action: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            Button(action: action) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(title)
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(Color.textMain)
                        .lineLimit(1)
                    if !subtitle.isEmpty, subtitle != title {
                        Text(subtitle)
                            .font(.system(size: 12))
                            .foregroundStyle(Color.textMuted)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .padding(.horizontal, 24)
                .padding(.vertical, 10)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            Color.divider.frame(height: 1)
        }
    }
}

// MARK: - Manual Location
// Launch fallback when Location Services are unavailable (App Store Guideline
// 5.1.5), and "Search near" from the drawer. One paid lookup per submit.

struct ManualLocationView: View {
    enum Mode { case launch, near }

    var mode: Mode = .launch
    let onPick: (ManualOrigin) -> Void
    var onCancel: (() -> Void)?
    var service = GeocodeService()

    @State private var query = ""
    @State private var submission: SearchSubmission?
    @State private var generation = 0
    @State private var results: [GeocodeResult] = []
    @State private var status: SearchStatus = .idle

    var body: some View {
        SearchScaffold(
            kicker: mode == .launch ? "WHERE ARE YOU" : "SEARCH NEAR",
            headline: "Enter an address,\ncross street, or landmark",
            placeholder: "e.g. Broadway & 42nd, the Moonstruck house",
            query: $query,
            status: status,
            emptyMessage: "Nothing found. Try a cross street or a landmark.",
            onCancel: onCancel,
            onSubmit: submit
        ) {
            ForEach(results) { result in
                SearchResultRow(title: result.label, subtitle: result.address) {
                    onPick(result.manualOrigin)
                }
            }
            if !results.isEmpty {
                GoogleAttribution(credits: results.flatMap { $0.attributions ?? [] })
                    .padding(.horizontal, 24)
                    .padding(.top, 12)
            }
        }
        .onChange(of: query) {
            // Editing makes old results stale and cancels a lookup in flight.
            guard let submission, SearchQuery.clean(query, maxLength: 200) != submission.text else { return }
            self.submission = nil
            results = []
            status = .idle
        }
        .task(id: submission) {
            guard let submission else { return }
            do {
                let found = try await service.search(submission.text)
                guard !Task.isCancelled, self.submission == submission else { return }
                results = found
                status = found.isEmpty ? .empty : .done
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled, self.submission == submission else { return }
                status = SearchStatus(error)
            }
        }
    }

    private func submit() {
        guard let text = SearchQuery.clean(query, maxLength: 200) else {
            status = .tooShort
            return
        }
        // A second tap while the same text is pending or shown costs nothing.
        if submission?.text == text, status == .searching || status == .done { return }
        generation += 1
        results = []
        status = .searching
        submission = SearchSubmission(text: text, generation: generation)
    }
}

// MARK: - Preview

#Preview("Manual Location") {
    ManualLocationView(onPick: { _ in })
}

#Preview("Search near") {
    ManualLocationView(mode: .near, onPick: { _ in }, onCancel: {})
}
