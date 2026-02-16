# Frontend Implementation — The God Complex Treatment

[02c — Frontend Architecture](./02c-frontend.md) defined WHAT we're building.
This document defines HOW — at the level of physics equations, rendering
pipelines, parser grammars, animation schedulers, and accessibility trees.

The frontend is not a dashboard bolted onto a backend. It is the proof that
the engine works. When a recruiter sees the traversal animation resolve a
5-hop permission check across a force-directed graph in real-time, they
stop scrolling. This document is why.

---

## 1. Philosophy: The Frontend IS the Portfolio Piece

Most authorization engines ship a CLI and call it done. SpiceDB has
[Playground](https://play.authzed.com/) — a text input/output panel. It's
functional. It's not impressive.

We build something different:

1. **The graph is not a visualization of data. It IS the interface.**
   You don't "view" permissions in a table and then "look at" a graph.
   The graph IS where you write tuples, run checks, deploy schemas, and
   see results. The table view is secondary.

2. **Every operation is animated.** When you run `check(document:budget,
   edit, user:alice)`, you don't get a text response. You see the
   algorithm walk the graph — node by node, edge by edge, with each hop
   highlighted in sequence, branching at unions, short-circuiting at the
   first ALLOW. This is not decoration. This is the algorithm made visible.

3. **The physics are real.** The force simulation uses actual
   electrostatic repulsion (Coulomb's law) and spring forces (Hooke's
   law), integrated via Verlet integration. Nodes settle into positions
   that encode structural relationships — not random positions with
   pretty lines between them.

4. **The code editor is a real IDE.** The schema DSL editor uses
   CodeMirror 6 with a custom Lezer grammar — incremental parsing,
   syntax highlighting, error recovery, auto-completion. Not a
   `<textarea>` with regex highlighting.

The standard for "frontend that demonstrates backend engineering" is low.
We set a new one.

---

## 2. Force-Directed Graph Physics

The graph layout uses D3's force simulation, which implements a velocity
Verlet integrator over a system of forces. This section covers the actual
physics.

### 2.1 The Force Model

A force-directed graph layout treats nodes as charged particles and edges
as springs. The foundational algorithm was published by
[Eades (1984)](https://doi.org/10.1007/BF01350753) and refined by
[Fruchterman & Reingold (1991)](https://doi.org/10.1002/spe.4380211102).
D3 uses a modified version with multiple composable forces.

**Coulomb's Law (Charge Force):**

Every node repels every other node. The repulsive force between nodes
`i` and `j` is:

```
F_repulsive = -strength / distance²
```

D3's `forceManyBody()` implements this as a
[Barnes-Hut approximation](https://doi.org/10.1038/324446a0) (Barnes &
Hut, 1986) — an O(n log n) algorithm that groups distant nodes into
macro-clusters instead of computing all O(n²) pairwise interactions.

The `theta` parameter (default 0.9) controls the approximation accuracy.
Lower values are more accurate but slower. For our permission graphs
(typically < 1000 nodes), the default is fine.

```typescript
.force('charge', d3.forceManyBody()
  .strength(-300)          // repulsion strength (negative = repulsive)
  .distanceMax(500)        // ignore nodes beyond this distance
  .theta(0.9)             // Barnes-Hut approximation threshold
)
```

**Hooke's Law (Link Force):**

Connected nodes (edges) attract each other. The attractive force is:

```
F_attractive = (distance - idealLength) * strength
```

This is a spring force — it pulls nodes toward the ideal edge length
and pushes them apart if they're too close. The ideal length varies by
relation type:

```typescript
.force('link', d3.forceLink(edges)
  .id((d: GraphNode) => d.id)
  .distance((d: GraphEdge) => {
    // Structural edges are short (tight coupling)
    if (['parent', 'member', 'owner'].includes(d.relation)) return 80;
    // Permission edges are long (visual separation)
    if (['editor', 'viewer'].includes(d.relation)) return 150;
    // Arrow operator traversals are longest (cross-type hops)
    return 200;
  })
  .strength((d: GraphEdge) => {
    // Structural edges are stiff (strong springs)
    if (['parent', 'member'].includes(d.relation)) return 0.8;
    // Permission edges are loose
    return 0.3;
  })
)
```

**Why different edge lengths?** Because the visual encoding should
reflect the semantic structure. `team:finance → org:acme` (member) is a
tight structural relationship — short edge, strong spring, these nodes
stay close. `document:budget → user:alice` (viewer) is a loose permission
grant — longer edge, weaker spring, more visual separation.

### 2.2 Velocity Verlet Integration

D3 doesn't use Euler integration (which accumulates numerical error).
It uses [velocity Verlet](https://en.wikipedia.org/wiki/Verlet_integration#Velocity_Verlet)
(Swope et al., 1982):

```
x(t+dt) = x(t) + v(t)*dt + 0.5*a(t)*dt²
v(t+dt) = v(t) + 0.5*(a(t) + a(t+dt))*dt
```

Each simulation tick:
1. Apply all forces to compute accelerations
2. Update positions using Verlet
3. Apply velocity decay (damping) — `alpha * velocityDecay`
4. Decrease alpha (cooling)

The `alpha` parameter controls the simulation's energy. It starts at 1.0
(hot — nodes move freely) and decays toward `alphaTarget` (default 0.0)
at rate `alphaDecay` (default 0.0228, which means ~300 iterations to
cool to near-zero).

```typescript
const simulation = d3.forceSimulation(nodes)
  .alpha(1)                    // initial energy
  .alphaDecay(0.0228)         // cooling rate
  .alphaMin(0.001)            // stop threshold
  .velocityDecay(0.4);        // friction (0 = no friction, 1 = frozen)
```

**Why `velocityDecay(0.4)` instead of the default `0.6`?** Lower decay
means more momentum. Nodes overshoot their equilibrium positions and
oscillate before settling. This produces more organic-feeling motion
during layout transitions — nodes "bounce" into place rather than
sliding monotonically. The tradeoff is longer time to convergence, but
for a permission graph (not a real-time physics simulation), the visual
effect is worth it.

### 2.3 Custom Forces

D3's force system is composable. We add two custom forces beyond the
standard charge/link/center:

**Type Clustering Force:**

Nodes of the same type gravitate toward cluster centers. This creates
visual groupings (all users in one area, all documents in another)
without a rigid grid layout.

```typescript
function forceCluster(
  clusterCenters: Map<string, { x: number; y: number }>
) {
  let nodes: GraphNode[];
  const strength = 0.3;

  function force(alpha: number) {
    for (const node of nodes) {
      const center = clusterCenters.get(node.objectType);
      if (!center) continue;

      // Nudge toward cluster center, scaled by alpha (decreases as sim cools)
      node.vx += (center.x - node.x) * strength * alpha;
      node.vy += (center.y - node.y) * strength * alpha;
    }
  }

  force.initialize = (n: GraphNode[]) => { nodes = n; };
  return force;
}
```

The cluster centers are arranged radially around the viewport center:

```typescript
function computeClusterCenters(
  types: string[],
  width: number,
  height: number
): Map<string, { x: number; y: number }> {
  const centers = new Map();
  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.min(width, height) * 0.3;

  types.forEach((type, i) => {
    const angle = (2 * Math.PI * i) / types.length - Math.PI / 2;
    centers.set(type, {
      x: cx + radius * Math.cos(angle),
      y: cy + radius * Math.sin(angle),
    });
  });

  return centers;
}
```

**Collision Force:**

Prevents node overlap. D3's `forceCollide` uses a quadtree for O(n log n)
collision detection:

```typescript
.force('collide', d3.forceCollide<GraphNode>()
  .radius((d) => nodeRadius(d) + 12)  // node radius + padding
  .strength(0.7)                       // how hard to push apart
  .iterations(2)                       // collision resolution passes per tick
)
```

Two iterations per tick is the sweet spot. One iteration leaves occasional
overlaps. Three iterations is noticeably slower with negligible visual
improvement.

### 2.4 Simulation Lifecycle

```
┌─────────────┐     ┌──────────────┐     ┌──────────────┐
│  COLD        │────→│  HOT         │────→│  COOLING     │
│  alpha = 0   │     │  alpha = 1   │     │  alpha → 0   │
│  no ticks    │     │  ~60fps      │     │  ticks slow  │
└─────────────┘     └──────────────┘     └──────────────┘
       ↑                                        │
       │              ┌──────────────┐          │
       └──────────────│  FROZEN      │←─────────┘
                      │  alpha < min │
                      └──────────────┘
                           │
                     (node added/removed,
                      drag event, or
                      tuple change via WS)
                           │
                           ↓
                      ┌──────────────┐
                      │  REHEAT      │──→ back to HOT
                      │  alpha = 0.3 │
                      └──────────────┘
```

We reheat to `0.3` (not `1.0`) on incremental updates because the graph
is already mostly laid out — a full reheat would scatter everything.

---

## 3. The SVG Rendering Pipeline

### 3.1 D3 Data Join: Enter / Update / Exit

D3's core pattern is the data join — binding data arrays to DOM elements.
Every render cycle:

```typescript
function renderGraph(
  svg: d3.Selection<SVGSVGElement, unknown, null, undefined>,
  nodes: GraphNode[],
  edges: GraphEdge[]
) {
  // --- EDGES ---
  const edgeSelection = svg.select('.edges')
    .selectAll<SVGLineElement, GraphEdge>('.edge')
    .data(edges, (d) => d.id);

  // New edges: fade in
  const edgeEnter = edgeSelection.enter()
    .append('line')
    .attr('class', 'edge')
    .attr('stroke-opacity', 0)
    .transition().duration(300)
    .attr('stroke-opacity', 1);

  // Removed edges: fade out then remove
  edgeSelection.exit()
    .transition().duration(300)
    .attr('stroke-opacity', 0)
    .remove();

  // All edges (enter + existing): update positions on each tick
  const edgeMerged = edgeEnter.merge(edgeSelection);

  // --- NODES ---
  const nodeSelection = svg.select('.nodes')
    .selectAll<SVGGElement, GraphNode>('.node')
    .data(nodes, (d) => d.id);

  // New nodes: scale up from zero
  const nodeEnter = nodeSelection.enter()
    .append('g')
    .attr('class', 'node')
    .attr('transform', (d) => `translate(${d.x},${d.y}) scale(0)`)
    .call(dragBehavior)
    .transition().duration(400)
    .attr('transform', (d) => `translate(${d.x},${d.y}) scale(1)`);

  // Inside each node group, render the shape + label
  nodeEnter.each(function(d) {
    renderNodeShape(d3.select(this), d);
    renderNodeLabel(d3.select(this), d);
  });

  // Removed nodes: shrink to zero then remove
  nodeSelection.exit()
    .transition().duration(300)
    .attr('transform', (d) => `translate(${d.x},${d.y}) scale(0)`)
    .remove();

  const nodeMerged = nodeEnter.merge(nodeSelection);

  // --- TICK ---
  simulation.on('tick', () => {
    edgeMerged
      .attr('x1', (d) => d.source.x)
      .attr('y1', (d) => d.source.y)
      .attr('x2', (d) => d.target.x)
      .attr('y2', (d) => d.target.y);

    nodeMerged
      .attr('transform', (d) => `translate(${d.x},${d.y})`);
  });
}
```

The `data()` call with a key function (`d.id`) is critical. Without it,
D3 matches by index — adding a node at position 0 would shift every
subsequent binding. With the key function, D3 correctly identifies which
nodes are new (enter), which already exist (update), and which were
removed (exit).

### 3.2 Node Shape Rendering

Each object type gets a distinct SVG shape. These are not arbitrary —
they follow Bertin's visual variables
([Bertin, 1967](https://en.wikipedia.org/wiki/Semiology_of_Graphics)):
shape encodes category (nominal data), while color provides redundant
encoding for accessibility.

```typescript
function renderNodeShape(
  group: d3.Selection<SVGGElement, GraphNode, null, undefined>,
  node: GraphNode
): void {
  switch (node.objectType) {
    case 'user':
      // Circle — the universal "person" signifier
      group.append('circle')
        .attr('r', 20)
        .attr('fill', NODE_COLORS.user)
        .attr('stroke', NODE_STROKES.user)
        .attr('stroke-width', 2);
      break;

    case 'team':
      // Hexagon — multi-sided = multi-person = group
      group.append('polygon')
        .attr('points', hexagonPoints(22))
        .attr('fill', NODE_COLORS.team)
        .attr('stroke', NODE_STROKES.team)
        .attr('stroke-width', 2);
      break;

    case 'org':
      // Diamond — rotated square = hierarchy = organization
      group.append('polygon')
        .attr('points', diamondPoints(26))
        .attr('fill', NODE_COLORS.org)
        .attr('stroke', NODE_STROKES.org)
        .attr('stroke-width', 2);
      break;

    case 'document':
      // Rounded rectangle — the universal "file" shape
      group.append('rect')
        .attr('x', -24).attr('y', -16)
        .attr('width', 48).attr('height', 32)
        .attr('rx', 6).attr('ry', 6)
        .attr('fill', NODE_COLORS.document)
        .attr('stroke', NODE_STROKES.document)
        .attr('stroke-width', 2);
      break;

    case 'folder':
      // Folder path — SVG path for the classic folder tab shape
      group.append('path')
        .attr('d', folderPath(28, 20))
        .attr('fill', NODE_COLORS.folder)
        .attr('stroke', NODE_STROKES.folder)
        .attr('stroke-width', 2);
      break;
  }
}

function hexagonPoints(radius: number): string {
  return Array.from({ length: 6 }, (_, i) => {
    const angle = (Math.PI / 3) * i - Math.PI / 6;
    return `${radius * Math.cos(angle)},${radius * Math.sin(angle)}`;
  }).join(' ');
}

function diamondPoints(size: number): string {
  return `0,${-size} ${size},0 0,${size} ${-size},0`;
}

function folderPath(w: number, h: number): string {
  const tab = w * 0.4;
  return `M${-w},${-h} L${-w + tab},${-h} L${-w + tab + 6},${-h + 6}
          L${w},${-h + 6} L${w},${h} L${-w},${h} Z`;
}
```

### 3.3 Edge Rendering

Edges encode the type of relationship through line style:

```typescript
function renderEdge(edge: GraphEdge): EdgeStyle {
  // Direct user reference: solid line
  if (!edge.subjectRelation) {
    return {
      strokeDasharray: 'none',
      stroke: EDGE_COLORS.direct,
      strokeWidth: 1.5,
      markerEnd: 'url(#arrowhead)',
    };
  }

  // Subject set reference (team:finance#member): dashed line
  if (edge.subjectRelation && !edge.isArrow) {
    return {
      strokeDasharray: '6,3',
      stroke: EDGE_COLORS.subjectSet,
      strokeWidth: 1.5,
      markerEnd: 'url(#arrowhead-dashed)',
    };
  }

  // Arrow operator (parent->view): dotted line with double arrowhead
  return {
    strokeDasharray: '2,4',
    stroke: EDGE_COLORS.arrow,
    strokeWidth: 2,
    markerEnd: 'url(#arrowhead-double)',
  };
}
```

Edge labels are positioned at the midpoint of the edge, rotated to
follow the edge angle, and offset vertically to avoid overlapping the
line:

```typescript
function positionEdgeLabel(
  label: d3.Selection<SVGTextElement, GraphEdge, null, undefined>,
  edge: GraphEdge
) {
  const mx = (edge.source.x + edge.target.x) / 2;
  const my = (edge.source.y + edge.target.y) / 2;
  const angle = Math.atan2(
    edge.target.y - edge.source.y,
    edge.target.x - edge.source.x
  ) * (180 / Math.PI);

  // Flip label if edge goes right-to-left (keeps text readable)
  const adjustedAngle = angle > 90 || angle < -90 ? angle + 180 : angle;

  label
    .attr('x', mx)
    .attr('y', my)
    .attr('dy', -8)  // offset above the line
    .attr('text-anchor', 'middle')
    .attr('transform', `rotate(${adjustedAngle}, ${mx}, ${my})`)
    .text(edge.relation);
}
```

### 3.4 SVG Layer Order

The SVG is structured in layers. Order matters — later elements render
on top:

```svg
<svg>
  <defs>
    <!-- Arrowhead markers, gradients, filters -->
  </defs>
  <g class="zoom-container" transform="translate(x,y) scale(k)">
    <g class="edges">        <!-- Layer 1: edges behind nodes -->
    <g class="edge-labels">  <!-- Layer 2: edge labels -->
    <g class="nodes">        <!-- Layer 3: nodes on top -->
    <g class="overlays">     <!-- Layer 4: selection rings, traversal highlights -->
  </g>
</svg>
```

The zoom container is controlled by D3's `d3.zoom()`, which updates the
`transform` attribute on pan/zoom:

```typescript
const zoom = d3.zoom<SVGSVGElement, unknown>()
  .scaleExtent([0.1, 4])      // min/max zoom
  .on('zoom', (event) => {
    zoomContainer.attr('transform', event.transform);
  });

svg.call(zoom);
```

---

## 4. Visual Encoding: Color Theory and Pre-Attentive Processing

### 4.1 Why These Colors

The node colors are not random. They're selected from Tailwind's
palette and validated against multiple constraints:

```typescript
const NODE_COLORS = {
  user:     '#3B82F6',  // blue-500    — neutral, primary entity
  team:     '#8B5CF6',  // violet-500  — blue-adjacent, grouped concept
  org:      '#F59E0B',  // amber-500   — warm, hierarchical authority
  document: '#10B981',  // emerald-500 — green, the "resource" being protected
  folder:   '#64748B',  // slate-500   — neutral container
} as const;
```

**Perceptual distinctness.** The five colors span different regions of
the color wheel. This leverages pre-attentive processing
([Healey & Enns, 2012](https://doi.org/10.1145/2133416.2146416)) — the
brain identifies color differences in < 200ms without conscious effort.
If two types used similar hues (e.g., blue-500 and blue-700), users
would need to consciously compare them instead of instantly
distinguishing them.

**Luminance balance.** The colors have similar perceived brightness
(within ±10% relative luminance). This prevents any single type from
visually dominating the graph. Dark backgrounds use the 400 variant
(lighter) and light backgrounds use the 600 variant (darker).

**Cultural conventions.** Blue for people (social media precedent),
green for resources (positive/access), amber for authority (warning/
attention), slate for containers (structural/background).

### 4.2 Color Blindness

~8% of males and ~0.5% of females have some form of color vision
deficiency (CVD). The most common is deuteranomaly (reduced green
sensitivity), which makes our green and amber nodes harder to
distinguish.

**Mitigation: shape as redundant encoding.** Every type has BOTH a unique
color AND a unique shape. Even with total color blindness (monochromacy),
circles (users) are distinguishable from hexagons (teams) from rounded
rectangles (documents). This follows
[WCAG 2.1 SC 1.4.1](https://www.w3.org/WAI/WCAG21/Understanding/use-of-color.html):
"Color is not used as the only visual means of conveying information."

We also provide a high-contrast mode that uses pattern fills (stripes,
dots, crosshatch) in addition to color and shape, achieving three
independent visual channels.

### 4.3 Traversal Colors

During a permission check animation, the traversal state uses:

```typescript
const TRAVERSAL_COLORS = {
  visiting:  '#3B82F6',  // blue — currently evaluating this node
  allowed:   '#10B981',  // green — this branch resolved to ALLOW
  denied:    '#EF4444',  // red — this branch resolved to DENY
  skipped:   '#9CA3AF',  // gray — branch not evaluated (short-circuit)
  active:    '#F59E0B',  // amber — edge currently being traversed
} as const;
```

Green for ALLOW and red for DENY are universal (traffic light convention).
The `skipped` state (gray) is critical — when a union short-circuits,
the unvisited branches dim to gray, visually explaining WHY those paths
weren't explored.

---

## 5. Traversal Animation Engine

The traversal animation is the money shot. When a user runs a permission
check, the graph comes alive — nodes pulse, edges trace, branches fork.
This section covers the animation system.

### 5.1 Traversal Data Structure

The backend's check algorithm returns a resolution trace alongside the
result:

```typescript
type TraversalTrace = {
  result: 'ALLOW' | 'DENY';
  depth: number;
  latencyMs: number;
  cached: boolean;
  steps: TraversalStep[];
};

type TraversalStep = {
  id: string;                         // unique step ID
  type: 'check' | 'relation_lookup' | 'subject_set_resolve'
      | 'union_branch' | 'intersection_branch' | 'exclusion'
      | 'arrow_follow' | 'short_circuit' | 'depth_limit';
  nodeId: string;                     // graph node being evaluated
  edgeId?: string;                    // edge being traversed (if applicable)
  parentStepId?: string;              // parent in the step tree
  result: 'ALLOW' | 'DENY' | 'PENDING';
  detail: string;                     // human-readable description
  children: TraversalStep[];          // sub-steps (for recursive evaluation)
};
```

This is a tree, not a flat list. A union step has children (one per
branch). An arrow step has a child (the recursive check on the target
object). The animation engine walks this tree depth-first.

### 5.2 Animation Scheduler

The animation runs at 60fps using `requestAnimationFrame`, but steps
are paced for human comprehension — not as fast as possible, but at a
readable speed:

```typescript
const ANIMATION_TIMING = {
  nodeHighlight:    400,   // ms to pulse a node
  edgeTrace:        300,   // ms to draw an edge (animated stroke-dashoffset)
  branchFork:       200,   // ms pause before starting parallel branches
  shortCircuit:     500,   // ms to show the short-circuit flash
  resultReveal:     600,   // ms for the final ALLOW/DENY reveal
  stepDelay:        150,   // ms between sequential steps
} as const;

async function animateTraversal(
  trace: TraversalTrace,
  graph: GraphController
): Promise<void> {
  // Dim all nodes and edges to 30% opacity
  graph.dimAll(0.3);

  // Walk the step tree depth-first
  for (const step of trace.steps) {
    await animateStep(step, graph);
  }

  // Final result: pulse the query subject green or red
  await graph.pulseResult(trace.result);

  // Restore full opacity after a pause
  await delay(1000);
  graph.restoreAll();
}

async function animateStep(
  step: TraversalStep,
  graph: GraphController
): Promise<void> {
  // Highlight the current node
  await graph.highlightNode(step.nodeId, {
    color: TRAVERSAL_COLORS.visiting,
    duration: ANIMATION_TIMING.nodeHighlight,
  });

  // Trace the edge if present
  if (step.edgeId) {
    await graph.traceEdge(step.edgeId, {
      color: TRAVERSAL_COLORS.active,
      duration: ANIMATION_TIMING.edgeTrace,
    });
  }

  // Recurse into children
  if (step.type === 'union_branch') {
    // Unions: animate branches in parallel (with staggered start)
    await animateUnionBranches(step.children, graph);
  } else {
    // Sequential: animate each child in order
    for (const child of step.children) {
      await animateStep(child, graph);
      await delay(ANIMATION_TIMING.stepDelay);
    }
  }

  // Mark node with final result
  const resultColor = step.result === 'ALLOW'
    ? TRAVERSAL_COLORS.allowed
    : step.result === 'DENY'
    ? TRAVERSAL_COLORS.denied
    : TRAVERSAL_COLORS.skipped;

  graph.markNode(step.nodeId, resultColor);
}
```

### 5.3 Union Branch Animation

Union branches are the visual climax. Multiple paths evaluate
simultaneously (in the real engine, they race via `Promise.race`). The
animation reflects this:

```typescript
async function animateUnionBranches(
  branches: TraversalStep[],
  graph: GraphController
): Promise<void> {
  await delay(ANIMATION_TIMING.branchFork);

  // Start all branches concurrently, staggered by 100ms
  const animations = branches.map((branch, i) =>
    delay(i * 100).then(() => animateStep(branch, graph))
  );

  // Wait for the first branch to complete with ALLOW
  const allowBranch = branches.find(b => b.result === 'ALLOW');

  if (allowBranch) {
    // One branch won — wait for it to finish animating
    await animations[branches.indexOf(allowBranch)];

    // Flash the short-circuit indicator
    await graph.showShortCircuit(allowBranch.nodeId, ANIMATION_TIMING.shortCircuit);

    // Gray out the remaining branches
    for (const branch of branches) {
      if (branch !== allowBranch && branch.result !== 'ALLOW') {
        graph.markBranch(branch, TRAVERSAL_COLORS.skipped);
      }
    }
  } else {
    // No branch allowed — wait for all to complete
    await Promise.all(animations);
  }
}
```

### 5.4 Edge Tracing with Animated Stroke

The edge "drawing" effect uses SVG `stroke-dashoffset` animation — the
edge appears to draw itself from source to target:

```typescript
function traceEdge(
  edgeElement: SVGLineElement,
  options: { color: string; duration: number }
): Promise<void> {
  return new Promise((resolve) => {
    const length = edgeElement.getTotalLength();

    d3.select(edgeElement)
      .attr('stroke', options.color)
      .attr('stroke-width', 3)
      .attr('stroke-dasharray', length)
      .attr('stroke-dashoffset', length)   // fully hidden
      .transition()
      .duration(options.duration)
      .ease(d3.easeLinear)                 // constant speed, not eased
      .attr('stroke-dashoffset', 0)        // fully visible
      .on('end', resolve);
  });
}
```

The `easeLinear` is intentional. The edge should trace at constant speed
to give the impression of the algorithm "walking" the edge. An ease-out
would suggest deceleration (the algorithm slowing down), which is
misleading.

### 5.5 Playback Controls

The animation is not fire-and-forget. Users can control it:

```typescript
type AnimationController = {
  play: () => void;
  pause: () => void;
  stepForward: () => void;     // advance one step
  stepBackward: () => void;    // rewind one step
  setSpeed: (multiplier: number) => void;  // 0.5x, 1x, 2x, 4x
  seekTo: (stepId: string) => void;        // jump to specific step
  isPlaying: boolean;
  currentStep: TraversalStep | null;
  totalSteps: number;
  currentStepIndex: number;
};
```

Speed control adjusts all timing constants by the multiplier. Step
mode pauses after each step and waits for user input. This is critical
for educational use — walking through a complex 15-step check one hop
at a time, explaining what's happening at each stage.

---

## 6. The CodeMirror Language Mode

The schema editor is not a `<textarea>`. It's a full IDE experience built
on CodeMirror 6 with a custom language definition for the schema DSL.

### 6.1 Why CodeMirror 6

CodeMirror 6 was rewritten from scratch by
[Marijn Haverbeke](https://marijnhaverbeke.nl/) (the original author)
with a fundamentally different architecture than CodeMirror 5:

- **Immutable state.** Every change produces a new `EditorState` object.
  No mutation, no event ordering bugs, works with React's model.
- **Lezer parser system.** Incremental parsing — only re-parses the
  changed region. For a 500-line schema, editing line 250 re-parses
  ~10 lines, not all 500.
- **Modular.** Only import what you need. Base editor + language mode +
  autocomplete + lint = ~45kb gzipped. Compare to Monaco at ~5MB.
- **Mobile support.** CodeMirror 6 handles virtual keyboards, IME
  composition, and screen readers. CodeMirror 5 and Monaco do not.

### 6.2 Lezer Grammar Definition

[Lezer](https://lezer.codemirror.net/) is CodeMirror 6's parser system.
We define the schema DSL grammar in Lezer's notation:

```
@top Schema { Definition* }

Definition {
  kw<"definition"> TypeName "{" DefinitionBody "}"
}

DefinitionBody {
  (Relation | Permission)*
}

Relation {
  kw<"relation"> RelationName ":" TypeList
}

Permission {
  kw<"permission"> PermissionName "=" Expression
}

TypeList {
  TypeRef ("|" TypeRef)*
}

TypeRef {
  TypeName ("#" RelationName)?
}

Expression {
  Term ((UnionOp | IntersectionOp | ExclusionOp) Term)*
}

Term {
  RelationName ArrowOp PermissionName |
  RelationName |
  "(" Expression ")"
}

@tokens {
  TypeName      { $[a-z] $[a-z0-9_]* }
  RelationName  { $[a-z] $[a-z0-9_]* }
  PermissionName { $[a-z] $[a-z0-9_]* }
  Comment       { "//" ![\n]* }
  whitespace    { $[ \t\n\r]+ }
  UnionOp       { "+" }
  IntersectionOp { "&" }
  ExclusionOp   { "-" }
  ArrowOp       { "->" }
}

@skip { whitespace | Comment }

kw<term> { @specialize[@name={term}]<TypeName, term> }
```

Lezer compiles this into a parser table that runs in O(n) time (LR
parsing). The `@specialize` directive turns specific identifiers into
keywords — `definition` is a keyword only in position, not globally.
This means `definition` is a valid type name (e.g., `relation parent:
definition`) — the parser disambiguates by position.

### 6.3 Syntax Highlighting

The Lezer tree nodes map to CodeMirror's highlight tags:

```typescript
import { styleTags, tags as t } from '@lezer/highlight';

const schemaHighlighting = styleTags({
  'definition relation permission': t.keyword,
  TypeName:       t.typeName,
  RelationName:   t.propertyName,
  PermissionName: t.function(t.propertyName),
  UnionOp:        t.operator,
  IntersectionOp: t.operator,
  ExclusionOp:    t.operator,
  ArrowOp:        t.punctuation,
  Comment:        t.lineComment,
  '"("  ")"':     t.paren,
  '"{" "}"':      t.brace,
  '":"':          t.punctuation,
  '"="':          t.definitionOperator,
  '"|"':          t.separator,
  '"#"':          t.special(t.punctuation),
});
```

These tags map to CSS classes via CodeMirror's theme system. The default
theme:

```typescript
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';

const schemaTheme = HighlightStyle.define([
  { tag: t.keyword,                    color: '#8B5CF6', fontWeight: 'bold' },
  { tag: t.typeName,                   color: '#3B82F6' },
  { tag: t.propertyName,               color: '#10B981' },
  { tag: t.function(t.propertyName),   color: '#F59E0B' },
  { tag: t.operator,                   color: '#EF4444' },
  { tag: t.lineComment,                color: '#6B7280', fontStyle: 'italic' },
  { tag: t.special(t.punctuation),     color: '#EC4899' },
]);
```

Notice: the colors in the code editor match the graph node colors.
`TypeName` is blue (same as the type's node color in the graph).
`PermissionName` is amber (authority/computation). Keywords are violet.
This creates visual consistency between the schema text and the graph
visualization.

### 6.4 Auto-Completion

Context-aware completions powered by the parsed AST:

```typescript
import { autocompletion, CompletionContext } from '@codemirror/autocomplete';

function schemaCompletions(context: CompletionContext) {
  const tree = syntaxTree(context.state);
  const nodeBefore = tree.resolveInner(context.pos, -1);

  // After "definition" keyword → no completion (user types a new name)
  if (nodeBefore.name === 'definition') return null;

  // After ":" in a relation → suggest type names from schema
  if (isAfterRelationColon(nodeBefore, tree)) {
    const types = extractDefinedTypes(tree, context.state.doc);
    return {
      from: context.pos,
      options: types.map(t => ({
        label: t,
        type: 'type',
        detail: 'defined type',
      })),
    };
  }

  // In an expression → suggest relation/permission names from current type
  if (isInExpression(nodeBefore, tree)) {
    const currentType = findEnclosingType(nodeBefore, tree, context.state.doc);
    const members = extractRelationsAndPermissions(tree, context.state.doc, currentType);
    return {
      from: getCompletionStart(context),
      options: members.map(m => ({
        label: m.name,
        type: m.kind === 'relation' ? 'property' : 'function',
        detail: m.kind,
      })),
    };
  }

  // Top-level → suggest keywords
  if (isTopLevel(nodeBefore, tree)) {
    return {
      from: getCompletionStart(context),
      options: [
        { label: 'definition', type: 'keyword', detail: 'define a new type' },
        { label: 'relation', type: 'keyword', detail: 'define a relation' },
        { label: 'permission', type: 'keyword', detail: 'define a computed permission' },
      ],
    };
  }

  return null;
}
```

The completions are derived from the live parse tree — as the user
defines new types and relations, they immediately appear as completion
options elsewhere in the schema. No separate symbol table needed.

### 6.5 Inline Validation (Linting)

Semantic errors are reported as CodeMirror diagnostics:

```typescript
import { linter, Diagnostic } from '@codemirror/lint';

const schemaLinter = linter((view) => {
  const diagnostics: Diagnostic[] = [];
  const tree = syntaxTree(view.state);
  const doc = view.state.doc;

  // Parse the schema text into our AST
  const parseResult = parseSchema(doc.toString());

  if (parseResult.errors.length > 0) {
    for (const error of parseResult.errors) {
      diagnostics.push({
        from: error.offset,
        to: error.offset + error.length,
        severity: error.severity,  // "error" | "warning"
        message: error.message,
        source: 'schema-validator',
      });
    }
  }

  return diagnostics;
});
```

The validation runs in a **Web Worker** to avoid blocking the editor.
The linter is debounced at 300ms — it doesn't fire on every keystroke,
only after the user pauses.

```typescript
// In the main thread:
const validationWorker = new Worker(
  new URL('./schema-validation.worker.ts', import.meta.url)
);

const schemaLinterAsync = linter(async (view) => {
  const text = view.state.doc.toString();

  return new Promise<Diagnostic[]>((resolve) => {
    validationWorker.onmessage = (e) => resolve(e.data.diagnostics);
    validationWorker.postMessage({ type: 'validate', text });
  });
}, { delay: 300 });
```

Error types the linter catches:
1. **Syntax errors:** Missing braces, invalid tokens, unexpected EOF
2. **Undefined type references:** `relation parent: nonexistent`
3. **Undefined relation references:** `permission edit = nonexistent_rel`
4. **Invalid subject set references:** `team#nonexistent_relation`
5. **Invalid arrow targets:** `parent->nonexistent_permission`
6. **Permission cycles:** `permission a = b` + `permission b = a`
7. **Warnings:** Unreachable relations (defined but never used),
   recursive arrows (valid but requires depth limits)

### 6.6 Schema Diff View

When deploying a schema change, the user sees a side-by-side diff:

```typescript
import { MergeView } from '@codemirror/merge';

function createSchemaDiff(
  container: HTMLElement,
  currentSchema: string,
  proposedSchema: string
): MergeView {
  return new MergeView({
    parent: container,
    a: {
      doc: currentSchema,
      extensions: [
        EditorView.editable.of(false),  // read-only
        schemaDSLExtension(),
      ],
    },
    b: {
      doc: proposedSchema,
      extensions: [
        EditorView.editable.of(false),
        schemaDSLExtension(),
      ],
    },
  });
}
```

CodeMirror 6's `@codemirror/merge` package provides a native diff view
with gutter markers and inline highlighting. No need for a separate diff
library.

---

## 7. The Permission Playground

### 7.1 Query Composition

The playground form is more than three dropdowns. It's a command
palette for the permission engine:

```typescript
type PlaygroundQuery = {
  mode: 'check' | 'expand' | 'list_objects' | 'list_subjects';
  object: string;       // "document:budget"
  permission: string;   // "edit"
  subject: string;      // "user:alice"
  consistency?: 'full' | 'at_least_as_fresh' | 'cached';
  consistencyToken?: string;
};
```

Each field has type-ahead autocomplete backed by the API:

```typescript
function useObjectAutocomplete(query: string) {
  return useQuery({
    queryKey: ['autocomplete', 'objects', query],
    queryFn: () => api.listObjects({
      filter: query,
      limit: 10,
    }),
    enabled: query.length >= 2,
    staleTime: 30_000,  // cache autocomplete results for 30s
  });
}
```

The `permission` dropdown is schema-aware — it only shows permissions
defined on the selected object's type. If you select `document:budget`,
it shows `view`, `edit`, `manage` (from the `document` type definition).
If you switch to `folder:reports`, it shows `view`, `create` (from the
`folder` type definition).

### 7.2 Result Display

The result panel shows four levels of detail:

**Level 1: The Answer.**
```
✓ ALLOWED           (or)           ✗ DENIED
```

Large, colored, impossible to miss. Green background for ALLOW, red
for DENY. This is the only thing a non-technical viewer needs to see.

**Level 2: Metadata.**
```
Depth: 3 hops
Latency: 4.2ms
Cached: no
Consistency: full
```

For engineers. Shows how deep the traversal went, how long it took,
whether the result came from cache, and what consistency level was used.

**Level 3: Resolution Path.**
A step-by-step breakdown rendered as an indented tree:

```typescript
function ResolutionPath({ steps }: { steps: TraversalStep[] }) {
  return (
    <ol className="space-y-2 font-mono text-sm">
      {steps.map((step) => (
        <li key={step.id} className="flex gap-2">
          <StepIcon type={step.type} result={step.result} />
          <span className="text-zinc-400">{step.detail}</span>
          {step.children.length > 0 && (
            <ResolutionPath steps={step.children} />
          )}
        </li>
      ))}
    </ol>
  );
}
```

**Level 4: Expand Tree.**
The full permission tree from the Expand API, rendered as a collapsible
tree view. Every relation, every subject, every indirect resolution —
all visible.

### 7.3 Graph Integration

When a check runs from the playground, the result is also shown on the
graph:

1. The query subject and object are highlighted
2. The traversal animation plays on the graph
3. The resolution path in the panel is synchronized with the graph
   animation — hovering a step in the panel highlights the corresponding
   node/edge on the graph, and vice versa

```typescript
function useCheckWithAnimation() {
  const graph = useGraphStore();
  const { mutateAsync: runCheck } = useCheck();

  return async (query: PlaygroundQuery) => {
    const result = await runCheck(query);

    // Sync traversal path to graph store
    graph.setTraversalPath(result.trace.steps);

    // Start animation
    await animateTraversal(result.trace, graph.controller);

    return result;
  };
}
```

---

## 8. The Diff Engine: "What If?" Analysis

### 8.1 The Problem

"If I remove `team:finance#member` from `document:budget.editor`, who
loses access?" This is the question every authorization system should
answer before you make a change, and almost none do.

### 8.2 The Algorithm

```typescript
async function computeAccessDiff(
  change: TupleChange,
  objectType: string,
  permission: string
): Promise<AccessDiff> {
  // Step 1: Expand the current permission tree
  const before = await api.expand({
    object: `${change.objectType}:${change.objectId}`,
    permission,
  });

  // Step 2: Simulate the change
  //   For removals: temporarily delete the tuple, expand, restore
  //   For additions: temporarily write the tuple, expand, delete
  //   (We use a database transaction that we ROLLBACK)
  const after = await api.expandWithSimulation({
    object: `${change.objectType}:${change.objectId}`,
    permission,
    simulatedChanges: [change],
  });

  // Step 3: Diff the resolved subject sets
  const beforeSubjects = flattenExpandTree(before);
  const afterSubjects = flattenExpandTree(after);

  return {
    gained: setDifference(afterSubjects, beforeSubjects),
    lost: setDifference(beforeSubjects, afterSubjects),
    unchanged: setIntersection(beforeSubjects, afterSubjects),
  };
}

function flattenExpandTree(tree: ExpandNode): Set<string> {
  const subjects = new Set<string>();

  function walk(node: ExpandNode) {
    if (node.subjects) {
      for (const subject of node.subjects) {
        subjects.add(`${subject.type}:${subject.id}`);
      }
    }
    if (node.children) {
      for (const child of node.children) {
        walk(child);
      }
    }
  }

  walk(tree);
  return subjects;
}

function setDifference<T>(a: Set<T>, b: Set<T>): Set<T> {
  const diff = new Set<T>();
  for (const item of a) {
    if (!b.has(item)) diff.add(item);
  }
  return diff;
}
```

### 8.3 The Backend: Simulated Expand

The backend exposes a simulation endpoint that runs the expand algorithm
within a transaction that gets rolled back:

```typescript
// POST /api/v1/expand/simulate
async function expandWithSimulation(
  db: Database,
  params: {
    object: string;
    permission: string;
    simulatedChanges: TupleChange[];
  }
): Promise<ExpandTree> {
  return db.transaction(async (tx) => {
    // Apply simulated changes
    for (const change of params.simulatedChanges) {
      if (change.action === 'write') {
        await tx.insert(tuplesTable).values(change.tuple).onConflictDoNothing();
      } else {
        await tx.delete(tuplesTable).where(matchTuple(change.tuple));
      }
    }

    // Run expand in the simulated state
    const result = await expand(tx, params.object, params.permission);

    // Transaction is NOT committed — changes are rolled back
    // But we return the result computed within the simulated state
    tx.rollback();

    return result;
  });
}
```

The `tx.rollback()` is the key insight. We get to see the future without
changing the present. The tuple cache is not affected because the
transaction never commits.

### 8.4 Visual Diff

The diff is rendered on the graph:

- **Nodes that lose access:** highlighted in red with a strikethrough badge
- **Nodes that gain access:** highlighted in green with a "+" badge
- **Unchanged nodes:** normal styling

And as a list:

```
Impact of removing team:finance#member from document:budget.editor:

  ✗ user:alice   — loses edit access (was via team:finance.member)
  ✗ user:dave    — loses edit access (was via team:finance.member)
  — user:bob     — unaffected (direct editor tuple)

2 users lose access, 0 users gain access, 1 user unaffected.
```

---

## 9. WebSocket State Machine

### 9.1 Connection States

The WebSocket connection is a state machine, not a boolean:

```
┌──────────┐     connect()      ┌─────────────┐
│ INITIAL  │───────────────────→│ CONNECTING   │
└──────────┘                    └──────┬───────┘
                                       │
                          ┌────────────┼─────────────┐
                          │ onopen     │ onerror      │ timeout
                          ▼            ▼              ▼
                   ┌───────────┐  ┌──────────┐  ┌──────────────┐
                   │ CONNECTED │  │ FAILED   │  │ TIMED_OUT    │
                   └─────┬─────┘  └────┬─────┘  └──────┬───────┘
                         │             │               │
                  onclose│      ┌──────┴───────────────┘
                         │      │
                         ▼      ▼
                   ┌──────────────┐    delay    ┌──────────────┐
                   │ DISCONNECTED │────────────→│ RECONNECTING │
                   └──────────────┘             └──────┬───────┘
                         ↑                             │
                         │                    success  │ failure
                         │                      │      │
                         │                      ▼      │
                         │               CONNECTED     │
                         └─────────────────────────────┘
                                (after max retries)
                                       │
                                       ▼
                              ┌──────────────┐
                              │ DEAD         │
                              └──────────────┘
```

### 9.2 Implementation

```typescript
type WSState =
  | 'INITIAL'
  | 'CONNECTING'
  | 'CONNECTED'
  | 'DISCONNECTED'
  | 'RECONNECTING'
  | 'FAILED'
  | 'DEAD';

type WSConfig = {
  url: string;
  token: string;
  maxRetries: number;          // default: 10
  baseDelay: number;           // default: 1000ms
  maxDelay: number;            // default: 30000ms
  connectionTimeout: number;   // default: 5000ms
  heartbeatInterval: number;   // default: 30000ms
};

function createWebSocketManager(config: WSConfig) {
  let state: WSState = 'INITIAL';
  let ws: WebSocket | null = null;
  let retryCount = 0;
  let heartbeatTimer: Timer | null = null;
  let connectionTimer: Timer | null = null;
  const messageQueue: WSMessage[] = [];
  const listeners = new Map<string, Set<(data: unknown) => void>>();

  function connect() {
    if (state === 'DEAD') return;

    state = state === 'INITIAL' ? 'CONNECTING' : 'RECONNECTING';
    ws = new WebSocket(`${config.url}?token=${config.token}`);

    // Connection timeout
    connectionTimer = setTimeout(() => {
      if (state === 'CONNECTING' || state === 'RECONNECTING') {
        ws?.close();
        scheduleReconnect();
      }
    }, config.connectionTimeout);

    ws.onopen = () => {
      clearTimeout(connectionTimer!);
      state = 'CONNECTED';
      retryCount = 0;
      startHeartbeat();
      flushMessageQueue();
    };

    ws.onmessage = (event) => {
      const message = JSON.parse(event.data) as WSMessage;
      if (message.type === 'pong') return;  // heartbeat response
      dispatch(message);
    };

    ws.onclose = (event) => {
      clearTimeout(connectionTimer!);
      stopHeartbeat();
      state = 'DISCONNECTED';

      // 1000 = normal close, 1001 = going away — don't reconnect
      if (event.code === 1000 || event.code === 1001) {
        state = 'DEAD';
        return;
      }

      scheduleReconnect();
    };

    ws.onerror = () => {
      // onerror is always followed by onclose, so we handle reconnection there
    };
  }

  function scheduleReconnect() {
    if (retryCount >= config.maxRetries) {
      state = 'DEAD';
      dispatch({ type: 'connection_dead' });
      return;
    }

    // Exponential backoff with full jitter (AWS recommended)
    // https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/
    const baseWait = Math.min(
      config.baseDelay * Math.pow(2, retryCount),
      config.maxDelay
    );
    const jitteredWait = Math.random() * baseWait;

    retryCount++;
    setTimeout(connect, jitteredWait);
  }

  function startHeartbeat() {
    heartbeatTimer = setInterval(() => {
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'ping' }));
      }
    }, config.heartbeatInterval);
  }

  function stopHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
  }

  function send(message: WSMessage) {
    if (state === 'CONNECTED' && ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    } else {
      messageQueue.push(message);
    }
  }

  function flushMessageQueue() {
    while (messageQueue.length > 0) {
      const msg = messageQueue.shift()!;
      ws?.send(JSON.stringify(msg));
    }
  }

  function dispatch(message: WSMessage) {
    const handlers = listeners.get(message.type);
    if (handlers) {
      for (const handler of handlers) {
        handler(message);
      }
    }
  }

  return { connect, send, on: subscribe, state: () => state };
}
```

### 9.3 Exponential Backoff with Full Jitter

We use the "full jitter" strategy from
[AWS Architecture Blog](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/):

```
sleep = random_between(0, min(cap, base * 2^attempt))
```

Full jitter (random from 0 to the cap) outperforms both "equal jitter"
and "decorrelated jitter" in reducing contention. When multiple clients
disconnect simultaneously (server restart, network blip), full jitter
spreads their reconnection attempts across the entire delay window
instead of clustering them around the same instant.

### 9.4 React Hook

```typescript
function useWebSocket() {
  const auth = useAuthStore();
  const graph = useGraphStore();
  const managerRef = useRef<ReturnType<typeof createWebSocketManager>>();

  useEffect(() => {
    if (!auth.accessToken) return;

    const manager = createWebSocketManager({
      url: `${process.env.NEXT_PUBLIC_WS_URL}/ws`,
      token: auth.accessToken,
      maxRetries: 10,
      baseDelay: 1000,
      maxDelay: 30_000,
      connectionTimeout: 5000,
      heartbeatInterval: 30_000,
    });

    manager.on('tuple_written', (msg) => {
      graph.addTupleToGraph(msg.tuple);
      graph.flashEdge(msg.tuple.id, 'green', 2000);
    });

    manager.on('tuple_deleted', (msg) => {
      graph.flashEdge(msg.tuple.id, 'red', 2000);
      graph.removeTupleFromGraph(msg.tuple);
    });

    manager.on('schema_updated', () => {
      // Invalidate schema cache — TanStack Query refetches
      queryClient.invalidateQueries({ queryKey: ['schema'] });
    });

    manager.connect();
    managerRef.current = manager;

    return () => {
      manager.send({ type: 'disconnect' });
    };
  }, [auth.accessToken]);

  return managerRef.current;
}
```

---

## 10. Graph Interaction Model

### 10.1 Direct Manipulation

The graph supports direct manipulation in the sense defined by
[Shneiderman (1983)](https://doi.org/10.1109/MC.1983.1654471) —
continuous representation of objects of interest, physical actions
instead of syntax, rapid incremental reversible operations.

| Gesture | Action | Reversible? |
|---|---|---|
| Click node | Select, show detail panel | Yes (click elsewhere) |
| Click edge | Select, show tuple detail | Yes |
| Drag node | Reposition (pins node) | Yes (double-click to unpin) |
| Drag background | Pan viewport | Yes |
| Scroll | Zoom | Yes |
| Double-click space | Open "Create Tuple" dialog | Yes (cancel) |
| Right-click node | Context menu | Yes |
| Right-click edge | Context menu (with "Delete" option) | Destructive — confirms |
| Drag from node | Start creating an edge (tuple) | Cancellable |

**Edge creation by drag:** Click and drag from a source node to a target
node. During the drag, a ghost edge follows the cursor. Releasing on a
valid target opens the "Create Tuple" form with source/target pre-filled.
Releasing on empty space cancels.

```typescript
function setupEdgeDrag(
  svg: d3.Selection<SVGSVGElement, unknown, null, undefined>,
  nodes: GraphNode[]
) {
  let ghostLine: d3.Selection<SVGLineElement, unknown, null, undefined> | null = null;
  let sourceNode: GraphNode | null = null;

  const drag = d3.drag<SVGGElement, GraphNode>()
    .on('start', (event, d) => {
      if (!event.sourceEvent.shiftKey) return;  // shift+drag for edge creation
      sourceNode = d;
      ghostLine = svg.select('.overlays')
        .append('line')
        .attr('stroke', '#3B82F6')
        .attr('stroke-width', 2)
        .attr('stroke-dasharray', '4,4')
        .attr('x1', d.x).attr('y1', d.y)
        .attr('x2', d.x).attr('y2', d.y);
    })
    .on('drag', (event) => {
      if (!ghostLine) return;
      ghostLine.attr('x2', event.x).attr('y2', event.y);

      // Highlight potential target nodes
      const target = findNearestNode(event.x, event.y, nodes, 30);
      highlightDropTarget(target);
    })
    .on('end', (event) => {
      if (!ghostLine || !sourceNode) return;
      ghostLine.remove();
      ghostLine = null;

      const target = findNearestNode(event.x, event.y, nodes, 30);
      if (target && target !== sourceNode) {
        openCreateTupleDialog(sourceNode, target);
      }
      sourceNode = null;
    });

  return drag;
}
```

### 10.2 Command Palette

Keyboard-driven users get a command palette (inspired by VS Code's
Ctrl+Shift+P):

```typescript
const COMMANDS = [
  { id: 'check',          label: 'Run Permission Check',       shortcut: 'Ctrl+K' },
  { id: 'expand',         label: 'Expand Permission Tree',     shortcut: 'Ctrl+E' },
  { id: 'create-tuple',   label: 'Create Tuple',               shortcut: 'Ctrl+N' },
  { id: 'deploy-schema',  label: 'Deploy Schema',              shortcut: 'Ctrl+D' },
  { id: 'filter-type',    label: 'Filter by Type',             shortcut: 'Ctrl+F' },
  { id: 'reset-view',     label: 'Reset Graph View',           shortcut: 'Ctrl+0' },
  { id: 'toggle-sidebar', label: 'Toggle Sidebar',             shortcut: 'Ctrl+B' },
  { id: 'search',         label: 'Search Nodes',               shortcut: '/' },
  { id: 'focus-query',    label: 'Focus Query Input',          shortcut: 'Ctrl+L' },
  { id: 'export-graph',   label: 'Export Graph as SVG',        shortcut: 'Ctrl+Shift+E' },
] as const;
```

The palette is fuzzy-searchable (using a simple substring match, not
a fuzzy library — we have < 20 commands, complexity is unnecessary):

```typescript
function filterCommands(query: string, commands: Command[]): Command[] {
  if (!query) return commands;
  const lower = query.toLowerCase();
  return commands.filter(cmd =>
    cmd.label.toLowerCase().includes(lower)
  );
}
```

### 10.3 Keyboard Navigation

Full keyboard support for graph navigation:

| Key | Action |
|---|---|
| `Tab` | Cycle through nodes (order: selected → neighbors → all) |
| `Shift+Tab` | Cycle backwards |
| `Enter` | Select focused node, open detail panel |
| `Escape` | Deselect, close panels, cancel operations |
| `Arrow keys` | Navigate to adjacent nodes (follows edges) |
| `Space` | Toggle node expansion (show/hide connections) |
| `/` | Focus search input |
| `?` | Show keyboard shortcuts help |

Arrow key navigation follows the graph structure — pressing `→` from a
node selects the next connected node in the rightmost direction. This
uses angular sorting of edges relative to the current node:

```typescript
function findNodeInDirection(
  current: GraphNode,
  edges: GraphEdge[],
  direction: 'up' | 'down' | 'left' | 'right'
): GraphNode | null {
  const targetAngle = { up: -90, down: 90, left: 180, right: 0 }[direction];
  const neighbors = getNeighbors(current, edges);

  if (neighbors.length === 0) return null;

  // Sort neighbors by angular distance from target direction
  return neighbors.sort((a, b) => {
    const angleA = Math.atan2(a.y - current.y, a.x - current.x) * (180 / Math.PI);
    const angleB = Math.atan2(b.y - current.y, b.x - current.x) * (180 / Math.PI);
    return angleDifference(angleA, targetAngle) - angleDifference(angleB, targetAngle);
  })[0];
}

function angleDifference(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}
```

---

## 11. Responsive Graph Rendering

### 11.1 The Problem

A permission graph with 2000 nodes and 5000 edges cannot render at 60fps
in SVG on a mid-range laptop. The force simulation alone (Barnes-Hut with
n=2000) takes ~8ms per tick. SVG DOM manipulation for 7000 elements adds
another ~12ms. That's 20ms per frame — 50fps at best, and it drops
further during zoom/pan interactions.

### 11.2 Level of Detail (LOD)

At different zoom levels, we render different amounts of detail:

```typescript
type LODLevel = 'full' | 'reduced' | 'minimal' | 'dots';

function computeLOD(zoom: number, nodeCount: number): LODLevel {
  // High zoom, few nodes → full detail
  if (zoom > 0.8 && nodeCount < 500) return 'full';

  // Medium zoom or moderate nodes → reduced detail
  if (zoom > 0.4 && nodeCount < 1000) return 'reduced';

  // Low zoom or many nodes → minimal detail
  if (zoom > 0.2 || nodeCount < 2000) return 'minimal';

  // Very zoomed out or very many nodes → just dots
  return 'dots';
}
```

| LOD Level | Nodes | Edges | Labels |
|---|---|---|---|
| `full` | Shapes + icons + labels | Styled lines + labels + arrows | All visible |
| `reduced` | Shapes + labels | Styled lines + arrows (no labels) | Node labels only |
| `minimal` | Colored circles (no shapes) | Plain lines (no style) | None |
| `dots` | 3px colored dots | 1px gray lines | None |

The LOD transition is animated — shapes don't pop. They fade between
detail levels over 200ms.

### 11.3 Viewport Culling

Only nodes visible in the current viewport are rendered. D3's quadtree
provides O(log n) spatial queries:

```typescript
function getVisibleNodes(
  nodes: GraphNode[],
  viewport: { x: number; y: number; width: number; height: number },
  padding: number = 50
): GraphNode[] {
  const quadtree = d3.quadtree<GraphNode>()
    .x(d => d.x)
    .y(d => d.y)
    .addAll(nodes);

  const visible: GraphNode[] = [];

  quadtree.visit((node, x0, y0, x1, y1) => {
    // If this quadrant is entirely outside the viewport, skip it
    if (x0 > viewport.x + viewport.width + padding ||
        x1 < viewport.x - padding ||
        y0 > viewport.y + viewport.height + padding ||
        y1 < viewport.y - padding) {
      return true;  // don't visit children
    }

    // Check individual nodes in this quadrant
    if (!node.length && node.data) {
      const d = node.data;
      if (d.x >= viewport.x - padding &&
          d.x <= viewport.x + viewport.width + padding &&
          d.y >= viewport.y - padding &&
          d.y <= viewport.y + viewport.height + padding) {
        visible.push(d);
      }
    }

    return false;  // visit children
  });

  return visible;
}
```

An edge is visible if either endpoint is visible, OR if the edge line
intersects the viewport (a long edge connecting two off-screen nodes can
still cross the viewport).

### 11.4 Force Simulation in Web Worker

For graphs > 1000 nodes, the force simulation runs in a Web Worker:

```typescript
// graph-simulation.worker.ts
import * as d3 from 'd3-force';

let simulation: d3.Simulation<GraphNode, GraphEdge>;

self.onmessage = (event) => {
  const { type, data } = event.data;

  switch (type) {
    case 'init': {
      simulation = d3.forceSimulation(data.nodes)
        .force('charge', d3.forceManyBody().strength(-300))
        .force('link', d3.forceLink(data.edges).id((d: any) => d.id))
        .force('center', d3.forceCenter(data.width / 2, data.height / 2))
        .force('collide', d3.forceCollide().radius(30))
        .on('tick', () => {
          // Send updated positions back to main thread
          self.postMessage({
            type: 'tick',
            nodes: simulation.nodes().map(n => ({
              id: n.id, x: n.x, y: n.y,
            })),
          });
        });
      break;
    }

    case 'reheat': {
      simulation.alpha(data.alpha ?? 0.3).restart();
      break;
    }

    case 'pin': {
      const node = simulation.nodes().find(n => n.id === data.nodeId);
      if (node) {
        node.fx = data.x;
        node.fy = data.y;
      }
      break;
    }

    case 'unpin': {
      const node = simulation.nodes().find(n => n.id === data.nodeId);
      if (node) {
        node.fx = null;
        node.fy = null;
      }
      break;
    }

    case 'stop': {
      simulation.stop();
      break;
    }
  }
};
```

The main thread only handles rendering (updating SVG positions from the
worker's output). The heavy physics computation runs off the main thread.

Communication overhead (serializing node positions) is ~0.1ms for 2000
nodes — negligible compared to the simulation cost.

### 11.5 Graph Minimap

For large graphs, a minimap in the corner shows the full graph at
thumbnail scale with a viewport indicator:

```typescript
function GraphMinimap({
  nodes,
  edges,
  viewport,
  width = 200,
  height = 150,
}: MinimapProps) {
  const bounds = computeGraphBounds(nodes);
  const scale = Math.min(
    width / bounds.width,
    height / bounds.height
  ) * 0.9;  // 90% of minimap area

  return (
    <svg width={width} height={height} className="border rounded bg-zinc-900/80">
      {/* All edges as thin gray lines */}
      {edges.map(edge => (
        <line
          key={edge.id}
          x1={(edge.source.x - bounds.x) * scale}
          y1={(edge.source.y - bounds.y) * scale}
          x2={(edge.target.x - bounds.x) * scale}
          y2={(edge.target.y - bounds.y) * scale}
          stroke="#4B5563"
          strokeWidth={0.5}
        />
      ))}

      {/* All nodes as tiny colored dots */}
      {nodes.map(node => (
        <circle
          key={node.id}
          cx={(node.x - bounds.x) * scale}
          cy={(node.y - bounds.y) * scale}
          r={2}
          fill={NODE_COLORS[node.objectType]}
        />
      ))}

      {/* Viewport indicator */}
      <rect
        x={(viewport.x - bounds.x) * scale}
        y={(viewport.y - bounds.y) * scale}
        width={viewport.width * scale}
        height={viewport.height * scale}
        fill="none"
        stroke="#3B82F6"
        strokeWidth={1}
      />
    </svg>
  );
}
```

The minimap is draggable — clicking on it pans the main viewport to
that location.

---

## 12. Web Workers

We use three Web Workers to keep the main thread dedicated to rendering:

### 12.1 Force Simulation Worker

Covered in Section 11.4. Handles all physics computation for graphs
above 1000 nodes.

### 12.2 Schema Validation Worker

The schema editor's linter runs validation in a worker:

```typescript
// schema-validation.worker.ts
import { parseSchema } from '../lib/schema-parser';
import { validateSchema } from '../lib/schema-validator';

self.onmessage = (event) => {
  const { type, text } = event.data;

  if (type === 'validate') {
    const parseResult = parseSchema(text);
    const diagnostics = [];

    if (parseResult.errors.length > 0) {
      diagnostics.push(...parseResult.errors.map(toDiagnostic));
    } else {
      const validationResult = validateSchema(parseResult.ast);
      diagnostics.push(...validationResult.errors.map(toDiagnostic));
      diagnostics.push(...validationResult.warnings.map(toWarningDiagnostic));
    }

    self.postMessage({ type: 'validation_result', diagnostics });
  }
};
```

### 12.3 Diff Computation Worker

The "What if?" diff engine computes set differences, which can be
expensive for large expand trees:

```typescript
// diff.worker.ts
self.onmessage = (event) => {
  const { type, before, after } = event.data;

  if (type === 'compute_diff') {
    const beforeSubjects = flattenExpandTree(before);
    const afterSubjects = flattenExpandTree(after);

    self.postMessage({
      type: 'diff_result',
      gained: [...setDifference(afterSubjects, beforeSubjects)],
      lost: [...setDifference(beforeSubjects, afterSubjects)],
      unchanged: [...setIntersection(beforeSubjects, afterSubjects)],
    });
  }
};
```

### 12.4 Why Not SharedArrayBuffer?

For the force simulation, we could use `SharedArrayBuffer` to avoid
serialization overhead. We don't because:

1. **SAB requires `Cross-Origin-Isolation` headers**
   (`Cross-Origin-Embedder-Policy: require-corp` and
   `Cross-Origin-Opener-Policy: same-origin`). These headers break
   third-party integrations (Google Fonts, CDN-served assets) unless
   each resource opts in with `Cross-Origin-Resource-Policy: cross-origin`.
2. **The serialization overhead is negligible.** For 2000 nodes, we
   serialize ~50kb of position data per tick. `structuredClone` handles
   this in < 0.1ms.
3. **The complexity isn't worth it.** SAB requires manual synchronization
   (Atomics, mutexes). For a dashboard, not a real-time game, the
   `postMessage` pattern is simpler and sufficient.

---

## 13. Accessibility

### 13.1 Standards

We target [WCAG 2.1 Level AA](https://www.w3.org/WAI/WCAG21/quickref/).
The graph visualization is the primary challenge — SVG graphs are
inherently visual. Our approach:

### 13.2 Screen Reader Support

The SVG graph has ARIA annotations:

```typescript
function renderAccessibleGraph(svg: SVGSVGElement, nodes: GraphNode[], edges: GraphEdge[]) {
  // SVG is a live region — changes are announced
  svg.setAttribute('role', 'application');
  svg.setAttribute('aria-label', 'Permission relationship graph');
  svg.setAttribute('aria-live', 'polite');

  // Each node is labeled with its type, name, and connection count
  for (const node of nodes) {
    const group = svg.querySelector(`[data-node-id="${node.id}"]`);
    if (!group) continue;

    const connections = edges.filter(
      e => e.source.id === node.id || e.target.id === node.id
    ).length;

    group.setAttribute('role', 'button');
    group.setAttribute('tabindex', '0');
    group.setAttribute('aria-label',
      `${node.objectType} ${node.label}, ${connections} connections`
    );
  }
}
```

### 13.3 Traversal Animation Accessibility

When a permission check animation plays, we announce each step:

```typescript
function announceTraversalStep(step: TraversalStep) {
  const announcement = document.getElementById('traversal-announcer');
  if (!announcement) return;

  const messages: Record<string, string> = {
    check: `Checking ${step.detail}`,
    relation_lookup: `Looking up relation: ${step.detail}`,
    subject_set_resolve: `Resolving subject set: ${step.detail}`,
    union_branch: `Evaluating union branch: ${step.detail}`,
    short_circuit: `Short circuit: ${step.detail}`,
  };

  // aria-live="assertive" announces immediately
  announcement.textContent = messages[step.type] || step.detail;
}
```

The announcer is a visually hidden `aria-live` region:

```html
<div
  id="traversal-announcer"
  role="status"
  aria-live="assertive"
  aria-atomic="true"
  class="sr-only"
></div>
```

### 13.4 Alternative Text View

For users who cannot interact with the visual graph, we provide a
text-based alternative:

```typescript
function GraphTextView({ nodes, edges }: GraphTextViewProps) {
  const grouped = groupBy(nodes, 'objectType');

  return (
    <div role="tree" aria-label="Permission graph (text view)">
      {Object.entries(grouped).map(([type, typeNodes]) => (
        <div key={type} role="treeitem" aria-expanded="true">
          <h3>{type} ({typeNodes.length})</h3>
          <ul>
            {typeNodes.map(node => (
              <li key={node.id}>
                <strong>{node.label}</strong>
                <ul>
                  {getEdgesForNode(node.id, edges).map(edge => (
                    <li key={edge.id}>
                      {edge.relation} → {edge.target.label}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
```

This is toggled with `Ctrl+Shift+T` (Text view) and persisted in the
UI store. The text view shows the same data as the graph but in an
accessible tree structure.

### 13.5 Reduced Motion

For users with `prefers-reduced-motion`, we skip animations:

```typescript
function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReduced(mq.matches);
    const handler = (e: MediaQueryListEvent) => setReduced(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  return reduced;
}

// In the traversal animation:
async function animateTraversal(trace: TraversalTrace, graph: GraphController) {
  if (useReducedMotion()) {
    // Skip animation — just show the final state immediately
    for (const step of flattenSteps(trace.steps)) {
      graph.markNode(step.nodeId, step.result === 'ALLOW'
        ? TRAVERSAL_COLORS.allowed
        : TRAVERSAL_COLORS.denied
      );
      if (step.edgeId) {
        graph.markEdge(step.edgeId, TRAVERSAL_COLORS.active);
      }
    }
    return;
  }

  // Full animation (as described in Section 5)
  // ...
}
```

### 13.6 Focus Management

All modals and panels trap focus correctly:

```typescript
function useFocusTrap(containerRef: RefObject<HTMLElement>, isOpen: boolean) {
  useEffect(() => {
    if (!isOpen || !containerRef.current) return;

    const container = containerRef.current;
    const focusableElements = container.querySelectorAll<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    );
    const first = focusableElements[0];
    const last = focusableElements[focusableElements.length - 1];

    // Focus the first element
    first?.focus();

    function handleKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Tab') return;

      if (e.shiftKey) {
        if (document.activeElement === first) {
          e.preventDefault();
          last?.focus();
        }
      } else {
        if (document.activeElement === last) {
          e.preventDefault();
          first?.focus();
        }
      }
    }

    container.addEventListener('keydown', handleKeyDown);
    return () => container.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, containerRef]);
}
```

---

## 14. State Architecture

### 14.1 The Split: Server State vs Client State

This is the most common mistake in React state management: duplicating
server data in client stores. We enforce a clean split.

**TanStack Query** owns all server state:
- Tuples (fetched from `/api/v1/tuples`)
- Schema (fetched from `/api/v1/schema`)
- Audit log (fetched from `/api/v1/audit`)
- User data (fetched from `/api/v1/users/me`)
- Check results (fetched from `/api/v1/check`)
- Expand results (fetched from `/api/v1/expand`)

TanStack Query handles caching, background refetching, optimistic
updates, pagination, and stale-while-revalidate. We never write
`useState` for data that comes from the server.

**Zustand** owns all client state:
- Graph selection (which node/edge is selected)
- Graph filters (which types/relations are visible)
- Traversal animation state (current step, playing/paused)
- UI preferences (sidebar, theme, query history)
- Auth tokens (in-memory only, not persisted to localStorage)

### 14.2 Zustand Store Design

Three stores, each small enough to understand at a glance:

```typescript
// stores/graph-store.ts
import { create } from 'zustand';

type GraphState = {
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  filters: {
    visibleTypes: Set<string>;
    visibleRelations: Set<string>;
    searchQuery: string;
  };
  traversal: {
    trace: TraversalTrace | null;
    isPlaying: boolean;
    currentStepIndex: number;
    speed: number;  // multiplier: 0.5, 1, 2, 4
  };
  pinnedNodes: Set<string>;
};

type GraphActions = {
  selectNode: (id: string | null) => void;
  selectEdge: (id: string | null) => void;
  toggleTypeFilter: (type: string) => void;
  toggleRelationFilter: (relation: string) => void;
  setSearchQuery: (query: string) => void;
  setTraversal: (trace: TraversalTrace | null) => void;
  playTraversal: () => void;
  pauseTraversal: () => void;
  setTraversalSpeed: (speed: number) => void;
  stepForward: () => void;
  stepBackward: () => void;
  pinNode: (id: string) => void;
  unpinNode: (id: string) => void;
};

export const useGraphStore = create<GraphState & GraphActions>((set) => ({
  selectedNodeId: null,
  selectedEdgeId: null,
  filters: {
    visibleTypes: new Set(['user', 'team', 'org', 'document', 'folder']),
    visibleRelations: new Set(),  // empty = show all
    searchQuery: '',
  },
  traversal: {
    trace: null,
    isPlaying: false,
    currentStepIndex: 0,
    speed: 1,
  },
  pinnedNodes: new Set(),

  selectNode: (id) => set({ selectedNodeId: id, selectedEdgeId: null }),
  selectEdge: (id) => set({ selectedEdgeId: id, selectedNodeId: null }),

  toggleTypeFilter: (type) => set((state) => {
    const next = new Set(state.filters.visibleTypes);
    if (next.has(type)) next.delete(type);
    else next.add(type);
    return { filters: { ...state.filters, visibleTypes: next } };
  }),

  toggleRelationFilter: (relation) => set((state) => {
    const next = new Set(state.filters.visibleRelations);
    if (next.has(relation)) next.delete(relation);
    else next.add(relation);
    return { filters: { ...state.filters, visibleRelations: next } };
  }),

  setSearchQuery: (query) => set((state) => ({
    filters: { ...state.filters, searchQuery: query },
  })),

  setTraversal: (trace) => set({
    traversal: { trace, isPlaying: false, currentStepIndex: 0, speed: 1 },
  }),

  playTraversal: () => set((state) => ({
    traversal: { ...state.traversal, isPlaying: true },
  })),

  pauseTraversal: () => set((state) => ({
    traversal: { ...state.traversal, isPlaying: false },
  })),

  setTraversalSpeed: (speed) => set((state) => ({
    traversal: { ...state.traversal, speed },
  })),

  stepForward: () => set((state) => ({
    traversal: {
      ...state.traversal,
      currentStepIndex: Math.min(
        state.traversal.currentStepIndex + 1,
        countSteps(state.traversal.trace) - 1
      ),
    },
  })),

  stepBackward: () => set((state) => ({
    traversal: {
      ...state.traversal,
      currentStepIndex: Math.max(state.traversal.currentStepIndex - 1, 0),
    },
  })),

  pinNode: (id) => set((state) => {
    const next = new Set(state.pinnedNodes);
    next.add(id);
    return { pinnedNodes: next };
  }),

  unpinNode: (id) => set((state) => {
    const next = new Set(state.pinnedNodes);
    next.delete(id);
    return { pinnedNodes: next };
  }),
}));
```

### 14.3 Selectors and Performance

Zustand re-renders components only when the selected slice changes. We
use selectors to prevent unnecessary renders:

```typescript
// Only re-renders when selectedNodeId changes, not when filters or traversal change
const selectedNodeId = useGraphStore((state) => state.selectedNodeId);

// Derived selector with shallow equality check
import { shallow } from 'zustand/shallow';

const { visibleTypes, searchQuery } = useGraphStore(
  (state) => ({
    visibleTypes: state.filters.visibleTypes,
    searchQuery: state.filters.searchQuery,
  }),
  shallow
);
```

The `shallow` comparator prevents re-renders when the object reference
changes but the values haven't. Without it, every store update would
re-render every component that selects an object.

### 14.4 Auth Token Storage

Tokens are stored in Zustand (in-memory) only. Not `localStorage`,
not cookies. This is a deliberate security decision:

- **`localStorage` is accessible to any JS on the page** — an XSS
  vulnerability leaks all tokens. Our tokens live only in the JS heap.
  If the page reloads, the user re-authenticates (or we use a
  `httpOnly` cookie for the refresh token).
- **The refresh token goes in an `httpOnly` cookie** — not accessible
  to JavaScript. The backend sets it:
  ```
  Set-Cookie: refresh_token=...; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/auth/refresh
  ```
- **The access token lives in Zustand** — sent as `Authorization: Bearer`
  header. Short-lived (15 minutes). If the tab closes, it's gone.

This follows the
[OWASP Token Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/JSON_Web_Token_for_Java_Cheat_Sheet.html#token-storage-on-client-side):
access tokens in memory, refresh tokens in httpOnly cookies.

---

## 15. Performance Budget

### 15.1 Core Web Vitals Targets

| Metric | Target | Strategy |
|---|---|---|
| LCP (Largest Contentful Paint) | < 1.5s | SSR the shell, stream graph data |
| FID (First Input Delay) | < 100ms | No blocking JS in critical path |
| CLS (Cumulative Layout Shift) | < 0.05 | Reserved space for graph container |
| INP (Interaction to Next Paint) | < 200ms | Off-thread simulation, surgical DOM updates |

### 15.2 Bundle Splitting Strategy

```typescript
// next.config.ts
const nextConfig = {
  experimental: {
    optimizePackageImports: ['d3-force', 'd3-selection', 'd3-transition', 'd3-zoom'],
  },
};
```

Route-level code splitting:

| Route | Critical JS | Lazy-loaded |
|---|---|---|
| `/graph` | D3 modules (~25kb) | — |
| `/playground` | Query form (~5kb) | D3 for inline graph (~25kb) |
| `/schema` | — | CodeMirror (~45kb) |
| `/audit` | DataTable (~8kb) | Export module (~3kb) |
| `/settings` | Forms (~4kb) | QR code generator for MFA (~12kb) |
| `/(auth)/*` | Auth forms (~3kb) | — |

```typescript
// Lazy load CodeMirror on the schema page only
import dynamic from 'next/dynamic';

const SchemaEditor = dynamic(
  () => import('@/components/schema-editor/SchemaEditor'),
  {
    ssr: false,  // CodeMirror requires DOM
    loading: () => <EditorSkeleton />,
  }
);
```

### 15.3 D3 Tree-Shaking

D3 is modular. We import only what we use:

```typescript
// YES — ~25kb gzipped
import { forceSimulation, forceManyBody, forceLink, forceCenter, forceCollide }
  from 'd3-force';
import { select, selectAll } from 'd3-selection';
import { transition } from 'd3-transition';
import { zoom, zoomIdentity } from 'd3-zoom';
import { quadtree } from 'd3-quadtree';
import { drag } from 'd3-drag';

// NO — ~80kb gzipped
import * as d3 from 'd3';
```

### 15.4 Image and Font Budget

- **Fonts:** Inter (variable font) — single file, ~100kb, loaded with
  `font-display: swap`. No layout shift because the graph area doesn't
  use text-heavy content.
- **Icons:** [Lucide](https://lucide.dev/) — tree-shakeable SVG icons.
  Only imported icons are bundled.
- **No images.** The graph is SVG. The UI is components. There are no
  raster images to optimize.

### 15.5 Total Budget

| Asset | Gzipped Size | Notes |
|---|---|---|
| Framework (Next.js + React) | ~85kb | Unavoidable base cost |
| D3 modules | ~25kb | Force, selection, transition, zoom, quadtree, drag |
| Zustand | ~1kb | Minimal state management |
| TanStack Query | ~12kb | Data fetching |
| Tailwind CSS | ~10kb | Purged, only used utilities |
| Application code | ~40kb | Components, hooks, stores, lib |
| **Total initial** | **~173kb** | Under 200kb target |
| CodeMirror (lazy) | ~45kb | Loaded on `/schema` only |
| QR code (lazy) | ~12kb | Loaded on `/settings` MFA only |

---

## 16. The Demo Sequence

This is how you show this off. Three minutes. No slides. Just the app.

### Act 1: The Graph (60 seconds)

Open the app. The force-directed graph loads with ~30 nodes — users,
teams, documents, folders. Nodes are bouncing into position. The physics
feel real because they ARE real (Verlet integration, not random tweening).

Point out the visual encoding: "Circles are users. Hexagons are teams.
Green rectangles are documents. The solid lines are direct relationships.
The dashed lines are indirect — subject sets."

Drag a node. The graph reacts — connected nodes follow, springs stretch,
the simulation reheats. Release. It settles.

### Act 2: The Check (60 seconds)

Open the permission playground. Type: `Can user:alice edit document:budget?`

Hit Check. The graph comes alive. Watch:
1. The `document:budget` node pulses blue
2. The engine evaluates `edit = owner + editor`
3. The `owner` branch checks — no direct tuple — DENY (red flash)
4. The `editor` branch checks — finds `team:finance#member` — dashed
   edge traces to `team:finance`
5. Recurse into `team:finance.member` — finds `user:alice` — ALLOW
   (green pulse propagates back up the chain)

The whole thing takes 3 seconds. The result panel shows: ALLOW, depth 3,
latency 4.2ms.

Now the killer: "What if I remove team:finance#member from the editor
relation?" Hit the Diff button. The diff engine shows: "user:alice and
user:dave lose edit access. user:bob is unaffected (direct tuple)."

### Act 3: The Schema (60 seconds)

Open the schema editor. The DSL is syntax-highlighted with the same
colors as the graph (blue types, green relations, amber permissions).

Type a new relation. Autocomplete suggests valid types. Intentionally
type an invalid reference — a red underline appears instantly with the
error message.

Deploy the schema. The diff view shows exactly what changed. The graph
updates via WebSocket — new nodes and edges animate in.

### The Closer

"The backend is a Google Zanzibar implementation — recursive graph
traversal, set algebra, consistency tokens, append-only changelog. The
frontend makes it tangible. Every check you saw animated is the actual
algorithm running — not a mock. The physics are real Verlet integration.
The code editor is a custom Lezer grammar. The diff engine runs expand
in a rolled-back transaction to show you the future without changing the
present."

No one else in the interview pipeline built this.

---

Previous: [06c — E2E & Load Testing](./06c-e2e-and-load-testing.md) | Next: [08 — Development Flow](./08-development-flow.md)
