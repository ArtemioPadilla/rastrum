/**
 * The observed-species tree of the Pokédex (#707, PokedexView.astro):
 * Kingdom → Species, each node with the observations under it.
 */

export type TreeNodeState = { name: string; rank: string; observed: number; total: number; children: TreeNodeState[] };

export type DexTreeRow = { scientific_name: string; kingdom: string | null; obs_count: number };

type NodeMap = Map<string, { observed: number; children: NodeMap; rank: string }>;

function toNode(name: string, data: { observed: number; children: NodeMap; rank: string }): TreeNodeState {
  const children = Array.from(data.children.entries()).map(([n, d]) => toNode(n, d));
  return { name, rank: data.rank, observed: data.observed, total: children.length || 1, children };
}

export function buildObservedTree(rows: DexTreeRow[]): TreeNodeState {
  const root: NodeMap = new Map();
  for (const r of rows) {
    // DexRow has no phylum…family, so the tree has two levels.
    const path: Array<{ rank: string; name: string }> = [];
    if (r.kingdom) path.push({ rank: 'Kingdom', name: r.kingdom });
    path.push({ rank: 'Species', name: r.scientific_name });
    let cur = root;
    for (const step of path) {
      if (!cur.has(step.name)) cur.set(step.name, { observed: 0, children: new Map(), rank: step.rank });
      const node = cur.get(step.name)!;
      node.observed += r.obs_count ?? 1;
      cur = node.children;
    }
  }
  const children = Array.from(root.entries()).map(([n, d]) => toNode(n, d));
  const totalObs = children.reduce((s, c) => s + c.observed, 0);
  return { name: 'root', rank: 'root', observed: totalObs, total: children.length, children };
}
