/* ꙋ temtie · core.js */
/// <reference path="./types.d.ts" />
/** @import { Mount, Capture, Commit, Discard, Reset, Amend } from 'temtie' */

import debug from './debug.js';

const PRIVATE = Symbol('temtie.private');
const VALUE = Symbol.for('temtie.value');
const UNSET = Symbol('temtie.unset');
const STAGED = Symbol('temtie.staged');
const ROOT = 'root';
const CYCLE_ERR = 'temtie/core: a target cannot be anchored beneath its descendant';

export const TEMPLATE_HOLE_TYPES = {
  CHILD: 'child',
  ATTR: 'attr',
  SPREAD: 'spread',
};
const HOLE = TEMPLATE_HOLE_TYPES;
const IDLE = 0, APPLY = 1, EFFECTS = 2;
const STAGING = new Set();

let PASS = 0;
let PHASE = IDLE;
let PLANNED = null;

const same = (a, b) => a === b || (a !== a && b !== b);
const carriesIdentity = (key) => key !== undefined && key !== null && key !== true && key !== false;
const ownsTarget = (ref) => ref.target?.owner === ref;
const isOwnedAnchored = (ref) => ownsTarget(ref) && !!ref.target.anchor;
const coerceChild = (value) => (value == null || value === false ? '' : String(value));

function assertCanStage(op) {
  if (PHASE === APPLY) throw new Error(`temtie/core: cannot ${op} while a commit is applying`);
}

function assertNotStaging(ref) {
  if (STAGING.has(ref)) throw new Error('temtie/core: cannot mutate a target while staging its own template');
}

function stageRefOf(inst, via) {
  assertCanStage(`${via}()`);
  const ref = refOf(inst, via);
  assertNotStaging(ref);
  return ref;
}

/** @type {Mount} */
export function mount(container, builders) {
  if (!container) throw new Error(`temtie/core: expected container, got ${String(container)}`);
  const names = builders && typeof builders === 'object' && typeof builders.compile !== 'function'
    ? Object.keys(builders) : [];
  if (!names.length) throw new Error('temtie/core: mount() requires builders, e.g. mount(el, { html })');

  const proto = {};
  for (const name of names) {
    const builder = builders[name];
    if (typeof builder?.compile !== 'function')
      throw new TypeError(`temtie/core: builder "${name}" must have compile(strings)`);
    proto[name] = makeChannel(builder);
  }

  // a mounted root is a regular target seated in a uniform container host
  const host = { dest: DEST[ROOT], node: container, marker: null, builder: null, occupant: null };
  const target = makeTarget(proto);
  const ref = makeRef(target);
  target.owner = ref;
  target.anchor = host;
  host.occupant = target.occ;

  debug.enabled && debug.emit({ type: 'mount', target, container, builders: names });
  return ref.inst;
}

/** @type {Capture} */
export function capture() {
  return makeRef(null).inst;
}

/** @type {Commit} */
export function commit(inst) {
  if (PHASE === APPLY || STAGING.size)
    throw new Error('temtie/core: cannot call commit() while staging or applying');
  if (PHASE === EFFECTS)
    throw new Error('temtie/core: cannot call commit() while effects are running');
  const rootRef = refOf(inst, 'commit');
  const ev = debug.enabled && debug.emit({
    type: 'commit', target: rootRef.target, pass: rootRef.draft?.pass ?? 0,
    stack: debug.stacks ? new Error('commit') : undefined,
  });

  withCause(ev, () => {
    const plan = planCommit(rootRef);
    const applied = { leaving: new Set(), releases: [], commits: [] };
    const errors = [];

    PHASE = APPLY;
    PLANNED = plan.byRef;
    try {
      for (const node of plan.steps) {
        if (node[STAGED]) {
          const owner = plan.byRef.get(node.ref);
          if (owner.applied) applied.commits.push({ claim: node.claim, next: node.next, node: owner });
          continue;
        }
        if (node.parentNode && !node.parentNode.applied) continue;
        try {
          applyOne(node, plan.byRef, plan.liveTargets, applied);
          node.applied = true;
        } catch (error) {
          errors.push(error);
          if (node.parentNode && !node.target.anchor && node.target.parent)
            setParent(node.target, node.parentNode.target);
          if (node.linked && node.children) for (const child of node.children)
            if (!child.target.anchor && child.target.parent) setParent(child.target, node.target);
        }
      }
      disposeBodies(applied, plan.liveTargets);
      PLANNED = null;
      for (let i = plan.steps.length - 1; i >= 0; i--) {
        const node = plan.steps[i];
        if (!node[STAGED])
          node.complete = node.applied && (!node.children || node.children.every(child => child.complete));
      }
      for (const { claim, next, node } of applied.commits)
        if (node.complete && claim.alive) claim.staged = next;

      PHASE = EFFECTS;
      for (const claim of applied.releases) {
        const current = claim.committed;
        claim.staged = claim.committed = UNSET;
        debug.enabled && debug.emit({ type: 'end', binding: claim.binding, occupant: claim });
        if (claim.spec.release && current !== UNSET)
          tryStep(errors, () => claim.spec.release(handleOf(claim), current));
      }
      for (const { claim, next, node } of applied.commits) {
        if (!node.complete || !claim.alive) continue;
        const prev = claim.committed === UNSET ? undefined : claim.committed;
        tryStep(errors, () => {
          claim.spec.commit?.(handleOf(claim), prev, next);
          claim.committed = next;
        });
      }
      if (!errors.length) debug.enabled && ev && debug.emit({ type: 'settled', target: rootRef.target });
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'temtie/core: multiple errors during cleanup');
    } finally {
      PLANNED = null;
      PHASE = IDLE;
    }
  });
}

