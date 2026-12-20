//! A persistent (structurally shared) map from `u64` keys to values.
//!
//! This is a hash array mapped trie keyed directly on the key's bits, five
//! bits per level, lowest bits first. Inode ids are handed out in sequence,
//! so the low bits are already evenly spread and no hashing is needed. A
//! trie over 64-bit keys is at most 13 levels deep; with N entries it is
//! about log32(N) deep (3 levels for 30 000 inodes).
//!
//! Nodes are reference counted. Cloning a map is O(1): both copies share
//! every node. A write copies only the nodes on the path from the root to
//! the entry it touches (`Rc::make_mut`), so after a clone the two maps
//! share everything but the paths written since. That is what makes a VFS
//! snapshot cost O(1) to take and O(changes) in memory to keep.
//!
//! `diff` walks two maps together and skips every subtree the two share
//! (`Rc::ptr_eq`), so comparing a map with an old clone of itself costs
//! O(changes x depth), not O(N).

use std::rc::Rc;

const BITS: u32 = 5;
const MASK: u64 = (1 << BITS) - 1;

enum Slot<V> {
    Leaf(u64, V),
    Branch(Rc<Node<V>>),
}

impl<V: Clone> Clone for Slot<V> {
    fn clone(&self) -> Self {
        match self {
            Slot::Leaf(k, v) => Slot::Leaf(*k, v.clone()),
            Slot::Branch(n) => Slot::Branch(Rc::clone(n)),
        }
    }
}

struct Node<V> {
    bitmap: u32,
    slots: Vec<Slot<V>>,
}

impl<V: Clone> Clone for Node<V> {
    fn clone(&self) -> Self {
        Node {
            bitmap: self.bitmap,
            slots: self.slots.clone(),
        }
    }
}

impl<V> Node<V> {
    fn empty() -> Self {
        Node {
            bitmap: 0,
            slots: Vec::new(),
        }
    }
}

#[inline]
fn index(key: u64, shift: u32) -> u32 {
    if shift >= 64 {
        0
    } else {
        ((key >> shift) & MASK) as u32
    }
}

#[inline]
fn position(bitmap: u32, idx: u32) -> usize {
    (bitmap & ((1u32 << idx) - 1)).count_ones() as usize
}

/// The persistent map. `Clone` is O(1) and shares all structure.
pub struct PMap<V> {
    root: Rc<Node<V>>,
    len: usize,
}

impl<V> Clone for PMap<V> {
    fn clone(&self) -> Self {
        PMap {
            root: Rc::clone(&self.root),
            len: self.len,
        }
    }
}

impl<V: Clone> Default for PMap<V> {
    fn default() -> Self {
        Self::new()
    }
}

impl<V: Clone> PMap<V> {
    pub fn new() -> Self {
        PMap {
            root: Rc::new(Node::empty()),
            len: 0,
        }
    }

    pub fn len(&self) -> usize {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// True when both maps are the same version (share their root).
    pub fn ptr_eq(&self, other: &Self) -> bool {
        Rc::ptr_eq(&self.root, &other.root)
    }

    pub fn get(&self, key: u64) -> Option<&V> {
        let mut node: &Node<V> = &self.root;
        let mut shift = 0;
        loop {
            let idx = index(key, shift);
            let bit = 1u32 << idx;
            if node.bitmap & bit == 0 {
                return None;
            }
            match &node.slots[position(node.bitmap, idx)] {
                Slot::Leaf(k, v) => return if *k == key { Some(v) } else { None },
                Slot::Branch(child) => {
                    node = child;
                    shift += BITS;
                }
            }
        }
    }

    pub fn contains_key(&self, key: u64) -> bool {
        self.get(key).is_some()
    }

    /// Mutable access. Copies the nodes on the path to `key` that another
    /// version still shares; nothing is copied when the key is absent.
    pub fn get_mut(&mut self, key: u64) -> Option<&mut V> {
        if !self.contains_key(key) {
            return None;
        }
        get_mut_in(&mut self.root, key, 0)
    }

    /// Insert or replace. Returns the previous value.
    pub fn insert(&mut self, key: u64, value: V) -> Option<V> {
        let old = insert_in(&mut self.root, key, value, 0);
        if old.is_none() {
            self.len += 1;
        }
        old
    }

    pub fn remove(&mut self, key: u64) -> Option<V> {
        if !self.contains_key(key) {
            return None;
        }
        let old = remove_in(&mut self.root, key, 0);
        if old.is_some() {
            self.len -= 1;
        }
        old
    }

    pub fn iter(&self) -> Iter<'_, V> {
        Iter {
            stack: vec![(&*self.root, 0)],
        }
    }

