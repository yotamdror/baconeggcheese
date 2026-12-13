import SwiftUI
import CoreLocation
import UIKit

// MARK: - Design System

extension Color {
    static let bg        = Color(red: 14/255,  green: 12/255,  blue: 10/255)   // #0e0c0a
    static let drawerBg  = Color(red: 26/255,  green: 23/255,  blue: 20/255)   // #1a1714
    static let textMain  = Color(red: 245/255, green: 244/255, blue: 242/255)  // #f5f4f2
    static let textMuted = Color(red: 107/255, green: 100/255, blue: 96/255)   // #6b6460
    static let textDim   = Color(red: 58/255,  green: 54/255,  blue: 48/255)   // #3a3630
    static let divider   = Color.white.opacity(0.07)
}

// MTA subway line colors — per category
extension Category {
    private var accentRGB: Int {
        switch self {
        case .bec:   return 0x0066B2
        case .bagel: return 0xFFFFFF
        case .pizza: return 0xFF6600
        default:
            if key == "dumplings" { return 0xFFDA48 }
            // Swift's hashValue changes between launches. Keep each sign's ink stable.
            let palette = [0xFF8580, 0xFFDA48, 0x49B796, 0x98CBFF]
            let index = key.utf8.reduce(0) { ($0 * 31 + Int($1)) % palette.count }
            return palette[index]
        }
    }

    var accentColor: Color {
        let rgb = accentRGB
        return Color(red: Double(rgb >> 16) / 255, green: Double((rgb >> 8) & 255) / 255,
                     blue: Double(rgb & 255) / 255)
    }

    var accentHex: String { String(format: "%06X", accentRGB) }

    var onAccentColor: Color { self == .bec || self == .pizza ? .white : .black }

    var iconMaxSize: CGFloat { 300 }
}

// MARK: - Root

struct ContentView: View {
    @StateObject private var locationManager = LocationManager()
    @StateObject private var savedSpots = SavedSpotsStore()
    @AppStorage("hasSeenAbout") private var hasSeenAbout = false
    @AppStorage("hasSeenOutsideNYCWarning") private var hasSeenOutsideNYCWarning = false
    // Picked by hand, as a launch fallback or from "Search near". Session only.
    @State private var manualOrigin: ManualOrigin?
    // Bumped when switching between a typed place and the device, or picking a
    // new place. Device moves add LocationManager.fixGeneration, published in the
    // same update as the fix, so a page never sees a new place under an old id.
    @State private var originGeneration = 0
    // "Use my location" was tapped before a fix arrived. Switch when it does.
    @State private var waitingForDevice = false
    @State private var showManualEntry = false
    @State private var showLocationOff = false

    var body: some View {
        ZStack {
            Color.bg.ignoresSafeArea()
            if !hasSeenAbout {
                AboutView(onContinue: {
                    hasSeenAbout = true
                    locationManager.requestPermission()
                })
            } else if let origin = activeOrigin {
                // One call site for typed and device origins, so switching between
                // them keeps MainView, its food menu and the chosen page.
                // A typed place has no device heading or compass.
                mainView(for: origin, heading: origin.isManual ? nil : locationManager.heading)
            } else {
                switch locationManager.authorizationStatus {
                case .notDetermined:
                    // If Location Services are off system-wide, requestWhenInUseAuthorization()
                    // never prompts and this status can stay .notDetermined forever — give the
                    // same GPS-timeout escape hatch to manual entry so the app isn't a dead end.
                    GPSWaitingView(onEnterManually: { showManualEntry = true })
                case .denied, .restricted:
                    noLocationView
                default:
                    GPSWaitingView(onEnterManually: { showManualEntry = true })
                }
            }
        }
        .animation(.default, value: locationManager.authorizationStatus)
        .onChange(of: locationManager.location) {
            // A fix while a typed place is in use changes nothing, unless
            // "Use my location" is waiting for exactly this.
            guard locationManager.location != nil, manualOrigin != nil, waitingForDevice else { return }
            waitingForDevice = false
            manualOrigin = nil
            originGeneration += 1
        }
        .fullScreenCover(isPresented: $showManualEntry) {
            ManualLocationView(onPick: { pick in
                pickOrigin(pick)
                showManualEntry = false
            })
        }
        .alert("Location is off", isPresented: $showLocationOff) {
            Button("Open Settings") { openSettings() }
            Button("Keep this place", role: .cancel) {}
        } message: {
            Text("Turn on location for BEC in Settings, or keep searching near the place you picked.")
        }
    }

    /// A typed place wins. Otherwise a device fix, once location is allowed.
    private var activeOrigin: Origin? {
        if let manualOrigin {
            return Origin.manual(manualOrigin, generation: originGeneration << 32)
        }
        switch locationManager.authorizationStatus {
        case .notDetermined, .denied, .restricted:
            return nil
        default:
            guard let loc = locationManager.location else { return nil }
            return Origin.device(loc, generation: originGeneration << 32 | locationManager.fixGeneration)
        }
    }

    @ViewBuilder
    private func mainView(for origin: Origin, heading: CLLocationDirection?) -> some View {
        // Region checks only ever run on a device fix, never on Google coordinates.
        if origin.usesDeviceGeometry && !hasSeenOutsideNYCWarning && !LocationManager.isInNYC(origin.location) {
            OutsideNYCView(onContinue: { hasSeenOutsideNYCWarning = true })
        } else {
            MainView(origin: origin, heading: heading, savedSpots: savedSpots,
                     onPickOrigin: pickOrigin, onUseMyLocation: useMyLocation)
        }
    }

    private func pickOrigin(_ pick: ManualOrigin) {
        waitingForDevice = false
        // Same place again: keep the answer on screen, no new search.
        if let current = manualOrigin, current.isSamePlace(as: pick) { return }
        manualOrigin = pick
        originGeneration += 1
    }

    private func useMyLocation() {
        switch locationManager.authorizationStatus {
        case .denied, .restricted:
            showLocationOff = true
        case .notDetermined:
            waitingForDevice = true
            locationManager.requestPermission()
        default:
            if locationManager.location != nil {
                waitingForDevice = false
                manualOrigin = nil
                originGeneration += 1
            } else {
                // Keep the typed place until a real fix arrives.
                waitingForDevice = true
            }
        }
    }

    private func openSettings() {
        guard let url = URL(string: UIApplication.openSettingsURLString) else { return }
        UIApplication.shared.open(url)
    }