/** @type {Discard} */
export function discard(inst) {
  const ref = stageRefOf(inst, 'discard');
  if (!ref.draft) return;
  discardDraft(ref.draft);
  debug.enabled && debug.emit({ type: 'call', target: ref.target, pass: ++PASS, via: 'discard' });
}

/** @type {Reset} */
export function reset(inst) {
  const ref = stageRefOf(inst, 'reset');
  if (ref.target) beginDraft(ref, 'replace', 'reset');
}

/** @type {Amend} */
export function amend(inst) {
  const ref = stageRefOf(inst, 'amend');
  if (ref.target) beginDraft(ref, 'amend', 'amend');
}

function makeRef(target, spec = null) {
  const ref = { inst: Object.create(target ? target.proto : null), target, draft: null, owners: null, spec };
  Object.defineProperty(ref.inst, PRIVATE, { value: ref });
  return ref;
}

function makeTarget(proto, owner = null) {
  const target = {
    proto, owner, occ: null, anchor: null, parent: null, children: new Set(),
    committed: [], buckets: new Map(), rev: 0, dirty: false,
    retired: new Set(), vacated: new Set(),
  };
  target.occ = { kind: 'body', body: target };
  return target;
}

function refOf(inst, name) {
  const ref = inst?.[PRIVATE];
  if (!ref) throw new TypeError(`temtie/core: ${name}() expects a target from mount() or capture()`);
  return ref;
}

function setTarget(ref, target) {
  if (target) Object.setPrototypeOf(ref.inst, target.proto);
  else Reflect.setPrototypeOf(ref.inst, null); // Revocation cannot depend on an extensible instance.
  ref.target = target;
}

function setParent(target, parent) {
  if (target.parent !== parent) target.parent?.children.delete(target);
  target.parent = parent;
  parent?.children.add(target);
}

function detachRef(ref) {
  if (!ref.target || isOwnedAnchored(ref)) return;
  if (ownsTarget(ref)) ref.target.owner = null;
  setTarget(ref, null);
}

const dropFrom = (set, key, self) => {
  if (set) for (const x of set) x[key]?.delete(self);
};

function findAnchoredOwner(ref) {
  if (!ref.owners?.size) return null;
  const seen = new Set([ref]);
  for (const cur of seen) if (cur.owners) for (const d of cur.owners) {
    const p = d.ref;
    if (isOwnedAnchored(p)) return p.target;
    seen.add(p);
  }
  return null;
}

function releaseOwner(ref) {
  const nextParent = !ref.spec && findAnchoredOwner(ref);
  if (nextParent) {
    if (ref.draft) {
      if (ref.target) preserveDraft(ref.target, ref.draft);
      ref.draft.scoped = true;
    }
    setTarget(ref, makeTarget(nextParent.proto, ref));
    return;
  }
  if (ref.draft) discardDraft(ref.draft);
  dropFrom(ref.owners, 'children', ref);
  ref.owners = null;
  setTarget(ref, null);
}

function linkChild(pending, childRef) {
  const draft = pending.draft;
  if (draft.children?.has(childRef)) return;
  (draft.children ??= new Set()).add(childRef);
  (childRef.owners ??= new Set()).add(draft);
  (pending.linked ??= []).push(childRef);
}

function discardDraft(rootDraft) {
  const dead = new Set([rootDraft]), refs = new Set([rootDraft.ref]);
  for (const draft of dead) {
    if (!draft.children) continue;
    for (const child of draft.children) {
      refs.add(child);
      if (child.draft) dead.add(child.draft);
    }
  }
  const keep = new Set();
  for (const ref of refs) {
    if (ref === rootDraft.ref) continue;
    if (PLANNED?.has(ref) || (isOwnedAnchored(ref) && ref.draft && !ref.draft.scoped)) {
      keep.add(ref);
      continue;
    }
    if (ref.owners) for (const parent of ref.owners) if (!dead.has(parent)) { keep.add(ref); break; }
  }
  // External owners and independent anchored drafts retain reachable work, not the explicitly discarded pass.
  for (const ref of keep) {
    const draft = ref.draft;
    if (!draft || draft === rootDraft || !dead.delete(draft)) continue;
    if (draft.children) for (const child of draft.children) keep.add(child);
  }
  for (const d of dead) {
    if (d.ref.draft === d) d.ref.draft = null;
    dropFrom(d.children, 'owners', d);
    d.children = null;
  }
  for (const ref of refs) if (!PLANNED?.has(ref) && !ref.owners?.size && !ref.draft) detachRef(ref);
}

function makeDraft(ref, mode, target = ref.target, tentative = target.owner !== ref) {
  return {
    ref, target, mode, pass: ++PASS,
    base: target.committed, baseRev: target.rev,
    scoped: !isOwnedAnchored(ref) || !!ref.owners?.size,
    tentative, matched: 0, list: null, edits: null,
    used: null, created: null,
    children: null, calls: tentative ? [] : null,
  };
}

