import type { MemoryEntry } from '../contracts/memory/MemoryEntry';
import type { NamespacedMemoryManager } from '../contracts/memory/NamespacedMemoryManager';
import { words } from './words';

const DEFAULT_NAMESPACE = 'default';

function copy(entry: MemoryEntry): MemoryEntry {
  return entry.metadata ? { ...entry, metadata: { ...entry.metadata } } : { ...entry };
}

/**
 * Keeps entries in memory only. `add`, `retrieve` and `clear` work on the namespace
 * `default`.
 */
export class InMemoryMemoryManager implements NamespacedMemoryManager {
  // Each namespace is in the order added.
  private readonly namespaces = new Map<string, Map<string, MemoryEntry>>();

  add(entry: MemoryEntry): Promise<void> {
    return this.addToNamespace(entry, DEFAULT_NAMESPACE);
  }

  retrieve(query: string, limit: number): Promise<MemoryEntry[]> {
    return this.retrieveFromNamespace(query, DEFAULT_NAMESPACE, limit);
  }

  clear(): Promise<void> {
    return this.clearNamespace(DEFAULT_NAMESPACE);
  }

  /** An entry with an id already there replaces it, and counts as added last. */
  async addToNamespace(entry: MemoryEntry, namespace: string): Promise<void> {
    const entries = this.namespaces.get(namespace) ?? new Map<string, MemoryEntry>();
    entries.delete(entry.id);
    entries.set(entry.id, copy(entry));
    this.namespaces.set(namespace, entries);
  }

  /**
   * Entries that share a word with the query: most different query words first, then newest,
   * then latest added. A query with no words returns every entry, newest first.
   */
  async retrieveFromNamespace(
    query: string,
    namespace: string,
    limit = Number.POSITIVE_INFINITY,
  ): Promise<MemoryEntry[]> {
    if (!(limit > 0)) return [];
    const wanted = [...words(query)];
    return [...(this.namespaces.get(namespace)?.values() ?? [])]
      .reverse()
      .map((entry) => {
        const found = words(entry.content);
        return { entry, score: wanted.filter((word) => found.has(word)).length };
      })
      .filter(({ score }) => wanted.length === 0 || score > 0)
      .sort(
        (a, b) =>
          b.score - a.score ||
          b.entry.timestamp.millisecondsSinceEpoch - a.entry.timestamp.millisecondsSinceEpoch,
      )
      .slice(0, limit)
      .map(({ entry }) => copy(entry));
  }

  async deleteEntry(id: string, namespace: string): Promise<void> {
    this.namespaces.get(namespace)?.delete(id);
  }

  async clearNamespace(namespace: string): Promise<void> {
    this.namespaces.delete(namespace);
  }
}