    // Shown when location is denied/restricted — Settings as primary, manual entry as fallback.
    private var noLocationView: some View {
        VStack(spacing: 0) {
            Spacer()
            Text("LOCATION OFF")
                .font(.custom("Cooper Black", size: 12))
                .tracking(4)
                .foregroundStyle(Category.bec.accentColor)
                .padding(.bottom, 16)
            Text("Enable location so we can find the closest bite")
                .font(.custom("Cooper Black", size: 20))
                .foregroundStyle(Color.textMain.opacity(0.6))
                .multilineTextAlignment(.center)
                .padding(.horizontal, 40)
            Spacer()
            Button(action: openSettings) {
                Text("OPEN SETTINGS")
                    .font(.system(.subheadline, weight: .black))
                    .tracking(2)
                    .foregroundStyle(Color.bg)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 18)
                    .background(Category.bec.accentColor)
            }
            .padding(.horizontal, 24)
            Button(action: { showManualEntry = true }) {
                Text("Enter address manually")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Color.textMuted)
                    .underline()
                    .padding(.vertical, 16)
            }
            .padding(.bottom, 36)
        }
    }
}

// Spinner while GPS resolves — reveals "Enter address manually" after 1.5 s if still stuck.
private struct GPSWaitingView: View {
    let onEnterManually: () -> Void
    @State private var showEscapeHatch = false

    var body: some View {
        VStack(spacing: 28) {
            ProgressView().tint(Color.textMain)
            if showEscapeHatch {
                Button(action: onEnterManually) {
                    Text("Enter address manually")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(Color.textMuted)
                        .underline()
                }
                .transition(.opacity)
            }
        }
        .animation(.default, value: showEscapeHatch)
        .task {
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            showEscapeHatch = true
        }
    }
}

// MARK: - Permission

struct PermissionView: View {
    let onRequest: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            Spacer()
            Image("bec-icon")
                .resizable()
                .scaledToFit()
                .frame(width: 220, height: 220)
                .padding(.bottom, 40)
            Text("Only way to find the\nclosest bite is to know\nwhere you are first")
                .font(.custom("Cooper Black", size: 22))
                .foregroundStyle(Color.textMain)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 40)
            Spacer()
            Button(action: onRequest) {
                Text("SHARE MY LOCATION")
                    .font(.system(.subheadline, weight: .black))
                    .tracking(2)
                    .foregroundStyle(Color.bg)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 18)
                    .background(Category.bec.accentColor)
            }
            .padding(.horizontal, 24)
            .padding(.bottom, 52)
        }
    }
}


// MARK: - Main

private enum MainSheet: String, Identifiable {
    case foods, searchNear, findSpot, savedSpots
    var id: String { rawValue }
}

/// Everything the drawer can open. One sheet at a time, always dismissable.
struct DrawerActions {
    var manageFoods: () -> Void = {}
    var searchNear: () -> Void = {}
    var useMyLocation: () -> Void = {}
    var findSpot: () -> Void = {}
    var savedSpots: () -> Void = {}
}

struct MainView: View {
    let origin: Origin
    let heading: CLLocationDirection?
    @ObservedObject var savedSpots: SavedSpotsStore
    var onPickOrigin: (ManualOrigin) -> Void = { _ in }
    var onUseMyLocation: () -> Void = {}
    @StateObject private var menu = FoodMenu()
    @State private var sheet: MainSheet?
    // The first page searches at once; after a swipe, pages wait to settle.
    @State private var hasSwiped = false
    #if DEBUG
    @State private var showDebugSheet = false
    @State private var screenSnapshots: [Category: ScreenSnapshot] = [:]
    #endif

    var body: some View {
        ZStack(alignment: .top) {
            #if DEBUG
            ShakeDetector { showDebugSheet = true }
                .frame(width: 0, height: 0)
            #endif

            // Mark the swipe in the same update as the selection, so the page
            // that becomes active already waits to settle before searching.
            TabView(selection: Binding(
                get: { menu.selected },
                set: { hasSwiped = true; menu.selected = $0 }
            )) {
                ForEach(menu.tabs, id: \.self) { tab in
                    CategoryPageView(
                        category: tab.category,
                        origin: origin,
                        heading: heading,
                        savedSpots: savedSpots,
                        onSnapshot: { snap in
                            #if DEBUG
                            screenSnapshots[tab.category] = snap
                            #endif
                        },
                        isActive: !tab.wraps && menu.selected == tab,
                        settleDelay: hasSwiped ? FoodPageModel.swipeDelay : .zero,
                        actions: drawerActions
                    )
                    .tag(tab)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .ignoresSafeArea()
            .onChange(of: menu.selected) {
                hasSwiped = true
                guard menu.selected.wraps else { return }
                var t = Transaction(); t.disablesAnimations = true
                withTransaction(t) { menu.select(menu.selected.category) }
            }

            let ink = menu.selected.category.onAccentColor
            HStack(spacing: 0) {
                ForEach(menu.visibleDots) { food in
                    Button { menu.select(food) } label: {
                        Circle()
                            .fill(ink.opacity(menu.selected.category == food ? 1 : 0.3))
                            .frame(width: 6, height: 6)
                            .frame(width: 14, height: 24)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel(food.label)
                    .accessibilityAddTraits(menu.selected.category == food ? .isSelected : [])
                }
            }
            .padding(.top, 2)
        }
        .background(Color.bg)
        .sheet(item: $sheet) { sheet in
            sheetContent(sheet)
        }
        #if DEBUG
        .sheet(isPresented: $showDebugSheet) {
            DebugSheetView(origin: origin, heading: heading, snapshot: screenSnapshots[menu.selected.category])
        }
        #endif
    }

    private var drawerActions: DrawerActions {
        DrawerActions(
            manageFoods: { sheet = .foods },
            searchNear: { sheet = .searchNear },
            useMyLocation: onUseMyLocation,
            findSpot: { sheet = .findSpot },
            savedSpots: { sheet = .savedSpots }
        )
    }

    @ViewBuilder
    private func sheetContent(_ kind: MainSheet) -> some View {
        switch kind {
        case .foods:
            MyFoodsView(menu: menu)
        case .searchNear:
            ManualLocationView(mode: .near, onPick: { pick in
                sheet = nil
                onPickOrigin(pick)
            }, onCancel: { sheet = nil })
        case .findSpot:
            SpotSearchView(origin: origin, savedSpots: savedSpots, onClose: { sheet = nil })
        case .savedSpots:
            SavedSpotsView(origin: origin, savedSpots: savedSpots, onClose: { sheet = nil })
        }
    }
}


// MARK: - Star Rating

struct StarRatingView: View {
    let rating: Double
    let color: Color

    private var filled: Int { min(5, max(0, Int(rating.rounded()))) }

    var body: some View {
        HStack(spacing: 3) {
            ForEach(0..<5, id: \.self) { i in
                Image(systemName: i < filled ? "star.fill" : "star")
                    .font(.system(size: 9))
                    .foregroundStyle(i < filled ? color : Color.textDim)
            }
        }
    }
}

// MARK: - Arrow

struct ArrowView: View {
    let bearing: Double
    let color: Color

    var body: some View {
        Canvas { ctx, size in
            let cx = size.width / 2

            var shaft = Path()
            shaft.move(to: CGPoint(x: cx, y: size.height * 0.89))
            shaft.addLine(to: CGPoint(x: cx, y: size.height * 0.22))
            ctx.stroke(shaft, with: .color(color),
                       style: StrokeStyle(lineWidth: 5, lineCap: .round))

            var head = Path()
            head.move(to:    CGPoint(x: size.width * 0.27, y: size.height * 0.47))
            head.addLine(to: CGPoint(x: cx,                y: size.height * 0.19))
            head.addLine(to: CGPoint(x: size.width * 0.73, y: size.height * 0.47))
            ctx.stroke(head, with: .color(color),
                       style: StrokeStyle(lineWidth: 5, lineCap: .round, lineJoin: .round))
        }
        .frame(width: 64, height: 64)
        .rotationEffect(.degrees(bearing))
        .animation(.spring(response: 0.55, dampingFraction: 0.42), value: bearing)
    }
}

// MARK: - Mini Map

/// Shows the tile the page model loaded. Never fetches on its own. Fit, not
/// fill, and no fades on top, so Google's logo and credits stay visible.
struct MiniMapView: View {
    let preview: FoodPageModel.PreviewState

    private var image: UIImage? {
        if case .ready(let image) = preview { return image }
        return nil
    }

    private var isLoading: Bool {
        if case .loading = preview { return true }
        return false
    }

    var body: some View {
        ZStack {
            // Basemap colour while loading. No invented route line.
            Color(red: 13/255, green: 15/255, blue: 20/255)
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
            } else if isLoading {
                ProgressView().tint(Color.textMuted)
            }
        }
        .aspectRatio(342.0 / 130.0, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: 6))
        .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.white.opacity(0.07), lineWidth: 1))
    }
}