function beginDraft(ref, mode, via) {
  const prev = ref.draft;
  const draft = ref.draft = makeDraft(ref, mode);
  if (prev) discardDraft(prev);
  debug.enabled && debug.emit({ type: 'call', target: ref.target, pass: draft.pass, via });
  return draft;
}

const SITES = new WeakMap(); // builder → strings → { template }

function compile(builder, strings, target, pass) {
  let cache = SITES.get(builder);
  if (!cache) SITES.set(builder, cache = new WeakMap());
  const cached = cache.get(strings);
  if (cached) return cached;

  const ev = debug.enabled && debug.emit({
    type: 'compile', builder, target, pass,
    site: strings, html: strings.join('${...}').slice(0, 100),
  });
  const template = builder.compile(strings);
  if (typeof template?.instantiate !== 'function' || !Array.isArray(template.holes))
    throw new TypeError('temtie/core: builder.compile() must return a template { instantiate, holes, keySlot }');
  template.builder ??= builder;
  template.keySlot ??= -1;
  const site = { template };
  cache.set(strings, site);
  ev && debug.emit({ type: 'compiled', cause: ev.seq, template });
  return site;
}

function recordSegment(target, draft, site, keyed, key, prepare) {
  const cursor = draft.used?.get(site) ?? { index: 0, keys: null };
  if (keyed && cursor.keys?.has(key)) throw new Error('temtie/core: duplicate key in one pass');
  const slotKey = keyed ? key : cursor.index;
  const previous = target.buckets.get(site)?.[+keyed].get(slotKey);
  const seg = previous ?? makeSegment(site, keyed, slotKey);
  const edits = prepare(seg, !previous);

  // Publication runs no callbacks or medium operations.
  (draft.used ??= new Map()).set(site, cursor);
  if (keyed) (cursor.keys ??= new Set()).add(key);
  else cursor.index++;
  if (!previous) (draft.created ??= []).push(seg);
  appendSegment(draft, seg);
  if (edits) {
    if (!draft.edits) draft.edits = edits;
    else for (const [binding, entry] of edits) draft.edits.set(binding, entry);
  }
  if (draft.calls) draft.calls.push(seg);
}

function appendSegment(draft, seg) {
  if (draft.mode === 'amend') return;
  if (draft.list === null && draft.matched < draft.base.length && draft.base[draft.matched] === seg) {
    draft.matched++;
  } else {
    (draft.list ??= draft.base.slice(0, draft.matched)).push(seg);
  }
}

function makeChannel(builder) {
  return function channel(strings, ...values) {
    assertCanStage('stage templates');
    const ref = this[PRIVATE];
    assertNotStaging(ref);
    const target = ref.target;
    if (!target) throw new Error('temtie/core: cannot stage into a detached capture');
    const previous = ref.draft, draft = previous ?? makeDraft(ref, 'replace');
    const pending = { draft, linked: null, claims: null, attached: null };
    let accepted = false;
    STAGING.add(ref);
    try {
      if (!previous) debug.enabled && debug.emit({ type: 'call', target, pass: draft.pass, via: 'render' });
      const site = compile(builder, strings, target, draft.pass), template = site.template,
        key = template.keySlot >= 0 ? values[template.keySlot] : undefined;
      recordSegment(target, draft, site, carriesIdentity(key), key, (seg, fresh) => {
        const ev = debug.enabled && debug.emit({
          type: 'stage', target, pass: draft.pass, segment: seg, template, fresh,
          key, stack: debug.stacks ? new Error('stage') : undefined,
        });
        const edits = withCause(ev, () => resolveSegment(target, pending, seg, values));
        if (ref.target !== target || ref.draft !== previous)
          throw new Error('temtie/core: the recording target was abandoned while staging');
        return edits;
      });
      ref.draft = draft;
      accepted = true;
    } finally {
      STAGING.delete(ref);
      if (!accepted) {
        // Abandon only this construction, not successful calls on existing targets.
        if (pending.linked) for (const child of pending.linked) {
          draft.children?.delete(child);
          child.owners?.delete(draft);
          if (isOwnedAnchored(child) && !child.owners?.size && child.draft) child.draft.scoped = false;
        }
        if (pending.claims) for (const claim of pending.claims) {
          if (claim.draft) discardDraft(claim.draft);
          detachRef(claim);
        }
        if (pending.attached) for (const child of pending.attached)
          if (!child.owners?.size && !child.draft) detachRef(child);
      }
    }
  };
}

function makeSegment(site, keyed, key) {
  const template = site.template,
    builder = template.builder,
    { content, start, end, nodes } = template.instantiate(),
    seg = {
      site, template, builder, keyed, key,
      start, end, bindings: null, parked: content,
      keepPass: 0, oldIndex: -1,
    };
  seg.bindings = template.holes.map((hole, index) => {
    const dest = DEST[hole.type];
    return {
      dest, seg, slot: hole.slot, builder,
      marker: dest.kind === HOLE.CHILD ? nodes[index] : null,
      node: dest.kind === HOLE.CHILD ? null : nodes[index],
      prop: hole.prop, container: null, occupant: null,
      bag: dest.kind === HOLE.SPREAD ? Object.create(null) : null,
    };
  });
  return seg;
}

