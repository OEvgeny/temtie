/* ꙋ temtie · core.js */
/// <reference path="./types.d.ts" />
/** @import { Mount, Capture, Commit, Discard, Reset, Amend } from 'temtie' */

import debug from './debug.js';

const PRIVATE = Symbol('temtie.private');
const VALUE = Symbol.for('temtie.value');
const UNSET = Symbol('temtie.unset');
const STAGED = Symbol('temtie.staged');
const DEAD = Symbol('temtie.dead');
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

const same = (a, b) => a === b || (a !== a && b !== b);
const hasOwnEnum = Object.prototype.propertyIsEnumerable;
const carriesIdentity = (key) => key !== undefined && key !== null && key !== true && key !== false;
const coerceChild = (value) => (value == null || value === false ? '' : String(value));

function assertCanStage(op) {
  if (PHASE === APPLY) throw new Error(`temtie/core: cannot ${op} while a commit is applying`);
}

function assertNotStaging(target) {
  if (STAGING.has(target)) throw new Error('temtie/core: cannot mutate a target while staging its own template');
}

function stageTargetOf(inst, via) {
  assertCanStage(`${via}()`);
  const target = targetOf(inst, via);
  assertNotStaging(target);
  return target;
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
  target.anchor = host;
  host.occupant = target.occ;

  debug.enabled && debug.emit({ type: 'mount', target, container, builders: names });
  return target.inst;
}

/** @type {Capture} */
export function capture() {
  return makeTarget(null).inst;
}

/** @type {Commit} */
export function commit(inst) {
  if (PHASE === APPLY || STAGING.size)
    throw new Error('temtie/core: cannot call commit() while staging or applying');
  if (PHASE === EFFECTS)
    throw new Error('temtie/core: cannot call commit() while effects are running');
  const root = targetOf(inst, 'commit');
  const ev = debug.enabled && debug.emit({
    type: 'commit', target: root, pass: root.draft?.pass ?? 0,
    stack: debug.stacks ? new Error('commit') : undefined,
  });

  withCause(ev, () => {
    const plan = planCommit(root);
    for (const node of plan.steps) {
      if (node.leave) continue;
      const target = node.target;
      clearOwners(target);
      if (target.draft) {
        dropFrom(target.draft.children, 'owners', target.draft);
        target.draft.children = null;
      }
    }

    const releases = [], commits = [], errors = [];
    PHASE = APPLY;
    try {
      tryStep(errors, () => {
        for (const node of plan.steps)
          if (!node.leave && node.target.anchor && node.target.anchor !== node.anchor)
            parkSegs(node.target);
        claimSegments(plan.steps, plan.byTarget, plan.dyingSet);
        for (let i = plan.dying.length - 1; i >= 0; i--) {
          const body = plan.dying[i], segs = body.committed;
          for (let j = segs.length - 1; j >= 0; j--) {
            if (segs[j].owner === body) evictSeg(segs[j], releases);
            else for (const binding of segs[j].bindings) endClaim(binding.occupant, releases);
          }
          body.committed = [];
          endClaim(body, releases);
        }
        for (const node of plan.steps) {
          if (node.leave) {
            const left = node.leave;
            if (left.commits) for (const item of left.commits) commits.push(item);
            if (left.entry?.claim) commits.push(left.entry);
          } else {
            applyOne(node, plan.byTarget, releases);
          }
        }
        disposeBodies(plan.dying);
      });
      const applyOk = !errors.length;
      if (applyOk) for (const { claim, next } of commits) if (claim.alive) claim.staged = next;

      PHASE = EFFECTS;
      for (const claim of releases) {
        const current = claim.value;
        claim.staged = claim.value = UNSET;
        debug.enabled && debug.emit({ type: 'end', binding: claim.binding, occupant: claim });
        if (claim.spec.release && current !== UNSET)
          tryStep(errors, () => claim.spec.release(handleOf(claim), current));
      }
      if (applyOk) for (const { claim, next } of commits) {
        if (!claim.alive) continue;
        const prev = claim.value === UNSET ? undefined : claim.value;
        tryStep(errors, () => {
          claim.spec.commit?.(handleOf(claim), prev, next);
          claim.value = next;
        });
      }
      if (!errors.length) debug.enabled && ev && debug.emit({ type: 'settled', target: root });
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'temtie/core: multiple errors during commit');
    } finally {
      PHASE = IDLE;
    }
  });
}