// MARK: - Category Page

struct CategoryPageView: View {
    let category: Category
    let origin: Origin
    let heading: CLLocationDirection?
    @ObservedObject var savedSpots: SavedSpotsStore
    let onSnapshot: (ScreenSnapshot) -> Void
    var isActive = true
    var settleDelay: Duration = .zero
    var actions = DrawerActions()

    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var model: FoodPageModel
    @State private var artwork: UIImage?
    @State private var drawerOpen = false
    @State private var clock = Date()

    init(category: Category, origin: Origin, heading: CLLocationDirection?,
         savedSpots: SavedSpotsStore, onSnapshot: @escaping (ScreenSnapshot) -> Void,
         isActive: Bool = true, settleDelay: Duration = .zero,
         actions: DrawerActions = DrawerActions(), model: FoodPageModel? = nil) {
        self.category = category
        self.origin = origin
        self.heading = heading
        _savedSpots = ObservedObject(wrappedValue: savedSpots)
        self.onSnapshot = onSnapshot
        self.isActive = isActive
        self.settleDelay = settleDelay
        self.actions = actions
        _model = StateObject(wrappedValue: model ?? FoodPageModel(category: category))
    }

    private let peekH: CGFloat = 96
    private var accentColor: Color { category.accentColor }

    // Heading, art polls, redraws and wrapper tabs never change this id.
    private var activationID: String? {
        guard isActive, scenePhase == .active else { return nil }
        return "\(origin.generation):\(model.retry)"
    }

    // A tile exists only for the visible page with its drawer open.
    private var previewID: String? {
        guard isActive, scenePhase == .active, drawerOpen,
              let place = model.current, let modelOrigin = model.origin else { return nil }
        return "\(modelOrigin.generation):\(place.id)"
    }

    private var isFailed: Bool {
        if case .failed = model.phase { return true }
        return false
    }

    var body: some View {
        ZStack(alignment: .bottom) {
            accentColor.ignoresSafeArea()

            // A page that has not caught up with a new origin shows nothing from the old one.
            if model.phase == .loading || model.origin?.generation != origin.generation {
                loadingView
                    .padding(.bottom, peekH)
                skeletonDrawer
                    .transition(.identity)
            } else if let closest = model.current, let modelOrigin = model.origin {
                loadedView(closest, from: modelOrigin)
                    .padding(.bottom, peekH)
                    .contentShape(Rectangle())
                    .onTapGesture { if drawerOpen { drawerOpen = false } }

                DrawerView(
                    isOpen: $drawerOpen,
                    place: closest,
                    allPlaces: model.places,
                    origin: modelOrigin,
                    category: category,
                    accentColor: accentColor,
                    walk: model.walk(to: closest),
                    route: model.routeResult(for: closest),
                    preview: model.preview,
                    isSaved: savedSpots.contains(placeID: closest.id),
                    onToggleSave: { savedSpots.toggle(placeID: closest.id, food: category) },
                    // Close in the same update as the pick, so no tile task starts for it.
                    onSelectPlace: { drawerOpen = false; model.select($0) },
                    actions: closingDrawer(actions)
                )
                .id("\(category.id)-\(closest.id)")
                .transition(.identity)
            } else {
                noResultsView
                    .padding(.bottom, peekH)
                EmptyDrawerView(category: category, accentColor: accentColor, origin: origin,
                                failed: isFailed, actions: actions)
                    .transition(.identity)
            }
        }
        .animation(.spring(response: 0.42, dampingFraction: 0.75), value: model.phase)
        .task(id: activationID) {
            guard activationID != nil else { return }
            await model.activate(origin: origin, delay: settleDelay)
        }
        .task(id: previewID) {
            guard previewID != nil else { return }
            await model.loadPreview(colorHex: category.accentHex)
        }
        .task(id: isActive && scenePhase == .active) {
            guard isActive, scenePhase == .active, category.iconName == nil else { return }
            do {
                let image = try await FoodCatalog.artwork(for: category.key)
                guard !Task.isCancelled else { return }
                artwork = image
            } catch {
                // Keep any previously loaded drawing during a temporary outage.
            }
        }
        .task(id: model.retryAvailableAt) {
            // Re-enable "Try again" once a 429's Retry-After has passed.
            guard let until = model.retryAvailableAt else { return }
            let wait = until.timeIntervalSinceNow
            if wait > 0 { try? await Task.sleep(for: .seconds(wait)) }
            clock = Date()
        }
        .onChange(of: model.current?.id) {
            drawerOpen = false
            fireSnapshot()
        }
        .onChange(of: model.route) { fireSnapshot() }
        .onChange(of: origin.generation) { drawerOpen = false }
    }