function writeSpread(binding, next) {
  const bag = binding.bag;
  for (const name of Object.keys(bag))
    if (!(name in next)) {
      bag[name] = UNSET;
      binding.builder.unsetProp(binding.node, name);
      delete bag[name];
    }
  for (const name of Object.keys(next))
    if (!same(bag[name], next[name])) {
      bag[name] = UNSET;
      binding.builder.setProp(binding.node, name, next[name]);
      bag[name] = next[name];
    }
}

function writeHole(binding, value) {
  debug.enabled && debug.emit({ type: 'write', binding, value });
  binding.dest.write(binding, value);
}

const DEST = {
  [ROOT]: {
    kind: ROOT,
    container: (host) => host.node,
    after(host, builder) {
      if (!host.marker || builder.parent(host.marker) !== host.node) {
        const marker = builder.createMarker();
        builder.insert(host.node, marker, null);
        host.marker = marker;
        host.builder = builder;
      }
      return host.marker;
    },
    vacate(host) {
      if (host.marker && host.builder.parent(host.marker)) host.builder.remove(host.marker, host.marker);
      host.marker = null;
    },
  },
  [HOLE.CHILD]: {
    kind: HOLE.CHILD,
    container: (binding) => binding.builder.parent(binding.marker),
    after: (binding) => binding.marker,
    write: (binding, value) => binding.builder.setChild(binding.marker, value),
    clear: (binding) => binding.builder.setChild(binding.marker, ''),
  },
  [HOLE.ATTR]: {
    kind: HOLE.ATTR,
    container: (binding) => binding.container ??= binding.builder.createRoot(),
    after(binding) {
      const builder = binding.builder, container = binding.dest.container(binding);
      const head = binding.head ??= builder.createMarker();
      if (builder.parent(head) !== container) builder.insert(container, head);
      return head;
    },
    write: (binding, value) => binding.builder.setProp(binding.node, binding.prop, value),
    clear: (binding) => binding.builder.unsetProp(binding.node, binding.prop),
    deliver: (binding) => binding.builder.setProp(binding.node, binding.prop, binding.dest.container(binding)),
    vacate(binding, nextKind = null) {
      if (!binding.container) return;
      if (binding.head && binding.builder.parent(binding.head)) binding.builder.remove(binding.head, binding.head);
      binding.head = null;
      if (nextKind !== 'plain') binding.dest.clear(binding);
      binding.container = null;
    },
  },
  [HOLE.SPREAD]: {
    kind: HOLE.SPREAD,
    write: (binding, value) => writeSpread(binding, value == null ? {} : Object(value)),
  },
};

function resolveSegment(target, pending, seg, values) {
  let edits = null;
  const setSlot = (binding, entry) => (edits ??= new Map()).set(binding, entry);

  for (const binding of seg.bindings) {
    const raw = values[binding.slot];
    if (raw !== null && (typeof raw === 'object' || typeof raw === 'function')) {
      const spec = raw[VALUE];
      if (spec !== undefined) {
        setSlot(binding, resolveClaim(target, pending, binding, spec, raw));
        continue;
      }
      const child = raw[PRIVATE];
      if (child) {
        setSlot(binding, resolveBody(target, pending, binding, child));
        continue;
      }
    }
    const val = binding.dest.kind === HOLE.CHILD ? coerceChild(raw) : raw;
    const occ = binding.occupant;
    if (!pending.draft.tentative && occ?.kind === 'plain' && same(occ.prev, val)) continue;
    setSlot(binding, val);
  }
  return edits;
}

function resolveBody(parentTarget, pending, binding, childRef) {
  if (!binding.dest.container)
    throw new Error('temtie/core: a spread hole cannot host a target');
  if (childRef.spec)
    throw new Error('temtie/core: a contract target cannot be moved to another hole');

  if (!childRef.target) {
    const occ = binding.occupant;
    (pending.attached ??= []).push(childRef);
    setTarget(childRef, occ?.kind === 'body' ? occ.body : makeTarget(parentTarget.proto, childRef));
  }
  linkChild(pending, childRef);
  return { [STAGED]: true, ref: childRef };
}

function makeClaim(body, spec) {
  const claim = Object.assign(body ? makeRef(body, spec) : { inst: null, spec }, {
    kind: 'instance', staged: UNSET, committed: UNSET,
    body: null, alive: true, usedHole: false, handle: null, binding: null,
  });
  if (body && !body.owner) body.owner = claim;
  return claim;
}

function resolveClaim(parentTarget, pending, binding, spec, raw) {
  const draft = pending.draft;
  if ((typeof spec !== 'object' || spec === null) && typeof spec !== 'function')
    throw new TypeError('temtie/core: contract value requires a descriptor or function under Symbol.for("temtie.value")');
  if (!binding.dest.container)
    throw new Error('temtie/core: a spread hole cannot host a contract');

  const cur = binding.occupant,
    sameSpec = cur?.kind === 'instance' && cur.spec === spec && cur.alive,
    reused = !draft.tentative && sameSpec,
    stageFn = typeof spec === 'function' ? spec : spec.stage;

  let claim = cur, borrowed = null;
  if (!reused) {
    borrowed = stageFn && draft.tentative && sameSpec ? cur.body : null;
    claim = makeClaim(stageFn ? (borrowed ?? makeTarget(parentTarget.proto)) : null, spec);
    if (claim.inst) (pending.claims ??= []).push(claim);
  }
  if (stageFn) {
    linkChild(pending, claim);
    stageFn(claim.inst, reused && claim.staged !== UNSET ? claim.staged : undefined, raw);
    if (borrowed && !claim.draft) claim.draft = makeDraft(claim, 'replace');
  }
  return { [STAGED]: true, ref: stageFn ? claim : null, claim, next: raw };
}

