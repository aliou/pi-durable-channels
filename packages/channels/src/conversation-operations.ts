import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
  Conversation,
  ConversationId,
  Harness,
} from "@earendil-works/pi-durable";
import { type BindTarget, bindAddress } from "./bind";
import {
  ChannelsDoc,
  conversationAddresses,
  deleteConversation,
  findBinding,
} from "./doc";
import type {
  AddressKey,
  ChannelRegistration,
  ChannelResponse,
  ChannelsOptions,
  ResponseResult,
} from "./types";
import { assertWritable } from "./writable";

const context = BACKGROUND_CONTEXT;

type Serial = <T>(key: AddressKey, run: () => Promise<T>) => Promise<T>;

export type ConversationOperationsSetup = {
  registration(channel: string): ChannelRegistration;
  responders: ChannelsOptions["responders"];
  isWritable: ChannelsOptions["isWritable"];
  serial: Serial;
};

export function createConversationOperations(
  harness: Harness,
  setup: ConversationOperationsSetup,
) {
  async function bind(target: BindTarget, conversationId: ConversationId) {
    setup.registration(target.channel);
    return setup.serial(target, () =>
      harness.commit(
        (tx) => bindAddress(tx, target, conversationId, setup.isWritable),
        context,
      ),
    );
  }

  async function resolveWritable(key: AddressKey, expected?: ConversationId) {
    const isWritable = setup.isWritable;
    if (isWritable === undefined) return conversationOf(key);
    return harness.commit(async (tx) => {
      const state = await tx.doc(ChannelsDoc);
      const id = findBinding(state, key)?.conversationId;
      if (id === undefined || (expected !== undefined && id !== expected))
        return undefined;
      await assertWritable(isWritable, tx, key, id);
      return id;
    }, context);
  }

  function atAddress(
    key: AddressKey,
    run: (conversation: Conversation) => Promise<void>,
  ): Promise<void> {
    return setup.serial(key, async () => {
      const state = await harness.snapshot(ChannelsDoc, context);
      const binding = findBinding(state, key);
      if (binding === undefined) return;
      const conversation = await harness.conversation(
        binding.conversationId,
        context,
      );
      if (conversation === undefined) return;
      if (setup.isWritable !== undefined) {
        const id = await resolveWritable(key, conversation.id);
        if (id === undefined) return;
      }
      await run(conversation);
    });
  }

  const cancel = (conversation: Conversation) =>
    conversation.abort(context, { background: true });
  const cancelAt = (key: AddressKey) => atAddress(key, cancel);
  const clear = (key: AddressKey) =>
    atAddress(key, async (conversation) => {
      await cancel(conversation);
      await conversation.reset(undefined, context);
    });
  const compact = (key: AddressKey) =>
    atAddress(key, async (conversation) => {
      await conversation.compact(undefined, context);
    });
  const end = (key: AddressKey) =>
    atAddress(key, async (conversation) => {
      await cancel(conversation);
      await harness.commit(async (tx) => {
        const state = await tx.doc(ChannelsDoc);
        deleteConversation(state, conversation.id);
      }, context);
    });

  async function respond(
    key: AddressKey,
    response: ChannelResponse,
  ): Promise<ResponseResult> {
    return setup.serial(key, async () => {
      const responders = setup.responders;
      const prefix = response.ref.split(":", 1)[0];
      if (responders === undefined || !Object.hasOwn(responders, prefix))
        return "not_found";
      const responder = responders[prefix];
      const id = await resolveWritable(key);
      if (id === undefined) return "not_found";
      return responder(harness, id, response, context);
    });
  }

  async function addresses(conversationId: ConversationId) {
    const state = await harness.snapshot(ChannelsDoc, context);
    return conversationAddresses(state, conversationId);
  }

  async function conversationOf(key: AddressKey) {
    const state = await harness.snapshot(ChannelsDoc, context);
    return findBinding(state, key)?.conversationId;
  }

  return {
    bind,
    cancel: cancelAt,
    clear,
    compact,
    end,
    respond,
    addresses,
    conversationOf,
  };
}