    pub fn values(&self) -> impl Iterator<Item = &V> {
        self.iter().map(|(_, v)| v)
    }

    /// Report every key whose entry differs between `self` (old) and
    /// `other` (new): `f(key, old, new)`, `None` meaning absent on that
    /// side. Entries the two hold equal by `eq` are skipped, and so is
    /// every subtree the two maps share, without being visited.
    pub fn diff<E, F>(&self, other: &Self, eq: E, mut f: F)
    where
        E: Fn(&V, &V) -> bool,
        F: FnMut(u64, Option<&V>, Option<&V>),
    {
        diff_nodes(&self.root, &other.root, &eq, &mut f);
    }
}

fn get_mut_in<V: Clone>(node: &mut Rc<Node<V>>, key: u64, shift: u32) -> Option<&mut V> {
    let n = Rc::make_mut(node);
    let idx = index(key, shift);
    if n.bitmap & (1u32 << idx) == 0 {
        return None;
    }
    let pos = position(n.bitmap, idx);
    match &mut n.slots[pos] {
        Slot::Leaf(k, v) => {
            if *k == key {
                Some(v)
            } else {
                None
            }
        }
        Slot::Branch(child) => get_mut_in(child, key, shift + BITS),
    }
}

fn insert_in<V: Clone>(node: &mut Rc<Node<V>>, key: u64, value: V, shift: u32) -> Option<V> {
    let n = Rc::make_mut(node);
    let idx = index(key, shift);
    let bit = 1u32 << idx;
    let pos = position(n.bitmap, idx);
    if n.bitmap & bit == 0 {
        n.slots.insert(pos, Slot::Leaf(key, value));
        n.bitmap |= bit;
        return None;
    }
    if let Slot::Branch(child) = &mut n.slots[pos] {
        return insert_in(child, key, value, shift + BITS);
    }
    if let Slot::Leaf(k, v) = &mut n.slots[pos] {
        if *k == key {
            return Some(std::mem::replace(v, value));
        }
    }
    // Two keys share this slot: push both one level down.
    let mut child = Rc::new(Node::empty());
    if let Slot::Leaf(old_key, old_value) =
        std::mem::replace(&mut n.slots[pos], Slot::Branch(Rc::new(Node::empty())))
    {
        insert_in(&mut child, old_key, old_value, shift + BITS);
    }
    insert_in(&mut child, key, value, shift + BITS);
    n.slots[pos] = Slot::Branch(child);
    None
}

fn remove_in<V: Clone>(node: &mut Rc<Node<V>>, key: u64, shift: u32) -> Option<V> {
    let n = Rc::make_mut(node);
    let idx = index(key, shift);
    let bit = 1u32 << idx;
    if n.bitmap & bit == 0 {
        return None;
    }
    let pos = position(n.bitmap, idx);
    if let Slot::Leaf(k, _) = &n.slots[pos] {
        if *k != key {
            return None;
        }
        n.bitmap &= !bit;
        return match n.slots.remove(pos) {
            Slot::Leaf(_, v) => Some(v),
            Slot::Branch(_) => None,
        };
    }
    let Slot::Branch(child) = &mut n.slots[pos] else {
        return None;
    };
    let removed = remove_in(child, key, shift + BITS);
    // A branch left holding nothing goes; one left holding a single leaf is
    // replaced by that leaf, keeping the trie shallow.
    let collapse = match child.slots.as_slice() {
        [] => Some(None),
        [Slot::Leaf(k, v)] => Some(Some((*k, v.clone()))),
        _ => None,
    };
    match collapse {
        Some(None) => {
            n.slots.remove(pos);
            n.bitmap &= !bit;
        }
        Some(Some((k, v))) => n.slots[pos] = Slot::Leaf(k, v),
        None => {}
    }
    removed
}