    /// Picking something from the drawer closes it first.
    private func closingDrawer(_ actions: DrawerActions) -> DrawerActions {
        let close = { drawerOpen = false }
        return DrawerActions(
            manageFoods: { close(); actions.manageFoods() },
            searchNear: { close(); actions.searchNear() },
            useMyLocation: { close(); actions.useMyLocation() },
            findSpot: { close(); actions.findSpot() },
            savedSpots: { close(); actions.savedSpots() }
        )
    }

    private func displayBearing(for place: Place, from origin: Origin) -> Double {
        let absolute = place.bearing(from: origin.location)
        guard let h = heading else { return absolute }
        return (absolute - h + 360).truncatingRemainder(dividingBy: 360)
    }

    private var foodSign: some View {
        Group {
            if let name = category.iconName {
                Image(name).resizable().scaledToFit()
            } else if let artwork {
                Image(uiImage: artwork).resizable().scaledToFit()
            } else {
                Text(category.label)
                    .font(.custom("Cooper Black", size: 66))
                    .minimumScaleFactor(0.32)
                    .multilineTextAlignment(.center)
                    .lineLimit(3)
                    .foregroundStyle(category.onAccentColor)
                    .rotationEffect(.degrees(-5))
                    .padding(.horizontal, 12)
            }
        }
        .frame(maxWidth: category.iconMaxSize, maxHeight: category.iconMaxSize)
        .accessibilityLabel(category.label)
    }

    private func status(for place: Place) -> String {
        let s = place.isOpen ? "OPEN" : "CLOSED"
        if let label = place.hoursLabel { return "\(s) · \(label)" }
        return s
    }

    @ViewBuilder
    private func loadedView(_ place: Place, from origin: Origin) -> some View {
        let walk = model.walk(to: place)

        VStack(spacing: 0) {
            Spacer(minLength: 0)

            // Hero image
            foodSign.frame(maxWidth: .infinity)

            Spacer(minLength: 0)

            // Walk time — owns the screen
            Text("\(walk.minutes)")
                .font(.custom("Cooper Black", size: 148))
                .foregroundStyle(category.onAccentColor)
                .kerning(-6)
                .lineLimit(1)
                .minimumScaleFactor(0.5)
                .frame(maxWidth: .infinity, alignment: .center)
                .multilineTextAlignment(.center)
                .contentTransition(.numericText())
                .animation(.snappy, value: walk.minutes)

            // An estimate says so until a real walking route replaces it.
            Text(walk.approximate ? "MIN WALK · ROUGHLY" : "MIN WALK")
                .font(.system(size: 11, weight: .black))
                .tracking(6)
                .foregroundStyle(category.onAccentColor.opacity(0.55))
                .padding(.top, 4)
                .accessibilityLabel(walk.approximate ? "minute walk, roughly" : "minute walk")

            if let manual = origin.manual {
                // Never point the phone as if it were standing at a typed place.
                Text("FROM \(manual.label.uppercased())")
                    .font(.custom("Cooper Black", size: 24))
                    .tracking(2)
                    .foregroundStyle(category.onAccentColor)
                    .lineLimit(1)
                    .minimumScaleFactor(0.5)
                    .padding(.horizontal, 32)
                    .frame(height: 64)
                    .padding(.top, 10)
            } else {
                // Arrow + direction centered together
                HStack(spacing: 12) {
                    ArrowView(bearing: displayBearing(for: place, from: origin), color: category.onAccentColor)
                    Text(place.cardinalDirection(from: origin.location).uppercased())
                        .font(.custom("Cooper Black", size: 32))
                        .tracking(3)
                        .foregroundStyle(category.onAccentColor)
                }
                .padding(.top, 10)
            }

            Spacer(minLength: 0)

            // Place name + status — pinned near drawer
            VStack(spacing: 3) {
                Text(place.name.uppercased())
                    .font(.system(size: 13, weight: .black))
                    .tracking(1.5)
                    .foregroundStyle(category.onAccentColor.opacity(0.85))
                    .multilineTextAlignment(.center)
                    .lineLimit(2)
                Text(status(for: place))
                    .font(.system(size: 10, weight: .semibold))
                    .tracking(2.5)
                    .foregroundStyle(place.isOpen ? category.onAccentColor.opacity(0.6) : category.onAccentColor.opacity(0.35))
                    .lineLimit(1)
            }
            .padding(.horizontal, 32)
            .padding(.bottom, 28)
        }
    }

    private var skeletonDrawer: some View {
        VStack(spacing: 0) {
            Capsule()
                .fill(accentColor.opacity(0.5))
                .frame(width: 36, height: 3)
                .padding(.top, 10)
                .padding(.bottom, 6)
            HStack {
                RoundedRectangle(cornerRadius: 3)
                    .fill(Color.white.opacity(0.07))
                    .frame(width: 140, height: 9)
                Spacer()
                Text("▲")
                    .font(.system(size: 11))
                    .foregroundStyle(Color.textMuted.opacity(0.4))
            }
            .padding(.horizontal, 24)
            .padding(.vertical, 10)
            .padding(.bottom, 4)
            Spacer()
        }
        .frame(height: 510)
        .background(Color.drawerBg)
        .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
        .shadow(color: .black.opacity(0.5), radius: 40, y: -8)
        .offset(y: 510 - 96)
    }

