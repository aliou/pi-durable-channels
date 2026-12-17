import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import {
  AgentDoc,
  type ConversationId,
  type Tx,
} from "@earendil-works/pi-durable";
import { ChannelsDoc, findBinding, setBinding } from "./doc";
import type { AddressKey, ChannelsOptions } from "./types";
import { assertWritable } from "./writable";

export const EXTENSION = "channels";

export type BindTarget = AddressKey & { addressData?: JsonValue };

async function selectChannels(tx: Tx, id: ConversationId): Promise<void> {
  const state = await tx.doc(AgentDoc, id);
  const selected = state.extensions;
  if (!Array.isArray(selected) || selected.includes(EXTENSION)) return;
  state.extensions = [...selected, EXTENSION];
}

export async function bindAddress(
  tx: Tx,
  target: BindTarget,
  conversationId: ConversationId,
  isWritable?: ChannelsOptions["isWritable"],
): Promise<void> {
  const state = await tx.doc(ChannelsDoc);
  const existing = findBinding(state, target);
  if (existing !== undefined && existing.conversationId !== conversationId) {
    throw new Error(
      `Address ${target.address} on channel ${target.channel} belongs to another conversation`,
    );
  }
  if (isWritable !== undefined)
    await assertWritable(isWritable, tx, target, conversationId);
  const addressData = target.addressData ?? existing?.addressData;
  setBinding(state, target, {
    conversationId,
    ...(addressData === undefined
      ? {}
      : { addressData: copyJson(addressData) }),
    ...(existing?.via === undefined ? {} : { via: existing.via }),
    ...(existing?.cursor === undefined ? {} : { cursor: existing.cursor }),
  });
  await selectChannels(tx, conversationId);
}
