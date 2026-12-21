import json, sys, collections
d = json.load(open(sys.argv[1])); target = sys.argv[2]; m = d['snapshot']['meta']
nf, ef = m['node_fields'], m['edge_fields']; NN, EN = len(nf), len(ef)
ntypes, etypes = m['node_types'][0], m['edge_types'][0]
ti, ni, eci = nf.index('type'), nf.index('name'), nf.index('edge_count')
eti, eni, eto = ef.index('type'), ef.index('name_or_index'), ef.index('to_node')
nodes, edges, strs = d['nodes'], d['edges'], d['strings']
count = len(nodes) // NN
rev = collections.defaultdict(list)
e = 0
for n in range(count):
    for _ in range(nodes[n * NN + eci]):
        et = etypes[edges[e + eti]]; to = edges[e + eto] // NN
        name = strs[edges[e + eni]] if et in ('property', 'internal', 'shortcut', 'context') else str(edges[e + eni])
        if et != 'weak': rev[to].append((n, et, name))
        e += EN
def label(n): return ntypes[nodes[n * NN + ti]] + ':' + strs[nodes[n * NN + ni]][:60]
targets = [n for n in range(count) if strs[nodes[n * NN + ni]] == target][:3]
for t in targets:
    # BFS backwards to node 0 (synthetic root)
    prev = {t: None}; q = collections.deque([t]); found = None
    while q:
        x = q.popleft()
        if x == 0: found = x; break
        for (p, et, name) in rev[x]:
            if p not in prev: prev[p] = (x, et, name); q.append(p)
    path = []; x = found
    while x is not None and prev.get(x):
        nxt, et, name = prev[x]; path.append(f'{label(x)} --{et}:{name}-->'); x = nxt
    path.append(label(t))
    print('\n'.join(path[:40])); print('=' * 60)