    private var loadingView: some View {
        ZStack {
            // Ghost layout mirrors loadedView structure so emoji lands at the same position on transition.
            VStack(spacing: 0) {
                Spacer(minLength: 0)
                foodSign.frame(maxWidth: .infinity)
                Spacer(minLength: 0)
                Text("00")
                    .font(.custom("Cooper Black", size: 148))
                    .kerning(-6)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .center)
                Text("MIN WALK")
                    .font(.system(size: 11, weight: .black))
                    .tracking(6)
                    .padding(.top, 4)
                Text("N")
                    .font(.custom("Cooper Black", size: 32))
                    .tracking(3)
                    .padding(.top, 10)
                Spacer(minLength: 0)
                VStack(spacing: 3) {
                    Text("PLACE NAME")
                        .font(.system(size: 13, weight: .black))
                        .tracking(1.5)
                        .lineLimit(2)
                    Text("OPEN")
                        .font(.system(size: 10, weight: .semibold))
                        .tracking(2.5)
                }
                .padding(.horizontal, 32)
                Spacer(minLength: 0)
            }
            .hidden()

            Text(category.loadingText)
                .font(.system(.subheadline).italic())
                .foregroundStyle(category.onAccentColor.opacity(0.65))
                .multilineTextAlignment(.center)
                .padding(.horizontal, 40)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var noResultsView: some View {
        let throttled = isThrottled
        let coolingDown = (model.retryAvailableAt ?? .distantPast) > clock
        return VStack(spacing: 0) {
            Spacer(minLength: 0)

            // Food icon — dimmed to signal nothing's open right now
            foodSign
                .grayscale(1)
                .opacity(0.35)
                .frame(maxWidth: .infinity)

            Spacer(minLength: 0)

            VStack(spacing: 10) {
                Text(isFailed ? "COULDN’T CHECK" : "NOTHING OPEN")
                    .font(.custom("Cooper Black", size: 40))
                    .tracking(1)
                    .foregroundStyle(category.onAccentColor)
                    .multilineTextAlignment(.center)
                Text(isFailed
                     ? (throttled ? "Lots of lookups right now. Try again in a bit." : Category.searchFailedText)
                     : category.noResultsText)
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(category.onAccentColor.opacity(0.55))
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 48)
                if isFailed {
                    Button("Try again") { model.retrySearch() }
                        .foregroundStyle(category.onAccentColor)
                        .buttonStyle(.bordered)
                        .disabled(coolingDown)
                }
            }

            Spacer(minLength: 0)
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var isThrottled: Bool {
        if case .failed(.throttled) = model.phase { return true }
        return false
    }

    private func fireSnapshot() {
        guard let place = model.current, let origin = model.origin else { return }
        let walk = model.walk(to: place)
        let direction = origin.manual.map { "FROM \($0.label.uppercased())" }
            ?? place.cardinalDirection(from: origin.location).uppercased()
        onSnapshot(ScreenSnapshot(placeName: place.name.uppercased(), walkMins: walk.minutes,
                                  direction: direction, status: status(for: place),
                                  approximate: walk.approximate,
                                  origin: origin.manual.map { "manual · \($0.label)" } ?? "device"))
    }
}

// MARK: - Drawer

struct DrawerView: View {
    @Binding var isOpen: Bool
    let place: Place
    let allPlaces: [Place]
    let origin: Origin
    let category: Category
    let accentColor: Color
    let walk: (minutes: Int, approximate: Bool)
    let route: DirectionsResult?
    let preview: FoodPageModel.PreviewState
    let isSaved: Bool
    let onToggleSave: () -> Void
    let onSelectPlace: (Place) -> Void
    let actions: DrawerActions

    private let peekH:   CGFloat = 96
    private let drawerH: CGFloat = 510
    private var closedY: CGFloat { drawerH - peekH }

    @State private var targetOffset: CGFloat
    @State private var showAbout = false
    @State private var showFeedback = false

    init(
        isOpen: Binding<Bool>,
        place: Place,
        allPlaces: [Place],
        origin: Origin,
        category: Category,
        accentColor: Color,
        walk: (minutes: Int, approximate: Bool),
        route: DirectionsResult? = nil,
        preview: FoodPageModel.PreviewState = .idle,
        isSaved: Bool = false,
        onToggleSave: @escaping () -> Void = {},
        onSelectPlace: @escaping (Place) -> Void,
        actions: DrawerActions = DrawerActions(),
        startFullyOpen: Bool = false
    ) {
        _isOpen = isOpen
        self.place = place
        self.allPlaces = allPlaces
        self.origin = origin
        self.category = category
        self.accentColor = accentColor
        self.walk = walk
        self.route = route
        self.preview = preview
        self.isSaved = isSaved
        self.onToggleSave = onToggleSave
        self.onSelectPlace = onSelectPlace
        self.actions = actions
        _targetOffset = State(initialValue: startFullyOpen ? 0 : 510 - 96)
    }

    private var previewUnavailable: Bool {
        if case .unavailable = preview { return true }
        return false
    }

    var body: some View {
        VStack(spacing: 0) {
            // Handle bar
            Capsule()
                .fill(accentColor.opacity(0.5))
                .frame(width: 36, height: 3)
                .padding(.top, 10)
                .padding(.bottom, 6)

            // Peek row. Google's text credit sits with the place it describes.
            Button(action: toggle) {
                HStack(spacing: 10) {
                    Text(place.formattedAddress ?? "")
                        .font(.system(size: 12, weight: .regular))
                        .foregroundStyle(Color.textMuted)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text("Google Maps")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(Color.textMuted.opacity(0.7))
                        .fixedSize()
                    Text("▲")
                        .font(.system(size: 11))
                        .foregroundStyle(Color.textMuted.opacity(0.4))
                        .rotationEffect(.degrees(isOpen ? 180 : 0))
                        .animation(.easeInOut(duration: 0.3), value: isOpen)
                }
                .padding(.horizontal, 24)
                .padding(.vertical, 10)
                .padding(.bottom, 4)
            }

            Color.divider.frame(height: 1)

            // Expanded content
            ScrollView(.vertical, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 0) {
                    expandedContent
                }
                .padding(.bottom, 40)
            }
            .opacity(isOpen ? 1 : 0)
            .disabled(!isOpen)
        }
        .frame(height: drawerH)
        .background(Color.drawerBg)
        .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
        .shadow(color: .black.opacity(0.5), radius: 40, y: -8)
        .offset(y: targetOffset)
        .sheet(isPresented: $showAbout) {
            AboutView(onContinue: { showAbout = false })
        }
        .sheet(isPresented: $showFeedback) {
            FeedbackView(onDismiss: { showFeedback = false })
        }
        .onChange(of: isOpen) { open in
            withAnimation(.spring(response: 0.32, dampingFraction: 0.7)) {
                targetOffset = open ? 0 : closedY
            }
        }
        .gesture(
            DragGesture(minimumDistance: 8)
                .onChanged { value in
                    guard abs(value.translation.height) > abs(value.translation.width) else { return }
                    let base: CGFloat = isOpen ? 0 : closedY
                    withTransaction(Transaction(animation: nil)) {
                        targetOffset = max(0, min(closedY, base + value.translation.height))
                    }
                }
                .onEnded { value in
                    let dy = value.translation.height
                    withAnimation(.spring(response: 0.32, dampingFraction: 0.7)) {
                        if !isOpen && dy < -60 {
                            isOpen = true; targetOffset = 0
                        } else if isOpen && dy > 60 {
                            isOpen = false; targetOffset = closedY
                        } else {
                            targetOffset = isOpen ? 0 : closedY
                        }
                    }
                }
        )
    }

    /// "two blocks downtown" for a routed device walk in Manhattan, otherwise
    /// minutes. A typed origin never gets grid blocks or a compass word.
    private var routeLabel: String {
        let minutes = walk.approximate ? "About \(walk.minutes)" : "\(walk.minutes)"
        if let manual = origin.manual {
            return "\(minutes) min walk from \(manual.label)"
        }
        if FeatureFlags.blockCalculator, LocationManager.isInManhattan(origin.location),
           let description = route?.blockDescription, !description.isEmpty {
            return description
        }
        return "\(minutes) min walk · \(place.cardinalDirection(from: origin.location))"
    }

    @ViewBuilder
    private var expandedContent: some View {
        // Directions label
        Text(routeLabel)
            .font(.custom("Cooper Black", size: 18))
            .tracking(0.5)
            .foregroundStyle(accentColor)
            .padding(.horizontal, 24)
            .padding(.top, 16)
            .padding(.bottom, 10)

        // Walking warnings travel with the route they describe.
        if let route, !route.warnings.isEmpty {
            VStack(alignment: .leading, spacing: 3) {
                ForEach(route.warnings, id: \.self) { warning in
                    Text(warning)
                }
            }
            .font(.system(size: 11))
            .foregroundStyle(Color.textMuted)
            .padding(.horizontal, 24)
            .padding(.bottom, 10)
        }

        // Mini map — tap to navigate. The page loads it only while this drawer is open.
        if !previewUnavailable {
            Button(action: navigate) {
                MiniMapView(preview: preview)
                    .padding(.horizontal, 24)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Walking directions in Google Maps")
            .padding(.bottom, 6)
        }

        if let route, !route.copyrights.isEmpty {
            Text(route.copyrights)
                .font(.system(size: 9))
                .foregroundStyle(Color.textMuted.opacity(0.8))
                .padding(.horizontal, 24)
                .padding(.bottom, 4)
        }

        // Place actions: walking directions and the save heart.
        HStack(spacing: 12) {
            Button(action: navigate) {
                HStack(spacing: 8) {
                    Image(systemName: "figure.walk")
                    Text("Walking directions")
                        .font(.system(size: 14, weight: .semibold))
                }
                .foregroundStyle(Color.textMain)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            Spacer()
            SaveHeart(isSaved: isSaved, color: accentColor, action: onToggleSave)
        }
        .padding(.leading, 24)
        .padding(.trailing, 14)

        if let credits = place.attributions, !credits.isEmpty {
            GoogleAttribution(credits: credits)
                .padding(.horizontal, 24)
                .padding(.bottom, 6)
        }

        Color.divider.frame(height: 1)
        OriginRows(origin: origin, actions: actions)
        DrawerRow(icon: "magnifyingglass", title: "Find a spot",
                  hint: "Search for a shop by name", action: actions.findSpot)
        DrawerRow(icon: "heart", title: "Saved spots", action: actions.savedSpots)
        ManageFoodsButton(action: actions.manageFoods)

        // Inline more options
        let otherPlaces = allPlaces.filter { $0.id != place.id }.prefix(4)
        if !otherPlaces.isEmpty {
            sectionHeader("More \(category.moreLabel) nearby")
            ForEach(Array(otherPlaces)) { other in
                Button(action: { onSelectPlace(other) }) {
                    HStack(alignment: .center, spacing: 12) {
                        Circle()
                            .fill(accentColor)
                            .frame(width: 8, height: 8)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(other.name)
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(Color.textMain)
                                .lineLimit(1)
                            if let addr = other.formattedAddress {
                                Text(addr)
                                    .font(.system(size: 11))
                                    .foregroundStyle(Color.textMuted)
                                    .lineLimit(1)
                            }
                        }
                        Spacer()
                        Text("\(other.walkingMinutes(from: origin.location))")
                            .font(.system(size: 22, weight: .bold))
                            .foregroundStyle(accentColor)
                            .kerning(-1)
                        Text("min")
                            .font(.system(size: 8, weight: .bold))
                            .tracking(2)
                            .foregroundStyle(accentColor.opacity(0.55))
                            .textCase(.uppercase)
                    }
                    .padding(.horizontal, 24)
                    .padding(.vertical, 10)
                }
                .buttonStyle(.plain)
                Color.divider.frame(height: 1)
            }
        }

        settingsSection
    }

    @ViewBuilder
    private func sectionHeader(_ label: String) -> some View {
        HStack(spacing: 10) {
            Color.divider.frame(height: 1)
            Text(label.uppercased())
                .font(.system(size: 9, weight: .bold))
                .tracking(3)
                .foregroundStyle(Color.textDim)
                .lineLimit(1)
                .layoutPriority(1)
            Color.divider.frame(height: 1)
        }
        .padding(.horizontal, 24)
        .padding(.top, 16)
        .padding(.bottom, 12)
    }

    @ViewBuilder
    private var settingsSection: some View {
        Color.divider.frame(height: 1)

        settingRow("info.circle", "About",          "Built for New York. Works best there too.",
                   action: { showAbout = true })
        settingRow("bubble.left", "Feedback",       "Complaints filed in order of spiciness.",
                   action: { showFeedback = true })
        settingRow("lock", "Privacy Policy",        "What we do (and don't) with your data.",
                   action: openPrivacyPolicy)
    }

    private func settingRow(_ systemImage: String, _ label: String, _ sub: String, action: (() -> Void)? = nil) -> some View {
        VStack(spacing: 0) {
            Button(action: { action?() }) {
                HStack(spacing: 14) {
                    Image(systemName: systemImage)
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(Color.textMuted)
                        .frame(width: 34, height: 34)
                        .background(Color.white.opacity(0.06))
                        .cornerRadius(8)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(label)
                            .font(.system(size: 14, weight: .semibold))
                            .tracking(0.1)
                            .foregroundStyle(Color.textMain)
                        Text(sub)
                            .font(.system(size: 11))
                            .foregroundStyle(Color.textMuted)
                    }
                    Spacer()
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(action != nil ? Color.textMuted.opacity(0.3) : .clear)
                }
                .padding(.horizontal, 24)
                .padding(.vertical, 13)
            }
            .buttonStyle(.plain)
            .disabled(action == nil)
            Color.divider.frame(height: 1)
        }
    }

    private func openPrivacyPolicy() {
        if let url = URL(string: "https://yotamdror.github.io/bec-privacy/") {
            UIApplication.shared.open(url)
        }
    }

    private func toggle() {
        isOpen.toggle()
    }

    // Google Maps URL with the place ID. No key, no extra Directions request.
    private func navigate() {
        guard let url = GoogleMapsLink.walking(
            destinationName: place.name,
            latitude: place.location.latitude,
            longitude: place.location.longitude,
            placeID: place.id,
            origin: origin.manual
        ) else { return }
        UIApplication.shared.open(url)
    }
}

/// A plain drawer row: icon, label, optional value, chevron. 48 pt tall.
private struct DrawerRow: View {
    let icon: String
    let title: String
    var value: String?
    var hint: String?
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: icon)
                    .frame(width: 18)
                Text(title).font(.system(size: 14, weight: .semibold))
                if let value {
                    Text("· \(value)")
                        .font(.system(size: 14))
                        .foregroundStyle(Color.textMuted)
                        .lineLimit(1)
                }
                Spacer()
                Image(systemName: "chevron.right").font(.caption)
            }
            .foregroundStyle(Color.textMain)
            .padding(.horizontal, 24)
            .frame(minHeight: 48)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint(hint ?? "")
    }
}

