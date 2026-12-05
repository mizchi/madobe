import { text } from '../locale.ts';

export interface ChatMessage {
  readonly role: 'user' | 'assistant';
  readonly content: string;
}

/** Implemented by the host. The app consumes text deltas in the order they arrive. */
export interface ChatProvider {
  label(): string;
  stream(request: { messages: readonly ChatMessage[]; signal: AbortSignal }): AsyncIterable<string>;
  close?(): void;
}

export interface ChatChoice {
  id: string;
  label(): string;
  detail(): string;
  connect(signal: AbortSignal, progress: (message: string) => void): Promise<ChatProvider | ChatModelPicker | undefined>;
}

export interface ChatModel {
  id: string;
  label: string;
}

export interface ChatModelPicker {
  models: readonly ChatModel[];
  notice?: string;
  select(id: string): ChatProvider;
}

export type ChatProviderErrorCode = 'configuration' | 'authentication' | 'busy' | 'network' | 'response' | 'unavailable';

/** Common failures the UI can report without exposing the provider's response body. */
export class ChatProviderError extends Error {
  readonly code: ChatProviderErrorCode;

  constructor(code: ChatProviderErrorCode) {
    super(code);
    this.code = code;
  }
}

export const localChatProvider: ChatProvider = {
  label: () => text('ローカルデモ', 'Local demo'),
  async *stream({ messages, signal }) {
    const turns = messages.filter(message => message.role === 'user').length;
    const latest = messages.at(-1)?.content ?? '';
    const characters = [...latest];
    const preview = characters.slice(0, 80).join('') + (characters.length > 80 ? '…' : '');
    const reply = text(
      `「${preview}」を受け取りました。\nこの会話で受け取ったメッセージは ${turns} 件です。`,
      `I received “${preview}”.\nYou’ve sent ${turns} ${turns === 1 ? 'message' : 'messages'} in this conversation.`,
    );
    const response = [...reply];
    for (let offset = 0; offset < response.length; offset += 8) {
      await new Promise<void>(resolve => setTimeout(resolve, 45));
      if (signal.aborted) return;
      // Take code points so a streamed chunk never splits a surrogate pair.
      yield response.slice(offset, offset + 8).join('');
    }
  },
};