fn for_each_leaf<'a, V>(slot: &'a Slot<V>, f: &mut dyn FnMut(u64, &'a V)) {
    match slot {
        Slot::Leaf(k, v) => f(*k, v),
        Slot::Branch(n) => {
            for s in &n.slots {
                for_each_leaf(s, f);
            }
        }
    }
}

fn diff_nodes<V, E, F>(a: &Rc<Node<V>>, b: &Rc<Node<V>>, eq: &E, f: &mut F)
where
    E: Fn(&V, &V) -> bool,
    F: FnMut(u64, Option<&V>, Option<&V>),
{
    if Rc::ptr_eq(a, b) {
        return;
    }
    for idx in 0..32u32 {
        let bit = 1u32 << idx;
        let sa = (a.bitmap & bit != 0).then(|| &a.slots[position(a.bitmap, idx)]);
        let sb = (b.bitmap & bit != 0).then(|| &b.slots[position(b.bitmap, idx)]);
        match (sa, sb) {
            (None, None) => {}
            (Some(s), None) => for_each_leaf(s, &mut |k, v| f(k, Some(v), None)),
            (None, Some(s)) => for_each_leaf(s, &mut |k, v| f(k, None, Some(v))),
            (Some(Slot::Branch(na)), Some(Slot::Branch(nb))) => diff_nodes(na, nb, eq, f),
            (Some(Slot::Leaf(ka, va)), Some(Slot::Leaf(kb, vb))) => {
                if ka == kb {
                    if !eq(va, vb) {
                        f(*ka, Some(va), Some(vb));
                    }
                } else {
                    f(*ka, Some(va), None);
                    f(*kb, None, Some(vb));
                }
            }
            (Some(sa), Some(sb)) => {
                // A leaf on one side, a branch on the other: the subtree
                // is small (it split or collapsed around this leaf), so
                // compare it entry by entry.
                let mut old: Vec<(u64, &V)> = Vec::new();
                for_each_leaf(sa, &mut |k, v| old.push((k, v)));
                let mut new: Vec<(u64, &V)> = Vec::new();
                for_each_leaf(sb, &mut |k, v| new.push((k, v)));
                for &(k, va) in &old {
                    match new.iter().find(|(kb, _)| *kb == k) {
                        Some(&(_, vb)) => {
                            if !eq(va, vb) {
                                f(k, Some(va), Some(vb));
                            }
                        }
                        None => f(k, Some(va), None),
                    }
                }
                for &(k, vb) in &new {
                    if !old.iter().any(|(ka, _)| *ka == k) {
                        f(k, None, Some(vb));
                    }
                }
            }
        }
    }
}

pub struct Iter<'a, V> {
    stack: Vec<(&'a Node<V>, usize)>,
}

