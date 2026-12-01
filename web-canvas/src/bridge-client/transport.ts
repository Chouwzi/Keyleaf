import type { KotlinToWebMessage, WebToKotlinMessage } from './types';

export interface TransportPort {
  send(message: WebToKotlinMessage): void;
  subscribe(listener: (message: KotlinToWebMessage) => void): () => void;
  start?(): void;
  dispose?(): void;
}
