import {
  context,
  echo,
  MODEL,
  messageText,
  type Responder,
} from "@aliou/pi-durable-testing";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  createModels,
  type FauxResponseFactory,
  fauxProvider,
} from "@earendil-works/pi-ai";
import {
  createRegistry,
  type Extension,
  Harness,
  type HarnessOptions,
  type HarnessSettings,
  type Report,
  type Storage,
} from "@earendil-works/pi-durable";
import { type TestAdapter, testAdapter } from "../../recording/test-adapter";
import type {
  BusyPolicy,
  ChannelRegistration,
  ChannelReport,
  Channels,
  ChannelsHub,
  ChannelsOptions,
  DeliverOptions,
  InboundMessage,
} from "../src/index";
import { createChannels } from "../src/index";

export const createWeb = () => ({ agent: { model: MODEL } });

export type SetupOptions = Partial<ChannelsOptions> & {
  adapter?: TestAdapter;
  faux?: Parameters<typeof fauxProvider>[0];
  env?: HarnessOptions["env"];
  now?: HarnessOptions["now"];
  setTimer?: HarnessOptions["setTimer"];
  conversation?: ChannelRegistration["conversation"];
  channelBusy?: BusyPolicy;
  respond?: Responder;
  settings?: HarnessSettings;
  extensions?: Extension[];
  extend?: (channels: Channels) => Extension[];
};

export function setup(options: SetupOptions = {}) {
  const adapter = options.adapter ?? testAdapter();
  const channelReports: ChannelReport[] = [];
  const channelsOptions: ChannelsOptions = {
    channels: options.channels ?? {
      web: {
        adapter,
        conversation: options.conversation ?? createWeb,
        ...(options.channelBusy === undefined
          ? {}
          : { whenBusy: options.channelBusy }),
      },
    },
    retry: options.retry ?? { attempts: 3, baseDelayMs: 1 },
    onReport: (report) => {
      channelReports.push(report);
      options.onReport?.(report);
    },
    ...(options.whenBusy === undefined ? {} : { whenBusy: options.whenBusy }),
    ...(options.responders === undefined
      ? {}
      : { responders: options.responders }),
    ...(options.isWritable === undefined
      ? {}
      : { isWritable: options.isWritable }),
  };
  const channels = createChannels(channelsOptions);
  const state = { respond: options.respond ?? echo };
  const faux = fauxProvider(options.faux);
  const factory: FauxResponseFactory = (transcript) => {
    const last = transcript.messages
      .filter((message) => message.role !== "system")
      .at(-1);
    return state.respond(messageText(last), last);
  };
  faux.setResponses(Array.from({ length: 200 }, () => factory));
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(channels.extension);
  registry.install(channels.tools);
  const extensions = [
    ...(options.extensions ?? []),
    ...(options.extend?.(channels) ?? []),
  ];
  for (const extension of extensions) registry.install(extension);
  const reports: Report[] = [];

  async function open(storage: Storage) {
    const harness = await Harness.open(
      storage,
      {
        models,
        registry,
        settings: options.settings ?? {},
        onReport: (report) => reports.push(report),
        env: options.env,
        now: options.now,
        setTimer: options.setTimer,
      },
      context,
    );
    const hub = channels.hub(harness, { env: options.env });
    const deliver = (
      message: InboundMessage,
      deliverOptions?: DeliverOptions,
      channel = "web",
    ) => accepted(hub.deliver(channel, message, deliverOptions));
    return { harness, hub, deliver };
  }

  return { adapter, channels, state, open, reports, channelReports };
}

export async function accepted<T>(receipt: Promise<T | undefined>): Promise<T> {
  const value = await receipt;
  if (value === undefined) throw new Error("delivery was ignored");
  return value;
}

export function inbound(
  text: string,
  requestId: string,
  extra: {
    address?: string;
    conversationAddress?: string;
    cursor?: string;
    replyContext?: JsonValue;
    addressData?: JsonValue;
  } = {},
) {
  return {
    address: extra.address ?? "thread-1",
    text,
    requestId,
    author: "ana",
    ...extra,
  };
}

export async function stateOf(
  hub: ChannelsHub,
  id: Parameters<ChannelsHub["status"]>[0],
) {
  const status = await hub.status(id);
  return status?.state;
}
