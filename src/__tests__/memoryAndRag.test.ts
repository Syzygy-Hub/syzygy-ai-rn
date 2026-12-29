import { createSyzygyTimestamp } from 'syzygy-foundation-rn';
import { InMemoryMemoryManager, InMemoryRAGProvider } from '..';
import type { MemoryEntry } from '..';

const entry = (id: string, content: string, time = 1): MemoryEntry => ({
  id,
  content,
  type: 'note',
  timestamp: createSyzygyTimestamp(time),
});

const ids = (list: { id?: string }[]) => list.map((item) => item.id);

describe('InMemoryMemoryManager', () => {
  async function filled() {
    const memory = new InMemoryMemoryManager();
    await memory.add(entry('a', 'Blue sky', 1));
    await memory.add(entry('b', 'blue BLUE sea', 3));
    await memory.add(entry('c', 'green sea', 2));
    await memory.add(entry('d', 'blue sea2', 3));
    return memory;
  }

  it('orders by different words, then newest, then latest added', async () => {
    const memory = await filled();
    expect(ids(await memory.retrieve('Blue, sea!', 10))).toEqual(['b', 'd', 'c', 'a']);
    expect(ids(await memory.retrieve('green sea', 1))).toEqual(['c']);
    expect(await memory.retrieve('red', 10)).toEqual([]);
  });

  it('returns newest first for an empty query and nothing for a limit of 0', async () => {
    const memory = await filled();
    for (const query of ['', '  ', ' !! ']) {
      expect(ids(await memory.retrieve(query, 10))).toEqual(['d', 'b', 'c', 'a']);
    }
    expect(await memory.retrieve('', 0)).toEqual([]);
    expect(await memory.retrieve('blue', -1)).toEqual([]);
  });

  it('replaces by id, keeps namespaces apart, deletes and clears', async () => {
    const memory = await filled();
    await memory.addToNamespace(entry('a', 'other'), 'work');
    await memory.add(entry('a', 'red', 9));
    expect((await memory.retrieveFromNamespace('', 'default')).map((e) => e.content)).toContain(
      'red',
    );
    expect(await memory.retrieve('', 10)).toHaveLength(4);
    await memory.deleteEntry('a', 'default');
    expect(await memory.retrieve('red', 10)).toEqual([]);
    await memory.clear();
    expect(await memory.retrieve('', 10)).toEqual([]);
    expect(await memory.retrieveFromNamespace('', 'work')).toHaveLength(1);
    await memory.clearNamespace('work');
    expect(await memory.retrieveFromNamespace('', 'work')).toEqual([]);
  });

  it('matches words in other scripts', async () => {
    const memory = new InMemoryMemoryManager();
    await memory.add(entry('a', 'नमस्ते दुनिया café'));
    expect(ids(await memory.retrieve('CAFÉ दुनिया', 5))).toEqual(['a']);
  });
});

describe('InMemoryRAGProvider', () => {
  async function filled() {
    const rag = new InMemoryRAGProvider();
    await rag.add({ id: 'a', text: 'reset your password', metadata: { area: 'auth' } });
    await rag.add({ id: 'b', text: 'password', metadata: { area: 'help' } });
    await rag.add({ id: 'c', text: 'reset the password now', metadata: { area: 'auth' } });
    await rag.add({ id: 'd', text: 'weather' });
    return rag;
  }

  it('scores by the share of query words, keeping the order added when equal', async () => {
    const result = await (await filled()).retrieve('Reset password');
    expect(result.map((c) => [c.id, c.score])).toEqual([
      ['a', 1],
      ['c', 1],
      ['b', 0.5],
    ]);
  });

  it('applies the threshold, metadata and max results', async () => {
    const rag = await filled();
    expect(ids(await rag.retrieve('reset password', { scoreThreshold: 0.6 }))).toEqual(['a', 'c']);
    expect(ids(await rag.retrieve('password', { metadata: { area: 'help' } }))).toEqual(['b']);
    expect(ids(await rag.retrieve('password', { maxResults: 1 }))).toEqual(['a']);
    expect(await rag.retrieve('')).toEqual([]);
    expect(await rag.retrieve(' !! ')).toEqual([]);
  });

  it('replaces by id', async () => {
    const rag = await filled();
    await rag.add({ id: 'd', text: 'password' });
    expect(await rag.retrieve('weather')).toEqual([]);
  });
});

it('moves a RAG document added again to the end', async () => {
  const rag = new InMemoryRAGProvider();
  await rag.add({ id: 'a', text: 'cat' });
  await rag.add({ id: 'b', text: 'cat' });
  await rag.add({ id: 'a', text: 'cat' });
  expect((await rag.retrieve('cat')).map((chunk) => chunk.id)).toEqual(['b', 'a']);
});

it('returns everything from a namespace without a limit', async () => {
  const memory = new InMemoryMemoryManager();
  for (let i = 0; i < 30; i++) {
    await memory.addToNamespace(
      { id: `${i}`, content: 'cat', type: 'note', timestamp: createSyzygyTimestamp(i) },
      'n',
    );
  }
  expect(await memory.retrieveFromNamespace('cat', 'n')).toHaveLength(30);
});
