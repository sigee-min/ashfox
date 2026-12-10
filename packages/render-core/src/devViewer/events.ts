const isViewerStateEvent = (data: string): boolean => {
  try {
    const event: unknown = JSON.parse(data);
    return (
      typeof event === 'object' &&
      event !== null &&
      'kind' in event &&
      (event.kind === 'ready' || event.kind === 'update') &&
      'revision' in event &&
      Number.isSafeInteger(event.revision) &&
      Object.keys(event).length === 2
    );
  } catch {
    return false;
  }
};

export const subscribeDevViewerState = (
  events: Pick<EventSource, 'addEventListener'>,
  refresh: () => Promise<void>,
): void => {
  // The initial and reconnect snapshots both come from the ready notification.
  events.addEventListener('message', ({ data }: MessageEvent<string>) => {
    if (isViewerStateEvent(data)) void refresh();
  });
};
