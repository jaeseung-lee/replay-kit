/** Stands in for React Native, which needs a phone. */
type Exception = { isFatal: boolean; message: string; [key: string]: unknown };

export const native = {
  told: [] as Exception[],
  reportException(exception: Exception) {
    native.told.push(exception);
  },
};
const listeners = new Set<(state: string) => void>();

export const AppState = {
  currentState: "active",
  addEventListener(_type: string, listener: (state: string) => void) {
    listeners.add(listener);
    return { remove: () => listeners.delete(listener) };
  },
};
export const Dimensions = {
  get: () => ({ width: 400, height: 800 }),
  addEventListener: () => ({ remove() {} }),
};
export const Platform = { OS: "ios", Version: "27" };
export const StyleSheet = {
  flatten: (style: unknown): Record<string, unknown> | undefined =>
    Array.isArray(style)
      ? Object.assign({}, ...style.map(StyleSheet.flatten))
      : ((style as Record<string, unknown>) ?? undefined),
};
export const TurboModuleRegistry = {
  get: (name: string) => (name === "ExceptionsManager" ? native : null),
};

/** An element as React Native's new architecture hands it out. */
export class Element {
  readonly nodeType = 1;
  parentNode: Element | null = null;
  childNodes: Element[] = [];
  props: Record<string, unknown>;
  readonly nodeName: string;
  readonly place: [number, number, number, number];
  readonly textContent: string;

  constructor(
    name: string,
    props: Record<string, unknown> = {},
    children: Element[] | string = [],
    place: [number, number, number, number] = [0, 0, 100, 20],
  ) {
    this.nodeName = `RN:${name}`;
    this.props = props;
    this.place = place;
    this.textContent = typeof children === "string" ? children : "";
    if (typeof children !== "string") this.replaceChildren(children);
  }
  replaceChildren(children: Element[]) {
    this.childNodes = children;
    for (const child of children) child.parentNode = this;
  }
  getBoundingClientRect() {
    const [x, y, width, height] = this.place;
    return { x, y, width, height };
  }
  get __internalInstanceHandle() {
    // What it says itself is of a moment ago.
    return {
      memoizedProps: {},
      stateNode: { canonical: { currentProps: this.props } },
      return: { type: { displayName: "Svg" }, return: { type: { displayName: "ChevronLeft" } } },
    };
  }
}