/// "Near · Me", or "Near · Union Square" with a way back to the device.
private struct OriginRows: View {
    let origin: Origin
    let actions: DrawerActions

    var body: some View {
        DrawerRow(icon: "location", title: "Near", value: origin.manual?.label ?? "Me",
                  hint: "Search from somewhere else", action: actions.searchNear)
        if origin.isManual {
            DrawerRow(icon: "location.fill", title: "Use my location", action: actions.useMyLocation)
        }
    }
}

private struct ManageFoodsButton: View {
    let action: () -> Void

    var body: some View {
        DrawerRow(icon: "fork.knife", title: "My foods", hint: "Choose, add or remove a food", action: action)
    }
}

// MARK: - Empty Drawer

private struct EmptyDrawerView: View {
    let category: Category
    let accentColor: Color
    let origin: Origin
    let failed: Bool
    let actions: DrawerActions

    private let peekH:   CGFloat = 96
    private let drawerH: CGFloat = 510
    private var closedY: CGFloat { drawerH - peekH }

    @State private var isOpen = false
    @State private var targetOffset: CGFloat = 510 - 96

    var body: some View {
        VStack(spacing: 0) {
            Capsule()
                .fill(accentColor.opacity(0.5))
                .frame(width: 36, height: 3)
                .padding(.top, 10)
                .padding(.bottom, 6)

            // Peek row
            Button(action: toggle) {
                HStack {
                    Text(failed ? "Search unavailable" : "No confirmed open spots nearby")
                        .font(.system(size: 12, weight: .regular))
                        .foregroundStyle(Color.textMuted)
                        .lineLimit(1)
                    Spacer()
                    Text("▲")
                        .font(.system(size: 11))
                        .foregroundStyle(Color.textMuted.opacity(0.4))
                        .rotationEffect(.degrees(isOpen ? 180 : 0))
                        .animation(.easeInOut(duration: 0.3), value: isOpen)
                }
                .padding(.horizontal, 24)
                .padding(.vertical, 10)
                .padding(.bottom, 4)
            }

            Color.divider.frame(height: 1)

            // Expanded content: the same quiet rows as a full drawer.
            VStack(spacing: 0) {
                OriginRows(origin: origin, actions: closing(actions))
                DrawerRow(icon: "magnifyingglass", title: "Find a spot",
                          hint: "Search for a shop by name", action: { close(); actions.findSpot() })
                DrawerRow(icon: "heart", title: "Saved spots", action: { close(); actions.savedSpots() })
                ManageFoodsButton {
                    close()
                    actions.manageFoods()
                }
                Spacer()
                Text(failed ? "We couldn’t check. Try again in a minute." :
                        "We couldn't find anywhere open selling \(category.label.lowercased()) right now. Sorry.")
                    .font(.system(size: 15))
                    .foregroundStyle(Color.textMuted)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 40)
                Spacer()
            }
            .frame(maxWidth: .infinity)
            .opacity(isOpen ? 1 : 0)
            .disabled(!isOpen)
        }
        .frame(height: drawerH)
        .background(Color.drawerBg)
        .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
        .shadow(color: .black.opacity(0.5), radius: 40, y: -8)
        .offset(y: targetOffset)
        .gesture(
            DragGesture()
                .onEnded { value in
                    withAnimation(.spring(response: 0.32, dampingFraction: 0.7)) {
                        if value.translation.height < -40 { open() }
                        else if value.translation.height > 40 { close() }
                    }
                }
        )
        .buttonStyle(.plain)
    }

    private func closing(_ actions: DrawerActions) -> DrawerActions {
        var copy = actions
        copy.searchNear = { close(); actions.searchNear() }
        copy.useMyLocation = { close(); actions.useMyLocation() }
        return copy
    }

    private func toggle() {
        withAnimation(.spring(response: 0.32, dampingFraction: 0.7)) {
            isOpen ? close() : open()
        }
    }

    private func open()  { isOpen = true;  targetOffset = 0 }
    private func close() { isOpen = false; targetOffset = closedY }
}


