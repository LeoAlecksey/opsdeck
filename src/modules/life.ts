/**
 * Listeners that live as long as a section. The `signal` option of addEventListener is not used:
 * the app supports old WebKit (macOS), which ignores it, and a listener would outlive its section.
 */
export type Life = {
  /** addEventListener that dispose() removes again. */
  on<E extends Event>(target: EventTarget, type: string, fn: (ev: E) => void, options?: AddEventListenerOptions): void;
  /** Remove every listener registered through this object. Safe to call more than once. */
  dispose(): void;
};

export function newLife(): Life {
  const offs: (() => void)[] = [];
  return {
    on<E extends Event>(target: EventTarget, type: string, fn: (ev: E) => void, options?: AddEventListenerOptions) {
      const listener = fn as EventListener;
      target.addEventListener(type, listener, options);
      offs.push(() => target.removeEventListener(type, listener, options));
    },
    dispose() {
      for (const off of offs.splice(0)) off();
    },
  };
}