function handleOf(claim) {
  if (claim.handle) return claim.handle;
  const binding = claim.binding, dest = binding.dest;
  const handle = {
    kind: dest.kind, builder: binding.builder, node: binding.node,
    marker: binding.marker, prop: binding.prop ?? null,
    target: claim.inst ?? null,
  };
  if (!claim.inst) {
    handle.set = (value) => {
      if (!claim.alive) return;
      assertCanStage('write through handle.set()');
      if (STAGING.size) throw new Error('temtie/core: cannot write through handle.set() while staging');
      claim.usedHole = true;
      writeHole(binding, dest.kind === HOLE.CHILD ? coerceChild(value) : value);
    };
  }
  return claim.handle = handle;
}

function markKeepSet(nextList) {
  let prevIdx = -1, segs = null;
  for (const seg of nextList) {
    if (seg.parked) continue;
    if (seg.oldIndex < prevIdx) { segs = nextList.filter(s => !s.parked); break; }
    prevIdx = seg.oldIndex;
  }
  if (!segs) return 0;
  const n = segs.length, mark = ++PASS, tails = [], prev = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    let lo = 0, hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (segs[tails[mid]].oldIndex < segs[i].oldIndex) lo = mid + 1;
      else hi = mid;
    }
    prev[i] = lo > 0 ? tails[lo - 1] : -1;
    tails[lo] = i;
  }
  for (let k = tails[tails.length - 1]; k >= 0; k = prev[k]) segs[k].keepPass = mark;
  return mark;
}

function tryStep(errors, fn) {
  try { fn(); }
  catch (error) { errors.push(error); }
}

function withCause(ev, run) {
  if (!ev) return run();
  const cause = debug.cause;
  debug.cause = ev.seq;
  try { return run(); }
  finally { debug.cause = cause; }
}

const nextListOf = (draft, committed) => (draft.mode === 'amend'
  ? (draft.created ? committed.concat(draft.created) : committed)
  : (draft.list ?? (draft.matched === committed.length ? committed : committed.slice(0, draft.matched))));

function noteLeaving(occ, applied) {
  if (occ.body) applied.leaving.add(occ.body);
  if (occ.kind === 'instance' && occ.alive) {
    occ.alive = false;
    applied.releases.push(occ);
  }
}

function preserveDraft(body, draft) {
  if (draft.calls) return;
  draft.calls = [...nextListOf(draft, body.committed)];
  draft.mode = 'replace';
  for (const seg of draft.calls) for (const b of seg.bindings) {
    const entry = draft.edits?.get(b), occ = b.occupant;
    if (occ?.kind === 'plain' && entry === undefined) (draft.edits ??= new Map()).set(b, occ.prev);
    else if (entry?.[STAGED] && entry.claim === occ) {
      const claim = makeClaim(entry.ref && makeTarget(body.proto), occ.spec);
      if (occ.draft) {
        if (occ.body) preserveDraft(occ.body, occ.draft);
        (claim.draft = occ.draft).ref = claim;
        occ.draft = null;
      }
      if (entry.ref) {
        draft.children?.delete(occ);
        (draft.children ??= new Set()).add(claim);
        occ.owners?.delete(draft);
        claim.owners = new Set([draft]);
        entry.ref = claim;
      }
      entry.claim = claim;
    }
  }
}

function disposeBodies(applied, liveTargets) {
  const dead = [];
  for (const body of applied.leaving) {
    if (liveTargets.has(body)) continue;
    dead.push(body);
    debug.enabled && debug.emit({ type: 'dispose', target: body });
    if (body.anchor?.occupant?.body === body) body.anchor.occupant = null;
    body.parent?.children.delete(body);
    body.anchor = body.parent = null;
  }
  for (const body of dead) {
    if (body.owner) releaseOwner(body.owner);
    body.owner = null;
    body.buckets.clear();
    body.children.clear();
  }
}

function retireBody(body, target, liveTargets, applied) {
  const bodies = [body];
  for (const body of bodies) {
    const owner = body.owner;
    if (owner?.draft && !owner.spec && findAnchoredOwner(owner)) preserveDraft(body, owner.draft);
    applied.leaving.add(body);
    for (const seg of body.committed) target.retired.add(seg);
    for (const seg of body.retired) target.retired.add(seg);
    for (const host of body.vacated) target.vacated.add(host);
    for (const child of body.children) {
      if (liveTargets.has(child)) setParent(child, target);
      else bodies.push(child);
    }
    body.committed = [];
    body.retired.clear();
    body.vacated.clear();
    body.children.clear();
    body.buckets.clear();
    body.rev++;
  }
}

