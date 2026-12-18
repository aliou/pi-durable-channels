import type {
  AdapterStart,
  ChannelAdapter,
  OutboundMessage,
  PresentationContext,
  PresentationTarget,
  PresentationUpdate,
  SendContext,
  SendResult,
} from "../channels/src/index";

export type Sent = {
  message: OutboundMessage;
  ctx: Omit<SendContext, "signal">;
};

export type TestAdapter = ChannelAdapter & {
  sent: Sent[];
  failures: number;
  hold?: boolean;
  result?: (sent: Sent) => SendResult | undefined;
};

export function testAdapter(): TestAdapter {
  const adapter: TestAdapter = {
    sent: [],
    failures: 0,
    send: async (message, { signal, ...ctx }) => {
      adapter.sent.push({ message, ctx });
      if (adapter.hold === true) {
        await new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        );
      }
      if (adapter.failures > 0) {
        adapter.failures--;
        throw new Error("platform unavailable");
      }
      return adapter.result?.({ message, ctx });
    },
  };
  return adapter;
}

export function startedAdapter() {
  const adapter = testAdapter();
  let started: AdapterStart | undefined;
  adapter.start = (ctx) => {
    started = ctx;
  };
  return {
    adapter,
    started: () => {
      if (started === undefined) throw new Error("adapter did not start");
      return started;
    },
  };
}

export function presentationAdapter(
  target = ({ address }: PresentationTarget) => address,
) {
  const adapter = testAdapter();
  const applied: {
    update: PresentationUpdate;
    state: PresentationContext["state"];
  }[] = [];
  const controls: {
    apply?: NonNullable<ChannelAdapter["presentation"]>["apply"];
  } = {};
  adapter.presentation = {
    target,
    async apply(update, ctx) {
      applied.push({ update, state: ctx.state });
      await controls.apply?.(update, ctx);
    },
  };
  return { adapter, applied, controls };
}
