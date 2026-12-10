// A small typed event emitter (copied from portal's @portal/protocol). `on` returns an unsubscribe function.
export class Emitter<E extends Record<string, unknown>> {
  private handlers = new Map<keyof E, Set<(v: any) => void>>();

  on<K extends keyof E>(event: K, fn: (value: E[K]) => void): () => void {
    let set = this.handlers.get(event);
    if (!set) this.handlers.set(event, (set = new Set()));
    set.add(fn);
    return () => set!.delete(fn);
  }

  emit<K extends keyof E>(event: K, value: E[K]): void {
    for (const fn of this.handlers.get(event) ?? []) {
      try {
        fn(value);
      } catch (err) {
        console.error(`handler for ${String(event)} threw:`, err);
      }
    }
  }
}
