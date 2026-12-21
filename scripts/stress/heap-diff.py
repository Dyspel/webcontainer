import json, sys, collections
def load(p):
    d = json.load(open(p)); m = d['snapshot']['meta']; f = m['node_fields']; n = len(f)
    ti, ni, si = f.index('type'), f.index('name'), f.index('self_size')
    types = m['node_types'][0]; strs = d['strings']; nodes = d['nodes']
    cnt = collections.Counter(); size = collections.Counter()
    for i in range(0, len(nodes), n):
        t = types[nodes[i + ti]]
        key = t + ':' + (strs[nodes[i + ni]][:70] if t in ('object', 'closure', 'native', 'hidden', 'array', 'code') else '')
        cnt[key] += 1; size[key] += nodes[i + si]
    return cnt, size
c1, s1 = load(sys.argv[1]); c2, s2 = load(sys.argv[2])
rows = sorted(((s2[k] - s1.get(k, 0), c2[k] - c1.get(k, 0), k) for k in c2), reverse=True)[:30]
for ds, dc, k in rows: print(f'{ds/1024:9.0f} KB {dc:8d} objs  {k}')
