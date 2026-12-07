# Placement

The planner is a pure function: same `stack.yaml`, same keys, same usage → same plan.

1. **Hard filters.** The provider serves the layer (and runtime or engine), you registered a key, the commercial rule
   passes, the quota fits (live usage plus what earlier components in this plan take), and the ping-pong rule passes.
   A backend that `consumes` a queue goes on that queue's provider.
2. **Score.** `0.4 · headroom + 0.25 · latency + 0.25 · colocation + 0.1 · reliability`. Headroom is 1 minus the
   tightest quota's projected share. Latency compares regions with `regionHint`. Colocation rewards being on the same
   network as the components it talks to. Weights are configurable in `policy.weights`.
3. **Order.** Stateful layers (database, storage, queue, observability) are placed first, because they are hardest to move.

Some quotas are taken just by existing, such as one of Supabase's two free projects per new database (`perComponent`).
`plan -v` shows every candidate's score and the quota that limited it.

An optional agent can explain a plan or draft `stack.yaml`; it never makes the placement decision.
