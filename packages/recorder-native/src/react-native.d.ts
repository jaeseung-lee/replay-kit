/** The parts of React Native used here, so building needs no copy of it. */
declare module "react-native" {
  interface Subscription {
    remove(): void;
  }
  export const AppState: {
    readonly currentState: string;
    addEventListener(type: "change", listener: (state: string) => void): Subscription;
  };
  export const Dimensions: {
    get(of: "window"): { width: number; height: number };
    addEventListener(type: "change", listener: () => void): Subscription;
  };
  export const Platform: { readonly OS: string; readonly Version: string | number };
  export const TurboModuleRegistry: { get<Module>(name: string): Module | null };
  export const StyleSheet: { flatten(style: unknown): Record<string, unknown> | undefined };
}
