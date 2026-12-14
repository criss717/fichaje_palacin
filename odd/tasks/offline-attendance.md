# Offline attendance queue
Branch: `feature/offline-attendance`. Delivery: ask-on-risk; local slices only, no publication or Supabase permission changes.
Runner: `node --experimental-vm-modules --test tests/*.test.cjs`. Forecast: >400 authored changed lines; split the queue, transport and app integration into reviewable units.

## Specs
- S1 — «adelante haz lo d ela cola»
- S2 — «otra cosa sería bueno que pudieramos fichar asi tuvieramos problemas de internet q se quedara en el local sotrage y luego cuando recobre datos se envie la peticion a supabase, pero claro manejar casos de error aunque yo tengo varias reglas de que no pueden fifchar dos entradas o dos salidas de seguidas , creo q tengo debounce en los botones pero revisemos bien»
- S3 — «aunque como te comenté tenemos otro problema a veces muy puntual que puedes darle a fichar pero si cierras o minimizas rapido la app o no tenias datos en ese instante y no esperas el cartel de Excelente has fichado ! pues no les ficha y luego cuando entran a marcar la salida resulta q no les ha quedado registrado la entrada por eso me gustaria q fuera mas inmediato , pero no se si localstorage funcione aun minimizando la app»
- S4 — «si me gusta, auyqnue creo que parte del gran cuell ode botella es esa ubicacion q a veces tarda mucho el movil en dar , oye con estos cambios les tocaría re instalar o expo update se encarga pq n ose instalan paquetes nuevos?»
- S5 — «La app puede enviar el fichaje sin coordenadas solo si la ubicación estaba activada, el permiso estaba concedido y venció el plazo esperando la posición. Si se deniega el permiso, el GPS está apagado o hay otro error, no se envía.»

## Tasks
- T1 · S1–S3 · Context-backstop worker in a registered same-clone detached worktree, parent review/apply · Done · commit: `f13e57e` · Durable account-scoped outbox; local ordering/recovery, atomic acknowledgement/conflict, tests.
- T2 · S1–S4 · Context-backstop worker in the registered same-clone detached worktree, parent review/apply · In progress · commit: pending · Pin authenticated RPC context, preserve stable IDs and distinguish acknowledged/retry/conflict outcomes with tests.
- T3 · S1–S5 · Route after T1/T2 · Pending · commit: pending · Connect app lifecycle and visible provisional punches, leave production activation off, verify end to end.

## Log
- L1: «adelante haz lo d ela cola»
- L2: Branch created without changing the prior approved GPS/network working-tree edits. Those local edits are prerequisites, not evidence that the offline feature exists.
- L3: User-provided live SQL results: uniqueness installed, RPC dormant. RPC replay/rollback passed in the user's SQL Editor, not a real app or transport check. No Supabase permission changes authorized.
- L4: Assumptions: only a previously authenticated employee with an account-bound trusted ledger can capture offline; no first offline sign-in, no guaranteed background sync, no edits to historical corrective exits. The initial local store is scoped by project and account; it is not evidence of live authorization. Server owns final sequence and timing. A failed or conflicting event remains visible and must not silently unblock dependent events.
- L5: Initial T1 proposal worker could not write outside repository-relative surfaces; no candidate or tests were produced. Parent registered an isolated detached same-clone worktree and will explicitly route the T1 worker there, not to the feature branch worktree.
- L6: T1 proposal was tested in the isolated worktree. Parent added a regression for new local capture behind a known conflict (RED: missing expected rejection), fixed it and observed 21/21 isolated tests. User accepted the two T1 files in review. Feature-worktree full suite: 42/42; git diff --check passed for tracked changes.
- L7: Independent T1: 21/21 tests passed; reported that a sparse snapshot could strand the stored queue. Isolated RED reproduced this (missing expected rejection), then 22/22 GREEN. User accepted the narrow correction. Live full suite: 43/43; git diff --check passed.
- L8: Independent and parent targeted re-checks passed (1/1 each). T1 commit `f13e57e` (759 authored lines, standalone slice; production logic and regression tests kept together). Native assess: high, `reviewDueReason=high_risk`; user granted candidate consent; review `review-8a998af8fe97b2b3` approved and acknowledged, authority burned. No publication.
- L9: Non-blocking native advisories must not reopen T1: T3 refresh should prevent stale snapshots from replacing newer state; T3 drain should reconcile acknowledgement writes that may have succeeded using a fresh read; unresolved conflicts need explicit handling and must not silently discard the head. Current roll-out remains disabled.
- L10: T2 worker failed on quota, so the parent wrote `src/utils/attendanceRpc.js` and `tests/attendance-rpc.test.cjs` inline on the feature branch. RED observed: `ERR_MODULE_NOT_FOUND` for the adapter against all 11 tests. GREEN: 11/11 focused, 54/54 full suite, `git diff --check` clean. Adapter sends only the FIFO head, pins the signed-in account, reuses the stored request_id, maps `registered`/`already_registered` to acknowledged, `P0001` to a retained conflict, structured 4xx to rejected without writes, and transport or ambiguous payloads to unknown. No Supabase call was made and the RPC stays dormant.