impl<'a, V> Iterator for Iter<'a, V> {
    type Item = (u64, &'a V);

    fn next(&mut self) -> Option<Self::Item> {
        loop {
            let (node, i) = self.stack.last_mut()?;
            let node: &'a Node<V> = node;
            if *i >= node.slots.len() {
                self.stack.pop();
                continue;
            }
            let slot = &node.slots[*i];
            *i += 1;
            match slot {
                Slot::Leaf(k, v) => return Some((*k, v)),
                Slot::Branch(child) => self.stack.push((child, 0)),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn rng(seed: &mut u64) -> u64 {
        *seed ^= *seed << 13;
        *seed ^= *seed >> 7;
        *seed ^= *seed << 17;
        *seed
    }

    #[test]
    fn insert_get_remove_match_a_hashmap() {
        let mut m: PMap<u64> = PMap::new();
        let mut reference: HashMap<u64, u64> = HashMap::new();
        let mut seed = 0x1234_5678_9abc_def0u64;
        for step in 0..20_000u64 {
            let r = rng(&mut seed);
            // Mostly small sequential-ish keys, like inode ids, plus some
            // wide ones that exercise the deep levels.
            let key = if r % 5 == 0 { r } else { r % 3000 };
            if r % 3 == 0 {
                assert_eq!(m.remove(key), reference.remove(&key), "remove {key}");
            } else {
                assert_eq!(
                    m.insert(key, step),
                    reference.insert(key, step),
                    "insert {key}"
                );
            }
            assert_eq!(m.len(), reference.len());
        }
        for (k, v) in &reference {
            assert_eq!(m.get(*k), Some(v));
        }
        let mut seen: Vec<(u64, u64)> = m.iter().map(|(k, v)| (k, *v)).collect();
        seen.sort();
        let mut want: Vec<(u64, u64)> = reference.into_iter().collect();
        want.sort();
        assert_eq!(seen, want);
    }

    #[test]
    fn clones_are_independent() {
        let mut a: PMap<u64> = PMap::new();
        for k in 0..1000 {
            a.insert(k, k);
        }
        let snap = a.clone();
        assert!(snap.ptr_eq(&a));
        a.insert(5, 500);
        a.remove(6);
        a.insert(5000, 1);
        *a.get_mut(7).unwrap() = 700;
        assert_eq!(snap.get(5), Some(&5));
        assert_eq!(snap.get(6), Some(&6));
        assert_eq!(snap.get(7), Some(&7));
        assert_eq!(snap.get(5000), None);
        assert_eq!(snap.len(), 1000);
        assert_eq!(a.get(5), Some(&500));
        assert_eq!(a.get(6), None);
        assert_eq!(a.get(7), Some(&700));
        assert_eq!(a.len(), 1000);
    }

    #[test]
    fn get_mut_on_a_missing_key_copies_nothing() {
        let mut a: PMap<u64> = PMap::new();
        for k in 0..100 {
            a.insert(k, k);
        }
        let snap = a.clone();
        assert!(a.get_mut(1_000_000).is_none());
        assert!(snap.ptr_eq(&a));
    }

    #[test]
    fn diff_reports_exactly_the_changes() {
        let mut a: PMap<u64> = PMap::new();
        for k in 0..5000 {
            a.insert(k, k);
        }
        let old = a.clone();
        a.insert(10, 11); // modified
        a.remove(20); // removed
        a.insert(9999, 1); // added
        a.insert(30, 30); // same value: not a change
        let mut got = Vec::new();
        old.diff(
            &a,
            |x, y| x == y,
            |k, o, n| got.push((k, o.copied(), n.copied())),
        );
        got.sort();
        assert_eq!(
            got,
            vec![
                (10, Some(10), Some(11)),
                (20, Some(20), None),
                (9999, None, Some(1))
            ]
        );
        let mut none = 0;
        a.diff(&a.clone(), |x, y| x == y, |_, _, _| none += 1);
        assert_eq!(none, 0);
    }

    #[test]
    fn diff_matches_a_brute_force_comparison() {
        let mut seed = 42u64;
        let mut a: PMap<u64> = PMap::new();
        for _ in 0..3000 {
            let r = rng(&mut seed);
            a.insert(r % 4000, r);
        }
        let old = a.clone();
        for _ in 0..500 {
            let r = rng(&mut seed);
            if r % 2 == 0 {
                a.remove(r % 4000);
            } else {
                a.insert(r % 4000 + (r % 7) * 1_000_000, r);
            }
        }
        let mut got = Vec::new();
        old.diff(
            &a,
            |x, y| x == y,
            |k, o, n| got.push((k, o.copied(), n.copied())),
        );
        got.sort();
        let mut want = Vec::new();
        let o: HashMap<u64, u64> = old.iter().map(|(k, v)| (k, *v)).collect();
        let n: HashMap<u64, u64> = a.iter().map(|(k, v)| (k, *v)).collect();
        for (k, v) in &o {
            match n.get(k) {
                Some(w) if w == v => {}
                other => want.push((*k, Some(*v), other.copied())),
            }
        }
        for (k, v) in &n {
            if !o.contains_key(k) {
                want.push((*k, None, Some(*v)));
            }
        }
        want.sort();
        assert_eq!(got, want);
    }
}
