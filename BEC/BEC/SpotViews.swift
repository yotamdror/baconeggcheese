import SwiftUI
import CoreLocation

// MARK: - Heart

/// One accessible save toggle, used in the drawer and on a spot's detail.
struct SaveHeart: View {
    let isSaved: Bool
    var color: Color = .textMain
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: isSaved ? "heart.fill" : "heart")
                .font(.system(size: 18, weight: .semibold))
                .foregroundStyle(isSaved ? color : Color.textMuted)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(isSaved ? "Remove from saved spots" : "Save this spot")
        .accessibilityAddTraits(isSaved ? .isSelected : [])
    }
}

// MARK: - Find a spot (P2)

/// Search a business by name near the current origin. Never changes the
/// origin, never adds a food page and never claims the shop sells the food.
struct SpotSearchView: View {
    let origin: Origin
    @ObservedObject var savedSpots: SavedSpotsStore
    let onClose: () -> Void
    var service = SpotService()

    @State private var query = ""
    @State private var submission: SearchSubmission?
    @State private var generation = 0
    @State private var results: [SpotCandidate] = []
    @State private var status: SearchStatus = .idle
    @State private var picked: SpotCandidate?

    var body: some View {
        NavigationStack {
            SearchScaffold(
                kicker: "FIND A SPOT",
                headline: "Search for a shop\nby name",
                placeholder: "e.g. Katz’s, Russ & Daughters",
                query: $query,
                status: status,
                emptyMessage: "No match nearby. Check the spelling or add a street.",
                onCancel: onClose,
                onSubmit: submit
            ) {
                ForEach(results) { candidate in
                    SearchResultRow(title: candidate.name, subtitle: candidate.address) {
                        picked = candidate
                    }
                }
                if !results.isEmpty {
                    GoogleAttribution(credits: results.flatMap { $0.attributions ?? [] })
                        .padding(.horizontal, 24)
                        .padding(.top, 12)
                }
            }
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(item: $picked) { candidate in
                SpotDetailView(source: .candidate(candidate), origin: origin, savedSpots: savedSpots)
            }
        }
        .onChange(of: query) {
            guard let submission, SearchQuery.clean(query, maxLength: 120) != submission.text else { return }
            self.submission = nil
            results = []
            status = .idle
        }
        .task(id: submission) {
            guard let submission else { return }
            do {
                let found = try await service.find(submission.text, near: origin.location)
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
        .preferredColorScheme(.dark)
    }

    private func submit() {
        guard let text = SearchQuery.clean(query, maxLength: 120) else {
            status = .tooShort
            return
        }
        if submission?.text == text, status == .searching || status == .done { return }
        generation += 1
        results = []
        status = .searching
        submission = SearchSubmission(text: text, generation: generation)
    }
}

// MARK: - Spot detail

/// Fresh details for one spot: one Place Details request per opening.
/// Nothing from the response is stored except a confirmed place ID.
struct SpotDetailView: View {
    enum Source: Hashable {
        case candidate(SpotCandidate)
        case saved(SavedSpot)
    }

    private enum LoadState {
        case loading
        case loaded(Place)
        case notFound
        case failed(APIError?)
    }

    let source: Source
    let origin: Origin
    @ObservedObject var savedSpots: SavedSpotsStore
    var service = SpotService()

    @State private var state: LoadState = .loading
    @State private var attempt = 0
    @Environment(\.dismiss) private var dismiss

    private var requestedID: String {
        switch source {
        case .candidate(let candidate): return candidate.placeId
        case .saved(let spot): return spot.placeID
        }
    }

    private var savedSource: SavedSpot? {
        if case .saved(let spot) = source { return spot }
        return nil
    }

    private var transientName: String? {
        if case .candidate(let candidate) = source { return candidate.name }
        return nil
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                switch state {
                case .loading:
                    if let transientName { title(transientName) }
                    ProgressView().tint(Color.textMuted)
                        .frame(maxWidth: .infinity, minHeight: 120)
                case .loaded(let place):
                    loaded(place)
                case .notFound:
                    notFound
                case .failed(let error):
                    failed(error)
                }
            }
            .padding(24)
        }
        .background(Color.bg.ignoresSafeArea())
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(Color.bg, for: .navigationBar)
        .preferredColorScheme(.dark)
        .task(id: attempt) { await load() }
    }

