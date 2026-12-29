import type { RAGChunk } from '../contracts/rag/RAGChunk';
import { resolveMaxResults } from '../contracts/rag/RAGProvider';
import type { RAGOptions, RAGProvider } from '../contracts/rag/RAGProvider';
import { words } from '../memory/words';

export interface RAGDocument {
  id: string;
  text: string;
  metadata?: Record<string, string>;
}

/** Keyword search over documents kept in memory only. */
export class InMemoryRAGProvider implements RAGProvider {
  private readonly documents = new Map<string, RAGDocument>();

  /** A document with an id already there replaces it, and counts as added last. */
  async add(document: RAGDocument): Promise<void> {
    this.documents.delete(document.id);
    this.documents.set(document.id, { ...document, metadata: { ...document.metadata } });
  }

  async clear(): Promise<void> {
    this.documents.clear();
  }

  /**
   * Score is the share of the query's words found, from 0 to 1. Documents with none are left
   * out. Highest first; equal scores keep the order added.
   */
  async retrieve(query: string, options: RAGOptions = {}): Promise<RAGChunk[]> {
    const wanted = [...words(query)];
    if (wanted.length === 0) return [];
    const { scoreThreshold = 0, metadata = {} } = options;
    const required = Object.entries(metadata);
    return [...this.documents.values()]
      .map((document): RAGChunk => {
        const found = words(document.text);
        return {
          id: document.id,
          documentId: document.id,
          content: document.text,
          score: wanted.filter((word) => found.has(word)).length / wanted.length,
          metadata: { ...document.metadata },
        };
      })
      .filter(
        (chunk) =>
          chunk.score > 0 &&
          chunk.score >= scoreThreshold &&
          required.every(([key, value]) => chunk.metadata?.[key] === value),
      )
      .sort((a, b) => b.score - a.score)
      .slice(0, resolveMaxResults(options.maxResults));
  }
}
