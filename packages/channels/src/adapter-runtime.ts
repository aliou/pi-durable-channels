import type { Harness } from "@earendil-works/pi-durable";
import { type EventsWatch, watchEvents } from "./events";
import type { Presentation } from "./presentation";
import type { Reporter } from "./report";
import type { AdapterLookup } from "./send";
import type { AdapterStart, ChannelRegistration } from "./types";

export type AdapterRuntimeSetup = {
  channels: Map<string, ChannelRegistration>;
  adapterFor: AdapterLookup;
  presentation: Presentation;
  activate(channel: string): void;
  deactivate(channel: string): void;
  report: Reporter;
  stopped(): boolean;
  context(channel: string, signal: AbortSignal): AdapterStart;
  drain(channel?: string): Promise<void>;
};

export function createAdapterRuntime(
  harness: Harness,
  setup: AdapterRuntimeSetup,
) {
  const controller = new AbortController();
  const started = new Map<
    string,
    { registration: ChannelRegistration; ready: Promise<void> }
  >();
  const transitions = new Map<string, Promise<void>>();
  let starting: Promise<void> | undefined;
  let watching: Promise<EventsWatch> | undefined;

  async function ensureWatcher(registration: ChannelRegistration) {
    if (
      registration.adapter.events === undefined &&
      registration.adapter.presentation === undefined
    )
      return;
    watching ??= watchEvents(
      harness,
      setup.adapterFor,
      setup.report,
      setup.presentation.observe,
    );
    await watching;
  }

  async function startAdapter(
    channel: string,
    registration: ChannelRegistration,
  ): Promise<void> {
    if (setup.channels.get(channel) !== registration) return;
    await registration.adapter.start?.(
      setup.context(channel, controller.signal),
    );
    if (setup.channels.get(channel) === registration && !setup.stopped()) {
      setup.activate(channel);
      setup.presentation.add(channel, registration.adapter.presentation);
    }
  }

  function launch(
    channel: string,
    registration: ChannelRegistration,
  ): Promise<void> {
    const existing = started.get(channel);
    if (existing?.registration === registration) return existing.ready;
    const ready = startAdapter(channel, registration);
    started.set(channel, { registration, ready });
    return ready;
  }

  async function startAll(): Promise<void> {
    const registrations = [...setup.channels];
    await Promise.all(
      registrations.map(([channel, registration]) =>
        launch(channel, registration),
      ),
    );
    await Promise.all(
      registrations.map(([, registration]) => ensureWatcher(registration)),
    );
  }

  function start(): Promise<void> {
    if (starting !== undefined || setup.stopped())
      return Promise.reject(new Error("Channels hub can only start once"));
    starting = startAll();
    return starting;
  }

  function transition(
    channel: string,
    run: () => Promise<void>,
  ): Promise<void> {
    const previous = transitions.get(channel) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(run);
    transitions.set(channel, result);
    void result.then(
      () => {
        if (transitions.get(channel) === result) transitions.delete(channel);
      },
      () => {
        if (transitions.get(channel) === result) transitions.delete(channel);
      },
    );
    return result;
  }

  async function add(
    channel: string,
    registration: ChannelRegistration,
  ): Promise<void> {
    if (setup.stopped()) throw new Error("Channels hub is stopped");
    if (setup.channels.has(channel))
      throw new Error(`Channel ${channel} exists`);
    setup.channels.set(channel, registration);
    setup.deactivate(channel);
    if (starting === undefined) return;
    try {
      await launch(channel, registration);
      await ensureWatcher(registration);
    } catch (error) {
      if (setup.channels.get(channel) === registration)
        setup.channels.delete(channel);
      if (started.get(channel)?.registration === registration)
        started.delete(channel);
      await setup.presentation.stop(channel);
      await Promise.resolve()
        .then(() => registration.adapter.stop?.())
        .catch(() => undefined);
      throw error;
    }
  }

  function register(
    channel: string,
    registration: ChannelRegistration,
  ): Promise<void> {
    return transition(channel, () => add(channel, registration));
  }

  async function remove(channel: string): Promise<void> {
    if (setup.stopped()) throw new Error("Channels hub is stopped");
    if (setup.channels.get(channel) === undefined) return;
    setup.channels.delete(channel);
    setup.deactivate(channel);
    await setup.presentation.stop(channel);
    const current = started.get(channel);
    if (current === undefined) return;
    await current.ready.catch(() => undefined);
    await setup.drain(channel);
    try {
      await current.registration.adapter.stop?.();
    } finally {
      if (started.get(channel) === current) started.delete(channel);
    }
  }

  function unregister(channel: string): Promise<void> {
    return transition(channel, () => remove(channel));
  }

  async function stop(): Promise<void> {
    const presentationStopped = setup.presentation.stop();
    await starting?.catch(() => undefined);
    await Promise.all(
      [...transitions.values()].map((pending) =>
        pending.catch(() => undefined),
      ),
    );
    await Promise.all(
      [...started.values()].map(({ ready }) => ready.catch(() => undefined)),
    );
    await setup.drain();
    const watcher = await watching;
    await watcher?.stop();
    await presentationStopped;
    controller.abort();
    if (starting === undefined) return;
    await Promise.all(
      [...started.values()].map(({ registration }) =>
        registration.adapter.stop?.(),
      ),
    );
  }

  return { start, register, unregister, stop };
}
