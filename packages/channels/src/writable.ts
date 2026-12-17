import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import type { AddressKey, ChannelsOptions } from "./types";

export class ConversationReadOnlyError extends Error {
  override readonly name = "ConversationReadOnlyError";
  readonly code = "conversation_read_only";
  readonly channel: string;
  readonly address: string;

  constructor(
    key: AddressKey,
    readonly conversationId: ConversationId,
  ) {
    super(
      `Conversation ${conversationId} is read-only for ${key.channel}:${key.address}`,
    );
    this.channel = key.channel;
    this.address = key.address;
  }
}

export async function assertWritable(
  isWritable: NonNullable<ChannelsOptions["isWritable"]>,
  reader: Tx,
  { channel, address }: AddressKey,
  conversationId: ConversationId,
): Promise<void> {
  const writable = await isWritable({
    channel,
    address,
    conversationId,
    reader,
  });
  if (!writable)
    throw new ConversationReadOnlyError({ channel, address }, conversationId);
}