    private func title(_ text: String) -> some View {
        Text(text)
            .font(.custom("Cooper Black", size: 30))
            .foregroundStyle(Color.textMain)
            .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder
    private func loaded(_ place: Place) -> some View {
        let saved = savedSpots.spot(placeID: place.id)
        title(place.name)
        if let saved {
            Text("Saved as “\(saved.nickname)”")
                .font(.system(size: 13))
                .foregroundStyle(Color.textMuted)
        }
        if let address = place.formattedAddress {
            Text(address)
                .font(.system(size: 14))
                .foregroundStyle(Color.textMuted)
        }
        Text(statusLine(place))
            .font(.system(size: 11, weight: .bold))
            .tracking(2.5)
            .foregroundStyle(place.openState == .open ? Color.textMain : Color.textMuted)
        Text(walkLine(place))
            .font(.custom("Cooper Black", size: 18))
            .foregroundStyle(Color.textMain)

        HStack(spacing: 12) {
            Button {
                openDirections(place)
            } label: {
                Text("WALKING DIRECTIONS")
                    .font(.system(.subheadline, weight: .black))
                    .tracking(2)
                    .foregroundStyle(Color.bg)
                    .frame(maxWidth: .infinity, minHeight: 48)
                    .background(Category.bec.accentColor)
            }
            .buttonStyle(.plain)
            SaveHeart(isSaved: saved != nil, color: Category.bagel.accentColor) {
                savedSpots.toggle(placeID: place.id, food: nil)
            }
        }
        .padding(.top, 6)

        GoogleAttribution(credits: place.attributions ?? [])
            .padding(.top, 10)
    }

    private var notFound: some View {
        VStack(alignment: .leading, spacing: 14) {
            title("This spot can’t be found anymore")
            Text("It may have closed or moved.")
                .font(.system(size: 14))
                .foregroundStyle(Color.textMuted)
            if let spot = savedSource, savedSpots.contains(placeID: spot.placeID) {
                Button("Remove “\(spot.nickname)”", role: .destructive) {
                    savedSpots.remove(placeID: spot.placeID)
                    dismiss()
                }
                .frame(minHeight: 44)
            }
        }
    }

    private func failed(_ error: APIError?) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            if let transientName { title(transientName) }
            Text(error == .offline ? "You’re offline. Your saved spots are still here."
                 : "Couldn’t load this spot. Try again in a minute.")
                .font(.system(size: 14))
                .foregroundStyle(Color.textMuted)
            Button("Try again") { attempt += 1 }
                .buttonStyle(.bordered)
                .frame(minHeight: 44)
        }
    }

    // Explicit false in current hours means closed, even if regular hours say open.
    private func statusLine(_ place: Place) -> String {
        let label = place.hoursLabel.map { " · \($0.uppercased())" } ?? ""
        switch place.openState {
        case .open: return "OPEN" + label
        case .closed: return "CLOSED" + label
        case .unknown: return "HOURS UNAVAILABLE"
        }
    }

    // A straight-line estimate. Opening a spot never requests a route.
    private func walkLine(_ place: Place) -> String {
        let minutes = place.walkingMinutes(from: origin.location)
        if let manual = origin.manual { return "About \(minutes) min walk from \(manual.label)" }
        return "About \(minutes) min walk"
    }

    private func openDirections(_ place: Place) {
        guard let url = GoogleMapsLink.walking(destinationName: place.name,
                                               latitude: place.location.latitude,
                                               longitude: place.location.longitude,
                                               placeID: place.id, origin: origin.manual) else { return }
        UIApplication.shared.open(url)
    }

    private func load() async {
        let saved = savedSpots.spot(placeID: requestedID)
        state = .loading
        do {
            let place = try await service.details(placeID: requestedID,
                                                  refresh: saved?.needsIDRefresh() ?? false)
            guard !Task.isCancelled else { return }
            if saved != nil { savedSpots.verified(placeID: requestedID, currentID: place.id) }
            state = .loaded(place)
        } catch is CancellationError {
            return
        } catch APIError.notFound {
            state = .notFound
        } catch {
            // A transient failure never removes a save.
            state = .failed(error as? APIError)
        }
    }
}

