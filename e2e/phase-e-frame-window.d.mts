export function createPhaseEFrameWindow(options: {
  requestFrame: (callback: (timestamp: number) => void) => number;
  cancelFrame: (id: number) => void;
  now: () => number;
}): { readonly active: boolean; start(): void; stop(): number[] };