function replayDraft(node, target, byRef) {
  const orig = node.draft;
  if (!orig?.calls) return;
  const draft = makeDraft(node.ref, orig.mode, target, false);
  draft.pass = orig.pass;
  for (const prev of orig.calls) {
    recordSegment(target, draft, prev.site, prev.keyed, prev.key, (seg) => {
      const edits = new Map();
      for (let i = 0; i < seg.bindings.length; i++) {
        const old = prev.bindings[i], binding = seg.bindings[i], entry = orig.edits?.get(old);
        edits.set(binding, entry);
        const child = entry?.[STAGED] && entry.ref && byRef.get(entry.ref);
        if (child?.entry && child.parentNode === node && child.anchor === old) child.anchor = binding;
      }
      return edits;
    });
  }
  node.draft = draft;
}

// Pass 1 (DOM-free, non-mutating on existing state): resolve winners, tentative replays, and cycles.
function planCommit(rootRef) {
  if (!isOwnedAnchored(rootRef))
    throw new Error('temtie/core: cannot commit an unanchored capture');
  const rootTarget = rootRef.target;

  const makeNode = (ref, anchor, parentNode, entry = null) => ({
    ref, target: null, anchor, parentNode, entry, draft: ref.draft, children: null,
  });

  const seeded = new Map(); // tentative ref → won target whose surviving children must join Pass 1A
  const blocked = new Set();

  plan: for (;;) {
    // Pass 1A: walk planned refs (last-hole-wins per ref) and record committed targets claimed by their owner.
    const rootNode = makeNode(rootRef, rootTarget.anchor, null);
    const byRef = new Map([[rootRef, rootNode]]);
    const queue = [rootNode];
    const reservedTargets = new Set(blocked);

    const attachRef = (ref, anchor, parentNode, entry) => {
      let childNode = byRef.get(ref);
      if (childNode) {
        if (!entry) return;
        for (let p = parentNode; p; p = p.parentNode)
          if (p === childNode) throw new Error(CYCLE_ERR);
        childNode.anchor = anchor;
        childNode.parentNode = parentNode;
        childNode.entry = entry;
        return;
      }
      childNode = makeNode(ref, anchor, parentNode, entry);
      byRef.set(ref, childNode);
      queue.push(childNode);
    };

    for (let i = 0; i < queue.length; i++) {
      const node = queue[i], { ref, draft } = node;
      const owned = ownsTarget(ref) ? ref.target : null;
      if (owned) reservedTargets.add(owned);
      const baseTarget = owned ?? seeded.get(ref);
      if (baseTarget?.children.size) {
        let keepMark = 0, overwritten = null;
        if (draft && draft.mode !== 'amend') {
          keepMark = ++PASS;
          for (const seg of nextListOf(draft, baseTarget.committed)) seg.keepPass = keepMark;
        } else if (draft?.calls && (draft.target !== baseTarget || draft.baseRev !== baseTarget.rev)) {
          // Resolve amended row addresses before their old children can influence Plan.
          overwritten = new Set();
          for (const prev of draft.calls) {
            const seg = baseTarget.buckets.get(prev.site)?.[+prev.keyed].get(prev.key);
            if (seg) overwritten.add(seg);
          }
        }
        for (const child of baseTarget.children) {
          if (!child.anchor || baseTarget.retired.has(child.anchor.seg)) continue;
          const edited = overwritten ? overwritten.has(child.anchor.seg) : draft?.edits?.has(child.anchor);
          if (!draft || ((draft.mode === 'amend' || child.anchor.seg.keepPass === keepMark) && !edited))
            attachRef(child.owner, child.anchor, node);
        }
      }
      if (draft?.edits) for (const [binding, entry] of draft.edits)
        if (entry?.[STAGED] && entry.ref) attachRef(entry.ref, binding, node, entry);
    }

    for (let k = 1; k < queue.length; k++)
      (queue[k].parentNode.children ??= []).push(queue[k]);

    // Pass 1B: top-down target resolution, tentative draft replay on mismatch, and ancestor cycle checks.
    const liveTargets = new Map(), ancestors = new Set();
    for (let t = rootTarget.parent; t; t = t.parent) ancestors.add(t);
    const steps = [], stack = [rootNode];
    while (stack.length) {
      const node = stack.pop();
      if (node.leave) {
        ancestors.delete(node.leave.target);
        if (node.leave.entry?.claim) steps.push(node.leave.entry);
        continue;
      }
      const { ref, anchor } = node;

      if (ownsTarget(ref)) {
        node.target = ref.target;
      } else {
        const occ = anchor.occupant;
        const occBody = (occ?.spec ?? null) === ref.spec ? occ?.body : null;
        const canWin = occBody && !reservedTargets.has(occBody);
        if (canWin && occBody.children.size && (!node.draft || node.draft.mode === 'amend') && seeded.get(ref) !== occBody) {
          seeded.set(ref, occBody);
          continue plan;
        }
        const parentTarget = node.parentNode?.target ?? rootTarget.parent;
        node.target = canWin ? occBody : makeTarget(parentTarget.proto);
        if (seeded.has(ref) && node.target !== seeded.get(ref)) {
          blocked.add(seeded.get(ref));
          seeded.delete(ref);
          continue plan;
        }
        if (canWin) reservedTargets.add(occBody);
      }
      if (node.draft && (node.draft.target !== node.target || node.draft.baseRev !== node.target.rev))
        replayDraft(node, node.target, byRef);

      if (node.entry && ancestors.has(node.target)) throw new Error(CYCLE_ERR);

      liveTargets.set(node.target, node);
      steps.push(node);
      if (node.children || node.entry?.claim) {
        ancestors.add(node.target);
        stack.push({ leave: node });
        if (node.children) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
      }
    }
    return { steps, byRef, liveTargets };
  }
}

