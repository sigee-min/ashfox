export const createFakeAudio = () => {
  const counters = {
    gains: 0,
    sources: [] as FakeSource[],
    media: 0,
    decodes: 0,
    fetches: new Map<string, number>(),
  };
  const param = () => ({
    value: 0,
    cancelScheduledValues() {},
    setTargetAtTime() {},
    setValueAtTime() {},
    linearRampToValueAtTime() {},
  });
  const node = () => {
    const links = new Set<unknown>();
    return {
      links,
      connect: (n: unknown) => (links.add(n), n),
      disconnect: (n?: unknown) => (n === undefined ? links.clear() : links.delete(n), undefined),
    };
  };
  type FakeSource = ReturnType<typeof node> & { onended: (() => void) | null; stopped: boolean };
  const gains: ReturnType<typeof node>[] = [];
  const context = {
    currentTime: 0,
    createGain: () => {
      counters.gains += 1;
      const g = { ...node(), gain: param() };
      gains.push(g);
      return g;
    },
    createPanner: () => ({
      ...node(),
      positionX: param(),
      positionY: param(),
      positionZ: param(),
      orientationX: param(),
      orientationY: param(),
      orientationZ: param(),
    }),
    createBufferSource: () => {
      const s: FakeSource & Record<string, unknown> = {
        ...node(),
        onended: null,
        stopped: false,
        start() {},
        stop() {
          s.stopped = true;
        },
        detune: param(),
        playbackRate: param(),
      };
      counters.sources.push(s);
      return s;
    },
    createMediaElementSource: () => ((counters.media += 1), node()),
  };
  const listener = { context, getInput: () => node(), timeDelta: 0 };
  const fetchFn = async (url: string) => {
    counters.fetches.set(url, (counters.fetches.get(url) ?? 0) + 1);
    return new Response(new Uint8Array(8), { status: 200 });
  };
  const decodeAudio = async () => ((counters.decodes += 1), { duration: 1 });
  const elements: Array<{ src: string; paused: boolean; loop: boolean; fire(type: string): void }> =
    [];
  const createMediaElement = (url: string) => {
    const handlers = new Map<string, Array<() => void>>();
    const el = {
      src: url,
      paused: true,
      loop: false,
      currentTime: 0,
      play: () => ((el.paused = false), Promise.resolve()),
      pause: () => void (el.paused = true),
      load() {},
      removeAttribute: (name: string) => void (name === 'src' && (el.src = '')),
      addEventListener: (type: string, cb: () => void) =>
        handlers.set(type, [...(handlers.get(type) ?? []), cb]),
      fire: (type: string) => (handlers.get(type) ?? []).forEach((cb) => cb()),
    };
    elements.push(el);
    return el;
  };
  return { counters, gains, listener, fetchFn, decodeAudio, createMediaElement, elements };
};
