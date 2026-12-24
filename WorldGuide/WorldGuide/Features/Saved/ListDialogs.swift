import SwiftUI

extension View {
    /// Asks for a list's name, for a new list or another name.
    func asksForName(_ title: String, button: String, name: Binding<String>, isPresented: Binding<Bool>,
                     onDone: @escaping () -> Void) -> some View {
        alert(title, isPresented: isPresented) {
            TextField("Name", text: name)
            Button(button, action: onDone)
            Button("Cancel", role: .cancel) {}
        }
    }

    /// Asks before a list goes away, because there's no way back.
    func confirmsDeleting(_ list: PlaceList, isPresented: Binding<Bool>, onDelete: @escaping () -> Void) -> some View {
        confirmationDialog("Delete \(list.name)?", isPresented: isPresented, titleVisibility: .visible) {
            Button("Delete list", role: .destructive, action: onDelete)
        } message: {
            Text("Places saved only in this list will be removed. This can’t be undone.")
        }
    }
}