function inPlace(anchor, seg, prevEnd) {
  const builder = seg.builder, after = prevEnd ?? anchor.dest.after?.(anchor, builder);
  return after
    ? builder.prev(seg.start) === after
    : builder.parent(seg.start) === anchor.dest.container(anchor);
}

function needsPlace(target, anchor) {
  if (target.anchor !== anchor) return true;
  let prevEnd = null;
  for (const seg of target.committed) {
    if (seg.parked || !inPlace(anchor, seg, prevEnd)) return true;
    if (!target.dirty) return false; // The rest of the chain was already checked.
    prevEnd = seg.end;
  }
  target.dirty = !!anchor.dest.deliver; // Receivers can consume nodes after this check.
  return false;
}

function parkSegs(target) {
  target.dirty = true;
  for (let i = target.committed.length - 1; i >= 0; i--) {
    const seg = target.committed[i];
    if (!seg.parked && seg.builder.parent(seg.start))
      seg.parked = seg.builder.extract(seg.start, seg.end);
  }
}

function evacuate(body, ownerTarget, liveTargets) {
  parkSegs(body);
  const destination = liveTargets.get(body).parentNode;
  const parent = destination?.linked ? destination.target : ownerTarget;
  if (body.anchor?.occupant?.body === body) body.anchor.occupant = null;
  // Keep cleanup ownership reachable until the destination can accept it.
  body.anchor = null;
  setParent(body, parent ?? null);
}

function evictSegs(target, liveTargets, applied) {
  for (const seg of target.retired) {
    for (const binding of seg.bindings) {
      const occ = binding.occupant;
      if (!occ) continue;
      if (occ.body && liveTargets.has(occ.body)) evacuate(occ.body, target, liveTargets);
      else if (occ.body) retireBody(occ.body, target, liveTargets, applied);
      noteLeaving(occ, applied);
      binding.occupant = null;
    }
  }
  const segs = [...target.retired];
  for (let i = segs.length - 1; i >= 0; i--) {
    const seg = segs[i];
    for (const binding of seg.bindings) binding.dest.vacate?.(binding);
    if (!seg.parked && seg.builder.parent(seg.start)) seg.builder.remove(seg.start, seg.end);
    seg.parked = null;
    target.retired.delete(seg);
  }
  for (const host of target.vacated) {
    if (!host.occupant || host.occupant.body === target) host.dest.vacate?.(host);
    target.vacated.delete(host);
  }
}

function placeChain(target, anchor, list) {
  target.dirty = true;
  let prevEnd = null;
  for (const seg of list) {
    if (seg.parked || !inPlace(anchor, seg, prevEnd)) {
      const builder = seg.builder,
        after = prevEnd ?? anchor.dest.after?.(anchor, builder),
        container = anchor.dest.container(anchor);
      if (!seg.parked) {
        debug.enabled && debug.assert(builder.parent(seg.start),
          'temtie/core: cannot place a segment whose nodes left the medium',
          { assert: 'detached-start', target, segment: seg, destination: container });
        seg.parked = builder.extract(seg.start, seg.end);
      }
      debug.enabled && debug.emit({ type: 'move', target, segment: seg, container, after });
      builder.insert(container, seg.parked, after);
      seg.parked = null;
    }
    prevEnd = seg.end;
  }
  target.dirty = false;
}

function deliver(target, anchor) {
  if (!anchor.dest.deliver) return;
  target.dirty = true; // The receiver may consume some or all of the fragment.
  if (!target.committed.length && anchor.head) {
    if (anchor.builder.parent(anchor.head)) anchor.builder.remove(anchor.head, anchor.head);
    anchor.head = null;
  }
  debug.enabled && debug.emit({ type: 'deliver', target, binding: anchor });
  anchor.dest.deliver(anchor);
}

function vacateBinding(binding, occ, nextKind, ownerTarget, liveTargets, applied, keepBody = null) {
  if (occ.kind === 'plain') {
    if (nextKind !== 'plain') {
      occ.prev = UNSET;
      binding.dest.clear(binding);
      binding.occupant = null;
    }
    return;
  }
  noteLeaving(occ, applied);
  if (occ.usedHole && nextKind !== 'plain') binding.dest.clear(binding);
  if (occ.body && occ.body !== keepBody) {
    if (liveTargets.has(occ.body)) evacuate(occ.body, ownerTarget, liveTargets);
    else {
      retireBody(occ.body, ownerTarget, liveTargets, applied);
      evictSegs(ownerTarget, liveTargets, applied);
    }
    binding.dest.vacate?.(binding, nextKind);
  }
  if (binding.occupant === occ) binding.occupant = null;
}

function setOccupant(binding, next, ownerTarget, liveTargets, applied) {
  const cur = binding.occupant;
  if (cur === next) return cur;
  if (cur) vacateBinding(binding, cur, next?.kind ?? null, ownerTarget, liveTargets, applied);
  binding.occupant = next;
  if (next?.kind === 'instance') next.binding = binding;
  debug.enabled && debug.emit({ type: 'claim', binding, occupant: next });
  return next;
}