/** @type {Discard} */
export function discard(inst) {
  const target = stageTargetOf(inst, 'discard');
  if (!target.draft) return;
  discardDraft(target.draft);
  debug.enabled && debug.emit({ type: 'call', target, pass: ++PASS, via: 'discard' });
}

/** @type {Reset} */
export function reset(inst) {
  const target = stageTargetOf(inst, 'reset');
  if (target.proto) beginDraft(target, 'replace', 'reset');
}

/** @type {Amend} */
export function amend(inst) {
  const target = stageTargetOf(inst, 'amend');
  if (target.proto) beginDraft(target, 'amend', 'amend');
}

function makeTarget(proto, spec = null) {
  const target = {
    inst: Object.create(proto), proto, spec,
    occ: null, anchor: null, parent: null, children: new Set(),
    committed: [], buckets: new Map(), dirty: false,
    draft: null, owners: null, borrowFrom: null,
  };
  Object.defineProperty(target.inst, PRIVATE, { value: target });
  target.occ = { kind: 'body', body: target };
  return target;
}

function targetOf(inst, name) {
  const target = inst?.[PRIVATE];
  if (!target) throw new TypeError(`temtie/core: ${name}() expects a target from mount() or capture()`);
  return target;
}

function setProto(target, proto) {
  if (proto) Object.setPrototypeOf(target.inst, proto);
  else Reflect.setPrototypeOf(target.inst, null); // Revocation cannot depend on an extensible instance.
  target.proto = proto;
}

function detachTarget(target) {
  if (target.anchor || !target.proto) return;
  target.borrowFrom = null;
  setProto(target, null);
}

const dropFrom = (set, key, self) => {
  if (set) for (const x of set) x[key]?.delete(self);
};

function clearOwners(target) {
  dropFrom(target.owners, 'children', target);
  target.owners = null;
}

function linkChild(draft, pending, child) {
  if (draft.children?.has(child) || (child.anchor && !child.owners?.size && child.draft)) return;
  (draft.children ??= new Set()).add(child);
  (child.owners ??= new Set()).add(draft);
  (pending.linked ??= []).push(child);
}

function discardDraft(rootDraft) {
  const dead = new Set([rootDraft]), targets = new Set([rootDraft.target]);
  for (const draft of dead) {
    if (!draft.children) continue;
    for (const child of draft.children) {
      targets.add(child);
      if (child.draft) dead.add(child.draft);
    }
  }
  const keep = new Set();
  for (const target of targets)
    if (target.owners) for (const parent of target.owners) if (!dead.has(parent)) { keep.add(target); break; }
  // External owners retain reachable work, but not the explicitly discarded pass.
  for (const target of keep) {
    const draft = target.draft;
    if (!draft || draft === rootDraft || !dead.delete(draft)) continue;
    if (draft.children) for (const child of draft.children) keep.add(child);
  }
  for (const d of dead) {
    if (d.target.draft === d) d.target.draft = null;
    dropFrom(d.children, 'owners', d);
    d.children = null;
  }
  for (const target of targets) if (!target.owners?.size && !target.draft) detachTarget(target);
}

function makeDraft(target, mode) {
  return {
    target, mode, pass: ++PASS,
    base: target.committed, matched: 0, list: null, edits: null,
    used: null, created: null, children: null,
  };
}