// MARK: - Preview Helpers

#if DEBUG
extension CategoryPageView {
    init(category: Category, origin: Origin, heading: CLLocationDirection?,
         onSnapshot: @escaping (ScreenSnapshot) -> Void, previewPlaces: [Place]) {
        self.init(category: category, origin: origin, heading: heading,
                  savedSpots: SavedSpotsStore(defaults: UserDefaults(suiteName: "preview-saved-spots")!),
                  onSnapshot: onSnapshot, isActive: false,
                  model: .preview(category, places: previewPlaces, origin: origin))
    }
}
#endif

private extension Place {
    static func mock(
        id: String = "preview",
        name: String = "Leo's Bagels",
        address: String = "3 Hanover Square, New York, NY",
        lat: Double = 40.7068,
        lng: Double = -74.0090,
        rating: Double? = 4.7,
        isOpen: Bool = true,
        review: String? = "Best everything bagel in the financial district.",
        reviewAuthor: String = "A. New Yorker"
    ) -> Place {
        let ratingJSON = rating.map { String($0) } ?? "null"
        let reviewJSON = review.map { r in
            "{\"text\": \"\(r)\", \"author\": \"\(reviewAuthor)\"}"
        } ?? "null"
        let json = """
        {
            "id": "\(id)",
            "displayName": {"text": "\(name)"},
            "formattedAddress": "\(address)",
            "location": {"latitude": \(lat), "longitude": \(lng)},
            "rating": \(ratingJSON),
            "currentOpeningHours": {"openNow": \(isOpen)},
            "highlightedReview": \(reviewJSON)
        }
        """.data(using: .utf8)!
        return try! JSONDecoder().decode(Place.self, from: json)
    }
}