function reconcileSegments(target, anchor, draft, liveTargets, applied) {
  const committed = target.committed, nextList = nextListOf(draft, committed);
  // Publish ownership before any fallible insertion or retirement.
  target.committed = nextList;
  target.rev++;
  if (draft.created) indexCreated(target, draft.created);
  if (nextList === committed || draft.mode === 'amend') return nextList !== committed;
  target.dirty = true;
  const mark = ++PASS;
  for (const seg of nextList) seg.keepPass = mark;
  let order = 0;
  for (const seg of committed) {
    if (seg.keepPass === mark) { seg.oldIndex = order++; continue; }
    debug.enabled && debug.emit({ type: 'drop', target, segment: seg });
    pruneSeg(target, seg);
    target.retired.add(seg);
  }
  evictSegs(target, liveTargets, applied);
  if (target.anchor === anchor) {
    const keepMark = markKeepSet(nextList);
    if (keepMark) {
      // extract non-LIS moved segments so inPlace() keeps the LIS untouched
      for (const seg of nextList)
        if (!seg.parked && seg.keepPass !== keepMark && seg.builder.parent(seg.start))
          seg.parked = seg.builder.extract(seg.start, seg.end);
    }
  }
  return true;
}

function indexCreated(target, created) {
  for (const seg of created) {
    let bucket = target.buckets.get(seg.site);
    if (!bucket) target.buckets.set(seg.site, bucket = [new Map(), new Map()]);
    bucket[+seg.keyed].set(seg.key, seg);
  }
}

function applyEdits(node, byRef, liveTargets, applied) {
  const ownerTarget = node.target;
  for (const [binding, entry] of node.draft.edits) {
    if (entry?.[STAGED]) {
      if (entry.ref) {
        const child = byRef.get(entry.ref);
        if (child.parentNode !== node || child.anchor !== binding)
          setOccupant(binding, null, ownerTarget, liveTargets, applied);
      } else {
        setOccupant(binding, entry.claim, ownerTarget, liveTargets, applied);
        applied.commits.push({ claim: entry.claim, next: entry.next, node });
      }
      continue;
    }
    const occ = binding.occupant?.kind === 'plain'
      ? binding.occupant
      : setOccupant(binding, { kind: 'plain', prev: UNSET }, ownerTarget, liveTargets, applied);
    if (same(occ.prev, entry)) continue;
    occ.prev = UNSET;
    writeHole(binding, entry);
    occ.prev = entry;
  }
}

function applyOne(node, byRef, liveTargets, applied) {
  const { ref, target, anchor, entry, draft } = node;
  const incoming = entry && (entry.claim ?? target.occ);
  const parent = node.parentNode ? node.parentNode.target : target.parent;

  if (incoming && anchor.occupant && anchor.occupant !== incoming)
    vacateBinding(anchor, anchor.occupant, incoming.kind, parent, liveTargets, applied, target);
  if (target.owner !== ref) {
    const prevOwner = target.owner;
    setTarget(ref, target);
    target.owner = ref;
    if (prevOwner) releaseOwner(prevOwner);
  }
  if (parent && target.proto !== parent.proto) {
    target.proto = parent.proto;
    setTarget(ref, target);
  }
  const host = target.anchor, stayed = host === anchor;
  if (!stayed && host) {
    if (host.occupant?.body === target) host.occupant = null;
    if (host.dest.vacate) target.vacated.add(host);
  }
  target.anchor = anchor;
  setParent(target, parent);
  if (incoming) {
    if (incoming.kind === 'instance') incoming.body = target;
    setOccupant(anchor, incoming, parent, liveTargets, applied);
  }
  node.linked = true;
  const consumed = ref.draft;
  if (consumed) {
    dropFrom(consumed.children, 'owners', consumed);
    consumed.children = null;
    ref.draft = null;
  }
  for (const child of target.children) if (!liveTargets.has(child) && (!child.anchor || target.retired.has(child.anchor.seg))) {
    retireBody(child, target, liveTargets, applied);
    target.children.delete(child);
  }
  if ((!stayed && host) || target.vacated.size) parkSegs(target);
  evictSegs(target, liveTargets, applied);
  const moving = !stayed || needsPlace(target, anchor);
  const ev = debug.enabled && (draft || moving) && debug.emit({
    type: draft ? 'flush' : 'place', target, pass: draft?.pass ?? 0,
  });
  withCause(ev, () => {
    const changed = draft && reconcileSegments(target, stayed ? anchor : null, draft, liveTargets, applied);
    if (changed || moving) placeChain(target, anchor, target.committed);
    if (!draft) {
      if (moving) deliver(target, anchor);
      return;
    }
    if (draft.edits) applyEdits(node, byRef, liveTargets, applied);
    deliver(target, anchor);
  });
}

function pruneSeg(target, seg) {
  const bucket = target.buckets.get(seg.site), map = bucket?.[+seg.keyed];
  if (map?.get(seg.key) === seg) {
    map.delete(seg.key);
    if (!bucket[0].size && !bucket[1].size) target.buckets.delete(seg.site);
  }
}
