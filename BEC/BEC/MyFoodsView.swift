import SwiftUI
import Combine

// Wrapper pages have their own view identity so that removing a food can't
// move another page's places, map or drawing onto the wrong screen.
struct FoodTab: Hashable {
    let category: Category
    var wraps = false
}

@MainActor
final class FoodMenu: ObservableObject {
    @Published private(set) var foods = Category.originals
    @Published var selected = FoodTab(category: .bec)
    private let defaults: UserDefaults
    private static let storageKey = "personalFoods"

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        if let data = defaults.data(forKey: Self.storageKey),
           let saved = try? JSONDecoder().decode([Category].self, from: data) {
            for food in saved where food.isValid && !foods.contains(where: { $0.key == food.key }) {
                foods.append(food)
            }
        }
    }

    var tabs: [FoodTab] {
        guard let first = foods.first, let last = foods.last else { return [] }
        return [FoodTab(category: last, wraps: true)]
            + foods.map { FoodTab(category: $0) }
            + [FoodTab(category: first, wraps: true)]
    }

    // Keep the selection visible without widening the pager for large menus.
    var visibleDots: ArraySlice<Category> {
        let count = min(foods.count, 7)
        let index = foods.firstIndex(of: selected.category) ?? 0
        let start = max(0, min(index - count / 2, foods.count - count))
        return foods[start..<(start + count)]
    }

    func select(_ food: Category) {
        guard food.isValid else { return }
        if let existing = foods.first(where: { $0.key == food.key }) {
            selected = FoodTab(category: existing)
        } else {
            foods.append(food)
            selected = FoodTab(category: food)
            save()
        }
    }

    func remove(_ food: Category) {
        guard food.iconName == nil else { return }
        if selected.category == food { selected = FoodTab(category: .bec) }
        foods.removeAll { $0 == food }
        save()
    }

    private func save() {
        let personal = foods.filter { $0.iconName == nil }
        defaults.set(try? JSONEncoder().encode(personal), forKey: Self.storageKey)
    }
}

struct MyFoodsView: View {
    @ObservedObject var menu: FoodMenu
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var submission: String?
    @State private var error: String?
    @FocusState private var editing: Bool

    var body: some View {
        NavigationStack {
            List {
                Section {
                    HStack {
                        TextField("Dish or cuisine", text: $name)
                            .focused($editing)
                            .submitLabel(.done)
                            .onSubmit(addFood)
                            .disabled(submission != nil)
                        if submission != nil {
                            ProgressView()
                        } else {
                            Button("Add", action: addFood)
                                .buttonStyle(.borderless)
                                .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        }
                    }
                    if let error { Text(error).font(.subheadline) }
                } footer: {
                    Text("Try dumplings, chopped cheese or Thai. New food names may be sent to OpenAI. Leave out personal details.")
                }
                .listRowBackground(Color.drawerBg)

                Section {
                    ForEach(menu.foods) { food in
                        HStack {
                            Button {
                                menu.select(food)
                                dismiss()
                            } label: {
                                HStack {
                                    Circle().fill(food.accentColor).frame(width: 10, height: 10)
                                    Text(food.label).font(.custom("Cooper Black", size: 20))
                                    Spacer()
                                    if food == menu.selected.category { Image(systemName: "checkmark") }
                                }
                                .contentShape(Rectangle())
                                .frame(minHeight: 44)
                            }
                            .buttonStyle(.plain)
                            if food.iconName == nil {
                                Button {
                                    menu.remove(food)
                                } label: {
                                    Image(systemName: "minus.circle").frame(width: 44, height: 44)
                                }
                                .accessibilityLabel("Remove \(food.label)")
                                .buttonStyle(.borderless)
                                .foregroundStyle(.secondary)
                            }
                        }
                    }
                }
                .listRowBackground(Color.drawerBg)
                .disabled(submission != nil)
            }
            .scrollContentBackground(.hidden)
            .background(Color.bg)
            .navigationTitle("My foods")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") {
                        submission = nil
                        dismiss()
                    }
                }
            }
            .task(id: submission) {
                guard let submission else { return }
                do {
                    let food = try await FoodCatalog.resolve(name: submission)
                    guard !Task.isCancelled, self.submission == submission else { return }
                    menu.select(food)
                    dismiss()
                } catch {
                    guard !Task.isCancelled, self.submission == submission else { return }
                    self.error = (error as? FoodCatalog.CatalogError ?? .unavailable).errorDescription
                    self.submission = nil
                }
            }
        }
        .preferredColorScheme(.dark)
    }

    private func addFood() {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard submission == nil, !trimmed.isEmpty else { return }
        guard trimmed.count <= 64 else {
            error = "Use 64 characters or fewer."
            return
        }
        error = nil
        editing = false
        submission = trimmed
    }
}