private let previewLocation = CLLocation(latitude: 40.7128, longitude: -74.0060)
private let previewOrigin = Origin.device(previewLocation, generation: 1)
private let previewManual = Origin.manual(
    ManualOrigin(label: "Union Square", latitude: 40.7359, longitude: -73.9911), generation: 2)

private let mockBECPlaces: [Place] = [
    .mock(id: "b1", name: "Eisenberg's Sandwich Shop", address: "174 5th Ave", lat: 40.7411, lng: -73.9897, rating: 4.6, review: "The BEC here is a religious experience.", reviewAuthor: "M. Feinberg"),
    .mock(id: "b2", name: "Gem Spa", address: "131 2nd Ave", lat: 40.7264, lng: -73.9842, rating: 4.2, review: nil),
    .mock(id: "b3", name: "Lexington Candy Shop", address: "1226 Lexington Ave", lat: 40.7758, lng: -73.9569, rating: 4.5, review: nil),
]

private let mockPizzaPlaces: [Place] = [
    .mock(id: "p1", name: "Joe's Pizza", address: "7 Carmine St", lat: 40.7303, lng: -74.0023, rating: 4.8, review: "The platonic ideal of a NYC slice.", reviewAuthor: "A. Critic"),
    .mock(id: "p2", name: "Di Fara Pizza", address: "1424 Avenue J", lat: 40.6249, lng: -73.9615, rating: 4.9, review: nil),
    .mock(id: "p3", name: "Lucali", address: "575 Henry St", lat: 40.6791, lng: -73.9987, rating: 4.9, review: nil),
]

private let mockBagelPlaces: [Place] = [
    .mock(id: "bg1", name: "Leo's Bagels", address: "3 Hanover Square", lat: 40.7068, lng: -74.0090, rating: 4.7, review: "Best everything bagel in the financial district.", reviewAuthor: "A. New Yorker"),
    .mock(id: "bg2", name: "Russ & Daughters", address: "179 E Houston St", lat: 40.7223, lng: -73.9868, rating: 4.8, review: nil),
    .mock(id: "bg3", name: "Ess-a-Bagel", address: "831 3rd Ave", lat: 40.7548, lng: -73.9692, rating: 4.6, review: nil),
]

// MARK: - Previews

#Preview("Permission") {
    ZStack {
        Color(red: 14/255, green: 12/255, blue: 10/255).ignoresSafeArea()
        PermissionView {}
    }
}

#if DEBUG
#Preview("BEC – Loaded") {
    CategoryPageView(category: .bec, origin: previewOrigin, heading: 30, onSnapshot: { _ in }, previewPlaces: mockBECPlaces)
}

#Preview("Pizza – Loaded") {
    CategoryPageView(category: .pizza, origin: previewOrigin, heading: 30, onSnapshot: { _ in }, previewPlaces: mockPizzaPlaces)
}

#Preview("Bagel – From Union Square") {
    CategoryPageView(category: .bagel, origin: previewManual, heading: nil, onSnapshot: { _ in }, previewPlaces: mockBagelPlaces)
}

#Preview("Dumplings – Waiting for art") {
    CategoryPageView(category: Category(key: "dumplings", label: "Dumplings"),
                     origin: previewOrigin, heading: 30, onSnapshot: { _ in },
                     previewPlaces: [.mock(name: "Dumpling House", address: "E 14th St")])
}

#Preview("Drawer – BEC Open") {
    ZStack(alignment: .bottom) {
        Color(red: 14/255, green: 12/255, blue: 10/255).ignoresSafeArea()
        DrawerView(
            isOpen: .constant(true),
            place: mockBECPlaces[0],
            allPlaces: mockBECPlaces,
            origin: previewOrigin,
            category: .bec,
            accentColor: Color(red: 0, green: 102/255, blue: 178/255),
            walk: (minutes: 7, approximate: false),
            route: DirectionsResult(durationMinutes: 7, blockDescription: "three blocks uptown",
                                    warnings: ["Walking directions are in beta. Use caution."],
                                    copyrights: "Map data ©2026 Google"),
            isSaved: true,
            onSelectPlace: { _ in },
            startFullyOpen: true
        )
    }
}

#Preview("Drawer – Pizza From Union Square") {
    ZStack(alignment: .bottom) {
        Color(red: 14/255, green: 12/255, blue: 10/255).ignoresSafeArea()
        DrawerView(
            isOpen: .constant(true),
            place: mockPizzaPlaces[0],
            allPlaces: mockPizzaPlaces,
            origin: previewManual,
            category: .pizza,
            accentColor: Color(red: 238/255, green: 53/255, blue: 46/255),
            walk: (minutes: 12, approximate: true),
            preview: .unavailable,
            onSelectPlace: { _ in },
            startFullyOpen: true
        )
    }
}
#endif