// MARK: - Saved spots (P3)

/// The on-device list. Opening it, renaming and removing cost nothing; only
/// tapping a spot fetches its fresh details.
struct SavedSpotsView: View {
    let origin: Origin
    @ObservedObject var savedSpots: SavedSpotsStore
    let onClose: () -> Void

    @State private var renaming: SavedSpot?
    @State private var nickname = ""

    var body: some View {
        NavigationStack {
            ZStack(alignment: .topTrailing) {
                Color.bg.ignoresSafeArea()
                VStack(spacing: 0) {
                    // Same header as Search near and Find a spot.
                    Text("SAVED SPOTS")
                        .font(.system(size: 11, weight: .black))
                        .tracking(3)
                        .foregroundStyle(Category.bec.accentColor)
                        .padding(.top, 72)
                        .padding(.bottom, 16)
                    Text("Your spots,\nkept on this phone")
                        .font(.custom("Cooper Black", size: 26))
                        .foregroundStyle(Color.textMain)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)
                        .padding(.bottom, 24)

                    if savedSpots.spots.isEmpty {
                        Text("Tap the heart on any spot to keep it here.")
                            .font(.system(size: 13))
                            .foregroundStyle(Color.textMuted)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 32)
                        Spacer(minLength: 0)
                    } else {
                        spotList
                    }
                }

                Button("Done", action: onClose)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(Color.textMuted)
                    .frame(minWidth: 44, minHeight: 44)
                    .padding(.horizontal, 16)
                    .padding(.top, 8)
            }
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: SavedSpot.self) { spot in
                SpotDetailView(source: .saved(spot), origin: origin, savedSpots: savedSpots)
            }
            .alert("Rename spot", isPresented: Binding(
                get: { renaming != nil },
                set: { if !$0 { renaming = nil } }
            )) {
                TextField("Nickname", text: $nickname)
                Button("Save") {
                    if let renaming { savedSpots.rename(placeID: renaming.placeID, to: nickname) }
                    renaming = nil
                }
                Button("Cancel", role: .cancel) { renaming = nil }
            } message: {
                Text("Only you see this name. It stays on this phone.")
            }
        }
        .preferredColorScheme(.dark)
    }

    private var spotList: some View {
        List {
            ForEach(savedSpots.spots) { spot in
                NavigationLink(value: spot) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(spot.nickname)
                            .font(.custom("Cooper Black", size: 18))
                            .foregroundStyle(Color.textMain)
                        Text("Saved \(spot.savedAt.formatted(.dateTime.month(.abbreviated).day()))")
                            .font(.system(size: 12))
                            .foregroundStyle(Color.textMuted)
                    }
                    .frame(minHeight: 44, alignment: .leading)
                }
                .swipeActions {
                    Button("Remove", role: .destructive) { savedSpots.remove(placeID: spot.placeID) }
                    Button("Rename") { startRename(spot) }
                }
                .contextMenu {
                    Button("Rename") { startRename(spot) }
                    Button("Remove", role: .destructive) { savedSpots.remove(placeID: spot.placeID) }
                }
            }
            .listRowBackground(Color.bg)
            .listRowSeparatorTint(Color.divider)
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
    }

    private func startRename(_ spot: SavedSpot) {
        nickname = spot.nickname
        renaming = spot
    }
}

#if DEBUG
#Preview("Saved spots – empty") {
    SavedSpotsView(origin: .device(CLLocation(latitude: 40.7359, longitude: -73.9911), generation: 1),
                   savedSpots: SavedSpotsStore(defaults: UserDefaults(suiteName: "preview-saved")!),
                   onClose: {})
}
#endif