function beginDraft(target, mode, via) {
  const prev = target.draft;
  const draft = target.draft = makeDraft(target, mode);
  if (prev) discardDraft(prev);
  debug.enabled && debug.emit({ type: 'call', target, pass: draft.pass, via });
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
    const target = this[PRIVATE];
    assertNotStaging(target);
    if (!target.proto) throw new Error('temtie/core: cannot stage into a detached capture');
    const previous = target.draft, draft = previous ?? makeDraft(target, 'replace');
    let pending = null, ev = null, prevCause = 0, accepted = false;
    STAGING.add(target);
    try {
      if (!previous) debug.enabled && debug.emit({ type: 'call', target, pass: draft.pass, via: 'render' });
      const site = compile(builder, strings, target, draft.pass), template = site.template,
        key = template.keySlot >= 0 ? values[template.keySlot] : undefined,
        keyed = carriesIdentity(key);
      const cursor = draft.used?.get(site) ?? { index: 0, keys: null };
      if (keyed && cursor.keys?.has(key)) throw new Error('temtie/core: duplicate key in one pass');
      const slotKey = keyed ? key : cursor.index;
      const owned = target.buckets.get(site)?.[+keyed].get(slotKey);
      const seg = owned ?? target.borrowFrom?.buckets.get(site)?.[+keyed].get(slotKey) ?? makeSegment(site, keyed, slotKey);
      ev = debug.enabled && debug.emit({
        type: 'stage', target, pass: draft.pass, segment: seg, template, fresh: seg.owner === null,
        key, stack: debug.stacks ? new Error('stage') : undefined,
      });
      if (ev) { prevCause = debug.cause; debug.cause = ev.seq; }

      let edits = null;
      for (const binding of seg.bindings) {
        const raw = values[binding.slot];
        if (raw !== null && (typeof raw === 'object' || typeof raw === 'function')) {
          const spec = raw[VALUE];
          if (spec !== undefined) {
            pending ??= { linked: null, claims: null, opened: null, attached: null };
            (edits ??= []).push(binding, resolveClaim(target, draft, pending, binding, !!owned, spec, raw));
            continue;
          }
          const child = raw[PRIVATE];
          if (child) {
            pending ??= { linked: null, claims: null, opened: null, attached: null };
            (edits ??= []).push(binding, resolveBody(target, draft, pending, binding, child));
            continue;
          }
        }
        const val = binding.dest.kind === HOLE.CHILD ? coerceChild(raw) : raw;
        const occ = binding.occupant;
        if (owned && occ?.kind === 'plain' && same(occ.prev, val)) continue;
        (edits ??= []).push(binding, val);
      }
      if (!target.proto || target.draft !== previous)
        throw new Error('temtie/core: the recording target was abandoned while staging');

      // Publication runs no callbacks or medium operations.
      (draft.used ??= new Map()).set(site, cursor);
      if (keyed) (cursor.keys ??= new Set()).add(key);
      else cursor.index++;
      if (!owned) (draft.created ??= []).push(seg);
      appendSegment(draft, seg);
      if (edits) {
        const map = draft.edits ??= new Map();
        for (let i = 0; i < edits.length; i += 2) map.set(edits[i], edits[i + 1]);
      }
      target.draft = draft;
      accepted = true;
    } finally {
      if (ev) debug.cause = prevCause;
      STAGING.delete(target);
      if (!accepted && pending) {
        // Abandon only this construction, not successful calls on existing targets.
        if (pending.linked) for (const child of pending.linked) {
          draft.children?.delete(child);
          child.owners?.delete(draft);
        }
        if (pending.claims) for (const claim of pending.claims) {
          if (claim.draft) discardDraft(claim.draft);
          detachTarget(claim);
        }
        if (pending.opened) for (const claim of pending.opened) if (claim.draft) discardDraft(claim.draft);
        if (pending.attached) for (let i = pending.attached.length - 1; i >= 0; i--) {
          const [child, prevBorrow] = pending.attached[i];
          if (!child.owners?.size && !child.draft) detachTarget(child);
          else if (!child.anchor && !child.draft) child.borrowFrom = prevBorrow;
        }
      }
    }
  };
}

