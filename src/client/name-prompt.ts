type Field = { isConnected: boolean; focus(): void };

// Asks for the name once per visit to a field. A visit ends when the focus leaves that part of the widget.
export function namePrompt(name: string | null, ask: () => void) {
  let visit: { field: Field; surface: object } | undefined;
  let waiting = false;

  return {
    get author() {
      return name ?? "Guest";
    },
    // field is null for anything but a text field, surface undefined outside the widget.
    focused(field: Field | null, surface: object | undefined) {
      if (waiting) return;
      if (!field || !surface) {
        if (surface !== visit?.surface) visit = undefined;
        return;
      }
      if (name || field === visit?.field) return;
      visit = { field, surface };
      waiting = true;
      ask();
    },
    answered(given?: string) {
      if (given) name = given;
      if (!waiting) return;
      waiting = false;
      if (visit?.field.isConnected) visit.field.focus();
    },
    // The widget draws an open thread anew, with a new field in the same place.
    replaced(this: void, field: Field) {
      if (visit) visit.field = field;
    },
  };
}
