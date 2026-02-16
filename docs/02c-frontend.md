# Frontend Architecture — Deep Dive

This document covers the frontend: the graph visualization, permission
query playground, schema editor, audit timeline, and auth UI. The
frontend is the showpiece — it makes the Zanzibar engine tangible and
demonstrable.

---

## 1. Design Goals

1. **The graph IS the UI.** The force-directed graph is not a secondary
   view — it's the primary interface. Users interact with permissions by
   interacting with the graph.
2. **Every check is visual.** When you run a permission query, the graph
   animates the traversal path in real-time. You SEE the algorithm work.
3. **Real-time.** Tuple changes from any source (API, another user)
   propagate to the graph via WebSocket. No manual refresh.
4. **No dumbing down.** The UI shows technical details (resolution depth,
   latency, traversal path, set operations) alongside the visual. This
   is a tool for engineers, not a marketing page.

---

## 2. Tech Stack

| Concern | Technology | Why |
|---|---|---|
| Framework | [Next.js 15](https://nextjs.org/docs) (App Router) | SSR for initial load, client-side for interactions. React Server Components for static content. |
| Language | TypeScript | Shared types with backend, compile-time safety |
| Styling | [Tailwind CSS v4](https://tailwindcss.com) | Utility-first, zero runtime CSS overhead |
| Components | [shadcn/ui](https://ui.shadcn.com) | Accessible, unstyled primitives. Radix under the hood. We own the code. |
| Graph | [D3.js](https://d3js.org) (force simulation) | Full control over rendering, animation, interaction. No graph library abstraction hiding the math. |
| Canvas | SVG (via D3) | Resolution-independent, CSS-stylable, DOM-selectable for animation |
| Code Editor | [CodeMirror 6](https://codemirror.net/6/) | Custom language mode for schema DSL, inline validation, syntax highlighting |
| State | [Zustand](https://github.com/pmndrs/zustand) | Minimal API, no providers/reducers boilerplate, compatible with React 19 |
| Data Fetching | [TanStack Query v5](https://tanstack.com/query) | Caching, background refetch, optimistic updates, WebSocket integration |
| WebSocket | Native WebSocket + reconnection logic | Live tuple change feed from the backend |
| Animation | [D3 transitions](https://d3js.org/d3-transition) + CSS | Graph traversal animation, node highlighting, edge tracing |

### Why D3 Instead of a Graph Library?

Libraries like [React Flow](https://reactflow.dev/),
[Cytoscape.js](https://js.cytoscape.org/), or
[vis.js](https://visjs.org/) provide high-level graph components. We
don't use them because:

1. **Animation control.** The traversal animation (highlighting nodes
   and edges in sequence as the check algorithm resolves) requires
   frame-level control over what's rendered and when. Graph libraries
   abstract away the render loop.

2. **Custom rendering.** Nodes aren't just circles with labels. They
   encode type (user/team/document/folder), relation labels on edges,
   subject set indirection markers, and permission computation results.
   Achieving this with a graph library means fighting its abstraction.

3. **Force simulation tuning.** The layout algorithm (how nodes arrange
   themselves) needs custom forces: users gravitate toward teams, teams
   toward orgs, documents toward folders. D3's
   [force simulation](https://d3js.org/d3-force) exposes every parameter.

4. **Performance.** D3 operates on the DOM directly. No virtual DOM
   diff for the graph — updates are surgical. For a graph with 500+
   nodes, this matters.

The tradeoff: more code to write. The graph component is ~800 lines.
A graph library would be ~200 lines but wouldn't support the traversal
animation that makes the demo compelling.

---

## 3. Application Structure

```
frontend/
├── src/
│   ├── app/                              # Next.js App Router
│   │   ├── layout.tsx                    # Root layout, providers
│   │   ├── page.tsx                      # Landing → redirect to /graph
│   │   ├── (auth)/                       # Auth pages (no sidebar)
│   │   │   ├── login/page.tsx
│   │   │   ├── register/page.tsx
│   │   │   └── mfa/page.tsx
│   │   ├── (dashboard)/                  # Authenticated pages (with sidebar)
│   │   │   ├── layout.tsx                # Sidebar + header layout
│   │   │   ├── graph/page.tsx            # Graph visualization (main view)
│   │   │   ├── playground/page.tsx       # Permission query playground
│   │   │   ├── schema/page.tsx           # Schema editor
│   │   │   ├── tuples/page.tsx           # Tuple browser (table view)
│   │   │   ├── audit/page.tsx            # Audit log timeline
│   │   │   ├── users/page.tsx            # User management
│   │   │   └── settings/page.tsx         # API keys, MFA, profile
│   │
│   ├── components/
│   │   ├── graph/
│   │   │   ├── ForceGraph.tsx            # Main D3 force-directed graph
│   │   │   ├── GraphControls.tsx         # Zoom, pan, filter, layout controls
│   │   │   ├── NodeRenderer.tsx          # Node appearance by type
│   │   │   ├── EdgeRenderer.tsx          # Edge labels, arrow markers
│   │   │   ├── TraversalAnimator.tsx     # Check result path animation
│   │   │   ├── GraphLegend.tsx           # Color/shape legend
│   │   │   └── GraphMinimap.tsx          # Overview minimap for large graphs
│   │   │
│   │   ├── playground/
│   │   │   ├── QueryInput.tsx            # Permission check form
│   │   │   ├── ResultPanel.tsx           # ALLOW/DENY result + details
│   │   │   ├── ExpandTree.tsx            # Expand API result tree view
│   │   │   ├── ResolutionPath.tsx        # Step-by-step traversal breakdown
│   │   │   └── DiffPreview.tsx           # "What changes if I remove this tuple?"
│   │   │
│   │   ├── schema-editor/
│   │   │   ├── SchemaEditor.tsx          # CodeMirror instance
│   │   │   ├── SchemaDSLMode.tsx         # Custom CodeMirror language mode
│   │   │   ├── SchemaValidator.tsx       # Real-time validation + error markers
│   │   │   ├── SchemaPreview.tsx         # Visual preview of parsed schema
│   │   │   └── SchemaDiff.tsx            # Diff between current and proposed schema
│   │   │
│   │   ├── audit/
│   │   │   ├── AuditTimeline.tsx         # Chronological event stream
│   │   │   ├── AuditFilters.tsx          # Filter by actor, action, object, time
│   │   │   ├── AuditDetail.tsx           # Expanded view of single event
│   │   │   └── AuditExport.tsx           # Export filtered results as CSV/JSON
│   │   │
│   │   ├── auth/
│   │   │   ├── LoginForm.tsx             # Email + password
│   │   │   ├── MFAInput.tsx              # 6-digit TOTP code input
│   │   │   ├── RegisterForm.tsx          # Registration form
│   │   │   ├── APIKeyManager.tsx         # Create, view, revoke API keys
│   │   │   └── SessionList.tsx           # View + revoke active sessions
│   │   │
│   │   └── shared/
│   │       ├── Sidebar.tsx               # Navigation sidebar
│   │       ├── Header.tsx                # Top bar with user menu
│   │       ├── DataTable.tsx             # Generic sortable/filterable table
│   │       └── EmptyState.tsx            # No data illustrations
│   │
│   ├── hooks/
│   │   ├── useGraph.ts                   # Graph data fetching + WebSocket sync
│   │   ├── useCheck.ts                   # Permission check mutation
│   │   ├── useExpand.ts                  # Expand query
│   │   ├── useSchema.ts                  # Schema load/update
│   │   ├── useTuples.ts                  # Tuple CRUD operations
│   │   ├── useAudit.ts                   # Audit log queries
│   │   ├── useAuth.ts                    # Login, logout, refresh
│   │   └── useWebSocket.ts              # WebSocket connection + reconnection
│   │
│   ├── lib/
│   │   ├── api.ts                        # Typed API client (fetch wrapper)
│   │   ├── ws.ts                         # WebSocket client with reconnection
│   │   ├── graph-layout.ts              # Custom D3 force parameters
│   │   └── schema-language.ts           # CodeMirror language definition
│   │
│   └── stores/
│       ├── graph-store.ts               # Graph state: nodes, edges, selected
│       ├── auth-store.ts                # Auth state: user, tokens, session
│       └── ui-store.ts                  # UI state: sidebar open, theme, filters
│
├── public/
│   └── ...
├── next.config.ts
├── tailwind.config.ts
└── tsconfig.json
```

---

## 4. The Graph Visualization

The centerpiece. A force-directed graph where:
- **Nodes** are objects (users, teams, documents, folders, orgs)
- **Edges** are relation tuples (owner, editor, member, parent)
- **Colors** encode object type
- **Edge labels** show the relation name
- **Animations** show permission resolution in real-time

### Node Types and Visual Encoding

```
┌──────────┬──────────┬──────────────────────────────┐
│ Type     │ Shape    │ Color                        │
├──────────┼──────────┼──────────────────────────────┤
│ user     │ Circle   │ Blue (#3B82F6)               │
│ team     │ Hexagon  │ Purple (#8B5CF6)             │
│ org      │ Diamond  │ Amber (#F59E0B)              │
│ document │ Rounded  │ Green (#10B981)              │
│          │ rect     │                              │
│ folder   │ Folder   │ Slate (#64748B)              │
│          │ icon     │                              │
└──────────┴──────────┴──────────────────────────────┘
```

Edge styling:
- **Direct user references** → solid line
- **Subject set references** → dashed line (indicates indirection)
- **Arrow operator traversals** → dotted line with arrow marker
- **Edge label** → relation name centered on the edge

### Force Simulation Parameters

```typescript
const simulation = d3.forceSimulation(nodes)
  // Nodes repel each other
  .force('charge', d3.forceManyBody()
    .strength(-300)
    .distanceMax(500)
  )
  // Edges pull connected nodes together
  .force('link', d3.forceLink(edges)
    .id(d => d.id)
    .distance(d => {
      // Structural relations (parent, member) are shorter
      if (['parent', 'member', 'owner'].includes(d.relation)) return 80;
      // Permission relations are longer (more visual separation)
      return 150;
    })
  )
  // Type-based clustering: same types gravitate together
  .force('cluster', forceCluster()
    .centers(typeCenters)
    .strength(0.3)
  )
  // Center gravity prevents drift
  .force('center', d3.forceCenter(width / 2, height / 2))
  // Prevent node overlap
  .force('collide', d3.forceCollide()
    .radius(d => nodeRadius(d) + 10)
  );
```

The `forceCluster` is a custom force that nudges nodes of the same type
toward cluster centers. This creates visual groupings (all users in one
area, all documents in another) without forcing a rigid layout.

### Traversal Animation

When the user runs a permission check, the graph animates the resolution
path:

```typescript
async function animateTraversal(
  path: TraversalStep[],
  graph: GraphInstance
): Promise<void> {
  for (const step of path) {
    // 1. Highlight the current node (pulse animation)
    graph.highlightNode(step.nodeId, {
      color: step.result === 'ALLOW' ? '#10B981' : '#EF4444',
      duration: 400,
    });

    // 2. If there's an edge to the next step, trace it
    if (step.edgeId) {
      await graph.traceEdge(step.edgeId, {
        color: '#3B82F6',
        duration: 300,
        dash: step.isSubjectSet ? true : false,
      });
    }

    // 3. Pause between steps (user can see each hop)
    await delay(200);
  }

  // 4. Final result: pulse the starting node green or red
  graph.pulseNode(path[0].nodeId, {
    color: path[path.length - 1].result === 'ALLOW' ? '#10B981' : '#EF4444',
    duration: 800,
    rings: 3,
  });
}
```

The traversal data comes from the Expand API, which returns the full
resolution tree with metadata about which nodes and edges were visited.

### Interaction

| Action | Result |
|---|---|
| Click node | Select node, show details panel (type, ID, relations) |
| Click edge | Show tuple details, option to delete |
| Drag node | Reposition (simulation pauses for that node) |
| Double-click empty space | Create new tuple (opens form) |
| Scroll wheel | Zoom in/out |
| Drag background | Pan |
| Right-click node | Context menu: "Check from here", "Expand", "Delete" |
| Keyboard: `/` | Focus the query input |
| Keyboard: `Escape` | Deselect, close panels |

---

## 5. Permission Query Playground

A dedicated page (also embeddable as a panel alongside the graph) for
running permission queries interactively.

### Layout

```
┌─────────────────────────────────────────────────────────────┐
│  ┌──────────────────────────────────────────────────────┐   │
│  │  Can  [user:alice ▾]  [edit ▾]  [document:budget ▾]  │   │
│  │                                          [▶ Check]   │   │
│  └──────────────────────────────────────────────────────┘   │
│                                                             │
│  ┌─────────────────────┐  ┌──────────────────────────────┐  │
│  │     RESULT          │  │   RESOLUTION PATH            │  │
│  │                     │  │                              │  │
│  │   ✓ ALLOWED         │  │  1. document:budget.edit     │  │
│  │                     │  │     = owner + editor         │  │
│  │   Depth: 3          │  │                              │  │
│  │   Latency: 4.2ms    │  │  2. Check: owner             │  │
│  │   Cached: no        │  │     → No direct tuple       │  │
│  │                     │  │     → DENY                   │  │
│  │                     │  │                              │  │
│  │                     │  │  3. Check: editor             │  │
│  │                     │  │     → Found: team:finance    │  │
│  │                     │  │       #member                │  │
│  │                     │  │                              │  │
│  │                     │  │  4. Recurse: team:finance    │  │
│  │                     │  │     .member                  │  │
│  │                     │  │     → Found: user:alice      │  │
│  │                     │  │     → ALLOW ✓                │  │
│  └─────────────────────┘  └──────────────────────────────┘  │
│                                                             │
│  ┌──────────────────────────────────────────────────────┐   │
│  │   EXPAND TREE                                        │   │
│  │                                                      │   │
│  │   view (union)                                       │   │
│  │   ├── owner: [user:alice]                            │   │
│  │   ├── editor: [user:bob, team:finance#member]        │   │
│  │   │   └── team:finance.member: [alice, dave]         │   │
│  │   ├── viewer: [user:charlie]                         │   │
│  │   └── parent->view                                   │   │
│  │       └── folder:reports.view                        │   │
│  │           ├── owner: []                              │   │
│  │           └── viewer: [user:charlie]                 │   │
│  └──────────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────┘
```

The dropdowns are autocomplete-enabled — they query the API for existing
objects, relations, and subjects as you type.

### Diff Preview

The "What if?" feature. Before making a change, preview its impact:

```
"What happens if I remove team:finance#member from document:budget.editor?"

Affected users:
  - user:alice → loses edit access (was granted via team:finance)
  - user:dave  → loses edit access (was granted via team:finance)

user:bob → NOT affected (has direct editor tuple)
```

This runs the Expand API on the current state and on the hypothetical
state (with the tuple removed), then diffs the resolved subject sets.

---

## 6. Schema Editor

A full code editor for the schema DSL, with:

### CodeMirror Language Mode

Custom CodeMirror 6 language extension that provides:
- **Syntax highlighting**: keywords (`definition`, `relation`,
  `permission`), types, operators (`+`, `-`, `&`, `->`), comments
- **Auto-completion**: type names, relation names, permission names
  (context-aware — only suggests valid references)
- **Inline validation**: red underlines on errors (undefined types,
  invalid relations), tooltip with error message
- **Bracket matching**: highlight matching `{}`
- **Folding**: collapse definition bodies

```typescript
// CodeMirror language definition (simplified)
const schemaDSL = LRLanguage.define({
  parser: schemaParser.configure({
    props: [
      styleTags({
        Definition: t.keyword,
        Relation: t.keyword,
        Permission: t.keyword,
        TypeName: t.typeName,
        RelationName: t.propertyName,
        Operator: t.operator,
        Comment: t.comment,
      }),
    ],
  }),
});
```

### Validation Feedback

As the user types, the schema is parsed in a Web Worker (to avoid
blocking the UI). Errors are displayed as:
1. Red underline on the offending token
2. Error message in a diagnostics panel below the editor
3. Gutter marker (red dot) on the error line

### Deploy Flow

```
Edit schema → Validate (local) → Preview diff → Deploy → Backend validates → Active
```

The "Preview diff" step shows:
- Which types/relations/permissions changed
- Which existing tuples would become invalid under the new schema
- Which checks would return different results

This prevents accidentally breaking existing permissions by deploying
a schema change.

---

## 7. Audit Timeline

A chronological view of all system events:

```
┌───────────────────────────────────────────────────────────────────┐
│  Timeline                                    [Filter ▾] [Export]  │
│                                                                   │
│  ● 09:15:32  user:eve  WROTE tuple                               │
│  │           (document:budget, editor, team:finance#member)       │
│  │           txn: 100425                                          │
│  │                                                                │
│  ● 09:15:28  user:eve  DELETED tuple                             │
│  │           (document:budget, viewer, user:bob)                  │
│  │           txn: 100424                                          │
│  │                                                                │
│  ● 09:14:55  user:alice  CHECK                                   │
│  │           document:budget.edit → ALLOW                         │
│  │           depth: 3, latency: 4.2ms                             │
│  │                                                                │
│  ● 09:14:30  user:alice  LOGIN                                   │
│  │           success, MFA: verified, IP: 192.168.1.42             │
│  │                                                                │
│  ● 09:14:25  user:alice  MFA_VERIFY                              │
│  │           method: totp, success                                │
│  │                                                                │
│  ● 09:14:20  user:alice  LOGIN_ATTEMPT                           │
│  │           success (password), MFA required                     │
│                                                                   │
└───────────────────────────────────────────────────────────────────┘
```

### Filtering

- **By actor**: show events from a specific user
- **By action**: WRITE, DELETE, CHECK, LOGIN, etc.
- **By object**: all events related to `document:budget`
- **By time range**: last hour, last day, custom range
- **By result**: show only failures, show only successes

Filters map directly to SQL WHERE clauses on the changelog and audit
log tables. Heavy filtering uses the GIN index on the `metadata` JSONB
column.

### Export

Filtered results can be exported as CSV or JSON for compliance reporting.
The export includes all fields including metadata.

---

## 8. WebSocket Integration

The frontend maintains a persistent WebSocket connection for live
updates.

### Connection Lifecycle

```typescript
class WebSocketManager {
  private ws: WebSocket | null = null;
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 10;
  private baseDelay = 1000; // ms

  connect(url: string, token: string): void {
    this.ws = new WebSocket(`${url}?token=${token}`);

    this.ws.onopen = () => {
      this.reconnectAttempts = 0;
      this.subscribe(['tuple_changes', 'schema_changes']);
    };

    this.ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      this.handleMessage(message);
    };

    this.ws.onclose = () => {
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.reconnectAttempts >= this.maxReconnectAttempts) return;

    // Exponential backoff with jitter
    const delay = this.baseDelay * Math.pow(2, this.reconnectAttempts)
      + Math.random() * 1000;
    this.reconnectAttempts++;

    setTimeout(() => this.connect(this.url, this.token), delay);
  }
}
```

### Message Types

```typescript
type WSMessage =
  | { type: 'tuple_written';  tuple: Tuple; actor: string; txn_id: string }
  | { type: 'tuple_deleted';  tuple: Tuple; actor: string; txn_id: string }
  | { type: 'schema_updated'; version: number; actor: string }
  | { type: 'user_connected'; userId: string }  // presence
  | { type: 'user_disconnected'; userId: string };
```

### Graph Update on Tuple Change

When a `tuple_written` message arrives:

1. Add the new node(s) if they don't exist (object + subject)
2. Add the new edge (object → subject, labeled with relation)
3. Restart the force simulation (new nodes need positioning)
4. Briefly highlight the new edge (green flash, 2 seconds)

When a `tuple_deleted` message arrives:

1. Remove the edge
2. If either node has no remaining edges, remove it
3. Restart the simulation
4. Briefly highlight where the edge was (red flash, 2 seconds)

The graph never does a full reload. All updates are incremental.

---

## 9. State Management

Three Zustand stores, each owning a specific domain:

### Graph Store

```typescript
type GraphStore = {
  nodes: Map<string, GraphNode>;
  edges: Map<string, GraphEdge>;
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  filters: {
    types: Set<string>;      // which object types to show
    relations: Set<string>;   // which relation types to show
  };
  traversalPath: TraversalStep[] | null;  // active check animation

  // Actions
  addNode: (node: GraphNode) => void;
  removeNode: (id: string) => void;
  addEdge: (edge: GraphEdge) => void;
  removeEdge: (id: string) => void;
  selectNode: (id: string | null) => void;
  setTraversalPath: (path: TraversalStep[] | null) => void;
};
```

### Auth Store

```typescript
type AuthStore = {
  user: User | null;
  accessToken: string | null;
  refreshToken: string | null;
  sessionId: string | null;
  isAuthenticated: boolean;

  // Actions
  login: (email: string, password: string) => Promise<LoginResult>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
  verifyMFA: (code: string, challengeToken: string) => Promise<void>;
};
```

### UI Store

```typescript
type UIStore = {
  sidebarOpen: boolean;
  theme: 'light' | 'dark' | 'system';
  queryHistory: QueryHistoryEntry[];  // recent check queries

  // Actions
  toggleSidebar: () => void;
  setTheme: (theme: string) => void;
  addToHistory: (entry: QueryHistoryEntry) => void;
};
```

TanStack Query handles all server state (tuples, schema, audit logs,
users). Zustand handles only client-side state (selection, filters,
UI preferences). This separation prevents the common React antipattern
of duplicating server state in client stores.

---

## 10. Performance Considerations

### Graph Rendering

For graphs with < 500 nodes, SVG rendering via D3 is smooth (60fps on
modern hardware). For larger graphs:

- **Level of detail**: at low zoom, render nodes as simple circles (no
  labels, no icons). At high zoom, render full detail.
- **Viewport culling**: only render nodes and edges visible in the
  current viewport. D3's quadtree spatial index handles this.
- **Simulation cooling**: the force simulation runs hot on initial load
  and cools (reduces alpha) over time. Once stable, it only reheats when
  nodes are added/removed.
- **Web Worker**: for graphs > 1000 nodes, run the force simulation in
  a Web Worker to keep the main thread free for rendering.

### Bundle Size

Target: < 200kb initial JS (gzipped). The main risks:

| Dependency | Size (gzipped) | Mitigation |
|---|---|---|
| D3.js (full) | ~80kb | Import only needed modules (d3-force, d3-selection, d3-transition, d3-zoom) → ~25kb |
| CodeMirror 6 | ~100kb | Lazy load on schema editor route only |
| TanStack Query | ~12kb | Fine |
| Zustand | ~1kb | Fine |

CodeMirror is the biggest concern. It's only needed on the `/schema`
page, so it's loaded via `next/dynamic` with `ssr: false`.

---

Previous: [02b — Authentication System](./02b-authentication.md) | Next: [03 — Data Model](./03-data-model.md)