function makeSegment(site, keyed, key) {
  const template = site.template,
    builder = template.builder,
    { content, start, end, nodes } = template.instantiate(),
    seg = {
      site, template, builder, keyed, key, owner: null,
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
    if (!hasOwnEnum.call(next, name)) {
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

function resolveBody(parent, draft, pending, binding, child) {
  if (!binding.dest.container)
    throw new Error('temtie/core: a spread hole cannot host a target');
  if (child.spec)
    throw new Error('temtie/core: a contract target cannot be moved to another hole');

  if (!child.anchor) {
    const prevBorrow = child.borrowFrom;
    if (!child.proto) {
      setProto(child, parent.proto);
      (pending.attached ??= []).push([child, prevBorrow]);
    }
    if (!child.draft) {
      const nextBorrow = binding.occupant?.kind === 'body' ? binding.occupant.body : null;
      if (child.borrowFrom !== nextBorrow) {
        (pending.attached ??= []).push([child, prevBorrow]);
        child.borrowFrom = nextBorrow;
      }
    }
  }
  linkChild(draft, pending, child);
  return { [STAGED]: true, ref: child };
}

function resolveClaim(parent, draft, pending, binding, owned, spec, raw) {
  if ((typeof spec !== 'object' || spec === null) && typeof spec !== 'function')
    throw new TypeError('temtie/core: contract value requires a descriptor or function under Symbol.for("temtie.value")');
  if (!binding.dest.container)
    throw new Error('temtie/core: a spread hole cannot host a contract');

  const cur = binding.occupant,
    sameSpec = cur?.kind === 'instance' && cur.spec === spec && cur.alive,
    reused = owned && sameSpec,
    stageFn = typeof spec === 'function' ? spec : spec.stage;

  let claim = cur;
  if (!reused) {
    claim = Object.assign(stageFn ? makeTarget(parent.proto, spec) : { inst: null, spec }, {
      kind: 'instance', staged: UNSET, value: UNSET,
      body: null, alive: true, usedHole: false, handle: null, binding: null,
    });
    if (stageFn) {
      claim.body = claim;
      if (sameSpec && cur.body) claim.borrowFrom = cur.body;
      (pending.claims ??= []).push(claim);
    }
  }
  if (stageFn) {
    linkChild(draft, pending, claim);
    if (reused && !claim.draft) (pending.opened ??= []).push(claim);
    stageFn(claim.inst, reused && claim.staged !== UNSET ? claim.staged : undefined, raw);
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

function endClaim(occ, releases) {
  if (occ?.kind === 'instance' && occ.alive) {
    occ.alive = false;
    releases.push(occ);
  }
}

function disposeBodies(dying) {
  for (const body of dying) {
    debug.enabled && debug.emit({ type: 'dispose', target: body });
    if (body.anchor?.occupant?.body === body) body.anchor.occupant = null;
    body.parent?.children.delete(body);
    if (body.draft) discardDraft(body.draft);
    clearOwners(body);
    body.buckets.clear();
    body.children.clear();
    body.anchor = body.parent = body.borrowFrom = null;
    setProto(body, null);
  }
}

// Pass 1 (DOM-free, non-mutating on existing state): resolve placements, cycles, and dying bodies.
function planCommit(root) {
  if (!root.anchor)
    throw new Error('temtie/core: cannot commit an unanchored capture');

  const makeNode = (target, anchor, parentNode, entry = null) => ({
    target, anchor, parentNode, entry, draft: target.draft, children: null, oldList: null, commits: null,
  });

  // Pass 1A: walk planned targets (last-hole-wins per target) and keep untouched committed children.
  const rootNode = makeNode(root, root.anchor, null);
  const byTarget = new Map([[root, rootNode]]);
  const queue = [rootNode];

  const attach = (child, anchor, parentNode, entry = null) => {
    let node = byTarget.get(child);
    if (node) {
      if (!entry) return;
      for (let p = parentNode; p; p = p.parentNode)
        if (p === node) throw new Error(CYCLE_ERR);
      node.anchor = anchor;
      node.parentNode = parentNode;
      node.entry = entry;
      return;
    }
    node = makeNode(child, anchor, parentNode, entry);
    byTarget.set(child, node);
    queue.push(node);
  };

  for (let i = 0; i < queue.length; i++) {
    const node = queue[i], { target, draft } = node;
    if (target.children.size) {
      let keepMark = 0;
      if (draft && draft.mode !== 'amend') {
        keepMark = ++PASS;
        for (const seg of nextListOf(draft, target.committed)) seg.keepPass = keepMark;
      }
      for (const child of target.children) {
        if (!draft || ((draft.mode === 'amend' || child.anchor.seg.keepPass === keepMark) && !draft.edits?.has(child.anchor)))
          attach(child, child.anchor, node);
      }
    }
    if (draft?.edits) for (const [binding, entry] of draft.edits)
      if (entry?.[STAGED] && entry.ref) attach(entry.ref, binding, node, entry);
  }

  for (let k = 1; k < queue.length; k++)
    (queue[k].parentNode.children ??= []).push(queue[k]);

  // Pass 1B: top-down order, ancestor cycle checks, and post-order contract commits.
  const ancestors = new Set();
  for (let t = root.parent; t; t = t.parent) ancestors.add(t);
  const steps = [], stack = [rootNode];
  while (stack.length) {
    const node = stack.pop();
    if (node.leave) {
      ancestors.delete(node.leave.target);
      if (node.leave.entry?.claim || node.leave.draft?.edits) steps.push(node);
      continue;
    }
    if (node.entry && ancestors.has(node.target)) throw new Error(CYCLE_ERR);
    steps.push(node);
    if (node.children || node.entry?.claim || node.draft?.edits) {
      ancestors.add(node.target);
      stack.push({ leave: node });
      if (node.children) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
    }
  }

  const dying = [], dyingSet = new Set();
  for (const target of byTarget.keys()) for (const child of target.children)
    if (!byTarget.has(child)) { dying.push(child); dyingSet.add(child); }
  for (let i = 0; i < dying.length; i++)
    for (const child of dying[i].children)
      if (!byTarget.has(child)) { dying.push(child); dyingSet.add(child); }

  return { steps, byTarget, dying, dyingSet };
}

function claimSegments(steps, byTarget, dyingSet) {
  for (const node of steps) {
    if (node.leave || !node.draft?.created) continue;
    const { target, anchor, draft } = node, created = draft.created;
    const occ = anchor.occupant, destBody = (occ?.spec ?? null) === target.spec ? occ?.body : null;
    const destDying = destBody && dyingSet.has(destBody) ? destBody : null;
    if (destDying && !anchor.dest.vacate) node.oldList = destDying.committed;
    let remapped = null;

    for (let i = 0; i < created.length; i++) {
      const seg = created[i];
      let picked = null;
      if (destDying && seg.owner !== destDying) {
        const cand = destDying.buckets.get(seg.site)?.[+seg.keyed].get(seg.key);
        if (cand && cand.owner === destDying) picked = cand;
      }
      if (!picked) {
        picked = seg.owner === null || dyingSet.has(seg.owner)
          ? seg : makeSegment(seg.site, seg.keyed, seg.key);
      }
      const prevOwner = picked.owner;
      picked.owner = target;
      if (prevOwner && (prevOwner.anchor !== anchor || anchor.dest.vacate)) {
        if (!picked.parked && picked.builder.parent(picked.start))
          picked.parked = picked.builder.extract(picked.start, picked.end);
      }
      if (picked !== seg) {
        created[i] = picked;
        (remapped ??= new Map()).set(seg, picked);
        if (draft.edits) {
          for (let j = 0; j < seg.bindings.length; j++) {
            const oldB = seg.bindings[j], newB = picked.bindings[j];
            if (!draft.edits.has(oldB)) continue;
            const entry = draft.edits.get(oldB);
            draft.edits.delete(oldB);
            draft.edits.set(newB, entry);
            const child = entry?.[STAGED] && entry.ref && byTarget.get(entry.ref);
            if (child?.entry === entry) child.anchor = newB;
          }
        }
      }
    }
    if (remapped && draft.list) {
      for (let i = 0; i < draft.list.length; i++) {
        const next = remapped.get(draft.list[i]);
        if (next) draft.list[i] = next;
      }
    }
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

function evictSeg(seg, releases) {
  seg.owner = DEAD;
  for (const binding of seg.bindings) {
    endClaim(binding.occupant, releases);
    binding.occupant = null;
    binding.dest.vacate?.(binding);
  }
  if (!seg.parked && seg.builder.parent(seg.start)) seg.builder.remove(seg.start, seg.end);
  seg.parked = null;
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

function vacateBinding(binding, occ, nextKind, releases) {
  if (occ.kind === 'plain') {
    if (nextKind !== 'plain') {
      occ.prev = UNSET;
      binding.dest.clear(binding);
      binding.occupant = null;
    }
    return;
  }
  endClaim(occ, releases);
  if (occ.usedHole && nextKind !== 'plain') binding.dest.clear(binding);
  if (occ.body) binding.dest.vacate?.(binding, nextKind);
  if (binding.occupant === occ) binding.occupant = null;
}

function setOccupant(binding, next, releases) {
  const cur = binding.occupant;
  if (cur === next) return cur;
  if (cur) vacateBinding(binding, cur, next?.kind ?? null, releases);
  binding.occupant = next;
  if (next?.kind === 'instance') next.binding = binding;
  debug.enabled && debug.emit({ type: 'claim', binding, occupant: next });
  return next;
}

function reconcileSegments(target, anchor, draft, oldList, releases) {
  const committed = target.committed, nextList = nextListOf(draft, committed);
  target.committed = nextList;
  if (draft.created) indexCreated(target, draft.created);
  if (nextList === committed || (draft.mode === 'amend' && !oldList)) return nextList !== committed;
  target.dirty = true;
  const mark = ++PASS;
  for (const seg of nextList) seg.keepPass = mark;
  let order = 0;
  for (const seg of committed) {
    if (seg.keepPass === mark) { seg.oldIndex = order++; continue; }
    debug.enabled && debug.emit({ type: 'drop', target, segment: seg });
    pruneSeg(target, seg);
    evictSeg(seg, releases);
  }
  if (oldList) for (const seg of oldList) if (seg.keepPass === mark && seg.owner === target) seg.oldIndex = order++;
  if (target.anchor === anchor || oldList) {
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

function applyEdits(node, byTarget, releases) {
  for (const [binding, entry] of node.draft.edits) {
    if (entry?.[STAGED]) {
      if (entry.ref) {
        const child = byTarget.get(entry.ref);
        if (child.parentNode !== node || child.anchor !== binding) setOccupant(binding, null, releases);
      } else {
        setOccupant(binding, entry.claim, releases);
        (node.commits ??= []).push(entry);
      }
      continue;
    }
    const occ = binding.occupant?.kind === 'plain'
      ? binding.occupant
      : setOccupant(binding, { kind: 'plain', prev: UNSET }, releases);
    if (same(occ.prev, entry)) continue;
    occ.prev = UNSET;
    writeHole(binding, entry);
    occ.prev = entry;
  }
}

function applyOne(node, byTarget, releases) {
  const { target, anchor, entry, draft } = node;
  const incoming = entry && (entry.claim ?? target.occ);
  const parent = node.parentNode ? node.parentNode.target : target.parent;

  if (incoming && anchor.occupant && anchor.occupant !== incoming)
    vacateBinding(anchor, anchor.occupant, incoming.kind, releases);
  if (parent && target.proto !== parent.proto) setProto(target, parent.proto);
  const host = target.anchor, stayed = host === anchor;
  if (!stayed && host && host.occupant?.body === target) {
    host.occupant = null;
    host.dest.vacate?.(host);
  }
  target.anchor = anchor;
  target.borrowFrom = null;
  if (target.parent !== parent) target.parent?.children.delete(target);
  target.parent = parent;
  parent?.children.add(target);
  if (incoming) setOccupant(anchor, incoming, releases);
  target.draft = null;

  const moving = !stayed || needsPlace(target, anchor);
  const ev = debug.enabled && (draft || moving) && debug.emit({
    type: draft ? 'flush' : 'place', target, pass: draft?.pass ?? 0,
  });
  withCause(ev, () => {
    const changed = draft && reconcileSegments(target, stayed ? anchor : null, draft, node.oldList, releases);
    if (changed || moving) placeChain(target, anchor, target.committed);
    if (!draft) {
      if (moving) deliver(target, anchor);
      return;
    }
    if (draft.edits) applyEdits(node, byTarget, releases);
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
