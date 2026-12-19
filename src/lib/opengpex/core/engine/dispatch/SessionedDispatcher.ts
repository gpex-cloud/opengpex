/**
 * OpenGPEX - An Open-source, Web-based Graphics and Photo editor.
 * Copyright (C) 2026 The OpenGPEX Authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, version 3 of the License.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

/**
 * SessionedDispatcher.ts — the SINGLE generic GPU-session dispatcher behind
 * the pixel facade: the LIFECYCLE + registry wiring half of any GPU-sessioned
 * tool, with the per-tool WORK (pass encoding) routed to registered
 * {@link GpuPassRunner}s by setup `kind`. Sits beside Composite/Export/Image
 * as one of the facade's dispatchers; it knows nothing about any specific
 * tool — the vocabulary here is sessions, pass runners, sources, and
 * readbacks only.
 *
 * WHAT IT OWNS — the session's whole life, and the registry seam:
 *   • the `previewId → { runner, session }` map (ids are namespaced by the
 *     caller — the facade's preview-id mint is the single authority);
 *   • the pass-runner registry: `registerPassRunner(kind, runner)` — `begin`
 *     routes on `setup.kind`, so a new GPU tool plugs in by registering a
 *     runner, never by growing this class;
 *   • the idempotency discipline: `begin` on a live id is a no-op,
 *     `end`/`retire` on an unknown id is a no-op, so double teardown
 *     (explicit end racing the frame-end backstop) is unrepresentable;
 *   • the registry volatile wiring: `adopt` at session creation (with the
 *     release OBSERVER that converges teardown — see below), `bump` after a
 *     genuine encode, `release` at teardown, and the hosted-source
 *     `takeOffscreenSource` resolution on `attach`;
 *   • the degraded posture: a runner declining (null createSession, e.g. no
 *     GPU device) parks nothing — the session simply never materializes,
 *     exactly like the engine's other no-device no-op paths;
 *   • wholesale `clear()` for device loss / engine destroy (dispose runs per
 *     session even on a lost device — destroy calls are safe no-ops there).
 *
 * THE RELEASE OBSERVER (how teardown converges without backstop ordering):
 * at `begin` the dispatcher ADOPTS the runner's resident accumulator into the
 * registry and registers a per-adopt hook = internal map removal +
 * `disposeSession`. Whoever releases the registry entry first — the caller's
 * explicit `end`, or the frame-end backstop's direct
 * `registry.volatile.release(previewId)` — destroys the entry's texture and
 * fires the hook. Both retirement paths therefore share one teardown body,
 * are order-insensitive, and cannot double-destroy: the second path finds the
 * id already out of the map (and out of the registry) and no-ops. Hooks must
 * NOT call `registry.volatile.release` themselves — the entry is already
 * released when a hook runs (enforced by construction: the hook only removes
 * the map entry and disposes the session, and the dispose closure never
 * touches the registry).
 *
 * THE UNKNOWN BOUNDARY (heterogeneous runners under one map): runners are
 * typed per kind (`GpuPassRunner<S, Setup, Batch>`), but one map must hold
 * every kind. The type erasure happens in EXACTLY one place —
 * {@link registerPassRunner} wraps the typed runner into an internal
 * unknown-typed method table, and `begin` pairs a session with the SAME
 * runner entry that created it (routed by `setup.kind`), so every later
 * `sessionOf`-routed call casts the stored session back to the pair's own
 * session type. The cast is safe by construction: the (`runner`, `session`)
 * pair is created together and never splits.
 *
 * WHAT IT DELIBERATELY DOES NOT DO:
 *   • No GPU device reference, no pixel decisions, no pass encoding — the
 *     runner owns every GPUDevice/GPURenderPipeline touch; the dispatcher
 *     only routes and wires the registry.
 *   • No rasterization — optional inputs arrive pre-rasterized through the
 *     setup.
 *   • No step-set prescription. The rejected alternative was an abstract
 *     base class with a fixed template; real GPU tools proved
 *     non-isomorphic, so the dispatcher standardizes ONLY the lifecycle +
 *     the five-method runner shape and leaves the work protocol to the
 *     runner.
 *
 * RETIREMENT: `retire(previewId)` is the documented single retirement
 * entrance — an alias of `end` kept as a distinct name so retirement call
 * sites (frame backstops, engine teardown) read as retirement, not as
 * session teardown.
 *
 * @module core/engine/dispatch/SessionedDispatcher
 */

import type { LayerTexture } from '../gpu/resources/LayerTexture';
import type { RegistryCapabilities } from '../gpu/registry';
import { getGpuEngine } from '../pipeline/WebGpuEngine';

// ────────────────────────────────────────────────────────────
// Generic GPU-session vocabulary (engine-wide, tool-agnostic)
// ────────────────────────────────────────────────────────────

/** Integer canvas-space rectangle (a source window's coverage or a readback
 * region). Shape-identical to the shared `Rect` primitive; renamed here so
 * the GPU-session vocabulary stays self-contained. */
export interface GpuIntRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** One straight-linear working-gamut f32 readback of a session accumulator. */
export interface GpuSessionReadback {
  readonly data: Float32Array;
  readonly width: number;
  readonly height: number;
}

/**
 * Pre-rasterized coverage mask: straight rgba8unorm bytes (alpha channel =
 * even-odd coverage, canvas space) ready for a `writeTexture` upload. The
 * CALLER rasterizes (the engine never rasterizes — it only uploads); the
 * runner multiplies each emitted stamp's coverage by the sampled texel.
 */
export interface GpuConfinementMask {
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
}

/**
 * Extensible registry of GPU session kinds. Each pass runner module augments
 * this interface via `declare module` with `{ setup: ...; batch: ... }`, so
 * `SessionedDispatcher`, `PixelFacade`, and `core/types` stay completely
 * agnostic to concrete pass payloads.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface GpuSessionKindMap {}

/** Union of all registered session kind discriminants. */
export type GpuSessionKind = keyof GpuSessionKindMap;

/** Union of all registered session setup shapes (`begin` argument). */
export type GpuSessionSetup = {
  [K in GpuSessionKind]: GpuSessionKindMap[K] extends { setup: infer S } ? S : never;
}[GpuSessionKind];

/** Setup bound to its `begin` preview id — what a runner's `createSession` receives. */
export type GpuBoundSessionSetup = GpuSessionSetup & { readonly previewId: string };

/** Union of all registered session dispatch batch shapes (`dispatch` argument). */
export type GpuSessionBatch = {
  [K in GpuSessionKind]: GpuSessionKindMap[K] extends { batch: infer B } ? B : never;
}[GpuSessionKind];

/**
 * What a runner's `createSession` hands back: the runner-native session
 * object (opaque to the dispatcher) plus the ENGINE-OWNED accumulator
 * texture the dispatcher adopts into the registry (the RenderGraph's live
 * preview source). The split keeps texture knowledge in the runner and
 * registry knowledge in the dispatcher.
 */
export interface GpuSessionCreation<S> {
  readonly session: S;
  readonly resident: LayerTexture;
}

/**
 * The standardized pass-runner interface — the ONLY work protocol the
 * dispatcher prescribes. One runner instance per `kind`; instances are
 * freely owned by whoever registers them (no singleton, no split-brain):
 * every method takes the session it operates on.
 *
 *   • `createSession` builds every GPU resource the session needs and returns
 *     the adoptable resident; null DECLINES (no device / unsupported setup) —
 *     `begin` then parks nothing and stays a no-op.
 *   • `disposeSession` tears one session down completely: destroy every
 *     private resource, return every adopted input (e.g. a frozen source
 *     window) to its pool. Never called twice for one session.
 *   • `attach` resolves `sourceId` (an engine-hosted offscreen render)
 *     and adopts it as the session's current input window; replacing a
 *     previous window returns the old texture to the pool.
 *   • `submitBatch` encodes one ordered work batch onto the GPU queue;
 *     returns true when pixels genuinely changed (the dispatcher bumps the
 *     registry epoch only then).
 *   • `readPixels` is the pen-up staging readback (async — WebGPU staging
 *     copies settle on the queue), or null when the session cannot serve it.
 */
export interface GpuPassRunner<Session, Setup extends GpuBoundSessionSetup, Batch> {
  createSession(setup: Setup): GpuSessionCreation<Session> | null;
  disposeSession(session: Session): void;
  attach(session: Session, sourceId: string, region: GpuIntRect): void;
  submitBatch(session: Session, batch: Batch): boolean;
  readPixels(session: Session, rect: GpuIntRect): Promise<GpuSessionReadback | null>;
  /** Device-loss / engine-destroy sweep for runner-owned CACHES (pipeline
   * caches etc.) — session resources go through `disposeSession` per entry.
   * Optional: a runner without caches omits it. */
  releaseCaches?(): void;
}

// ────────────────────────────────────────────────────────────
// The dispatcher
// ────────────────────────────────────────────────────────────

/** Construction-time dependencies. Optional: omitted members default to the
 * engine-singleton self-resolution (`getGpuEngine()`), so the composition
 * root constructs the dispatcher with ZERO engine plumbing — the same
 * self-wiring posture the Composite/Export dispatchers use internally.
 *
 * Pass-runner REGISTRATION is the composition root's duty, never this
 * constructor's: the pixel facade registers the concrete runners (one line
 * per hosted kind), so bare/dep-less construction hosts NO kinds. Tests
 * construct with explicit deps and register their own fakes. */
export interface SessionedDispatcherDeps {
  /** The engine registry's narrow capability view (the volatile wiring:
   * adopt/bump/release + hosted offscreen source resolution). */
  registry: RegistryCapabilities;
  /** Pool release for a hosted source texture whose session vanished before
   * adoption (POOL domain, deliberately outside the registry view). */
  releaseSourceTexture: (texture: GPUTexture) => void;
}

function defaultSessionedDispatcherDeps(): SessionedDispatcherDeps {
  return {
    registry: getGpuEngine().getRegistry(),
    releaseSourceTexture: (texture) => getGpuEngine().releaseScratchTexture(texture),
  };
}

/**
 * The unknown-erased method table one registered runner folds into. The
 * erasure lives here and in the pairing guarantee documented on the module
 * header — nowhere else.
 */
interface RunnerEntry {
  createSession(setup: GpuBoundSessionSetup): GpuSessionCreation<unknown> | null;
  disposeSession(session: unknown): void;
  attach(session: unknown, sourceId: string, region: GpuIntRect): void;
  submitBatch(session: unknown, batch: unknown): boolean;
  readPixels(session: unknown, rect: GpuIntRect): Promise<GpuSessionReadback | null>;
  releaseCaches?(): void;
}

/** One live session: its runner pairing + the opaque runner-native object. */
interface SessionEntry {
  readonly runner: RunnerEntry;
  readonly session: unknown;
}

export class SessionedDispatcher {
  /** The pass-runner registry, keyed by `GpuSessionSetup` discriminant. */
  private readonly runners = new Map<string, RunnerEntry>();

  /** The live session map (the idempotency anchor). */
  private readonly entries = new Map<string, SessionEntry>();

  private readonly deps: SessionedDispatcherDeps;

  constructor(deps?: SessionedDispatcherDeps) {
    this.deps = deps ?? defaultSessionedDispatcherDeps();
  }

  /**
   * Register the pass runner for one setup `kind`. Re-registering a kind is
   * a caller bug (asserted loudly): runners register once at facade
   * construction, before any session can begin.
   *
   * The generic-to-unknown fold happens HERE and only here: the stored
   * closures cast the dispatcher's unknown-typed session/batch back to the
   * runner's own types, which is safe because `begin` pairs each session
   * with the runner entry that created it (see the module header).
   */
  registerPassRunner<Setup extends GpuBoundSessionSetup, Session, Batch>(
    kind: Setup['kind'],
    runner: GpuPassRunner<Session, Setup, Batch>,
  ): void {
    if (this.runners.has(kind)) {
      console.warn(`[SessionedDispatcher] pass runner re-registered for kind: ${kind}`);
      return;
    }
    const entry: RunnerEntry = {
      createSession: (setup) => runner.createSession(setup as Setup),
      disposeSession: (session) => runner.disposeSession(session as Session),
      attach: (session, sourceId, region) =>
        runner.attach(session as Session, sourceId, region),
      submitBatch: (session, batch) => runner.submitBatch(session as Session, batch as Batch),
      readPixels: (session, rect) => runner.readPixels(session as Session, rect),
      ...(runner.releaseCaches ? { releaseCaches: () => runner.releaseCaches!() } : {}),
    };
    this.runners.set(kind, entry);
  }

  /**
   * Open (or confirm) the session for `previewId`. Idempotent: an already
   * live id is a no-op (the original setup won). Routing: the runner is
   * looked up by `setup.kind`; a kind with no registered runner warns and
   * parks nothing (a wiring bug must be loud, not fatal). A declining runner
   * (null creation — e.g. no device) parks nothing; a later `begin` for the
   * same id retries from scratch.
   */
  begin(previewId: string, setup: GpuSessionSetup): void {
    if (this.entries.has(previewId)) return;
    const runner = this.runners.get(setup.kind);
    if (!runner) {
      console.warn(`[SessionedDispatcher] no pass runner registered for kind: ${setup.kind}`);
      return;
    }
    // Bind the caller's map key into the runner's setup (the runner names its
    // textures and keys its session by it). The spread distributes over the
    // setup union; the bound result is assignable per member.
    const creation = runner.createSession({ ...setup, previewId });
    if (creation === null) return;
    // The ADOPT half of the adopt/release pairing, with the release observer
    // that converges teardown (see the module header). The hook must NOT
    // call registry.volatile.release: the entry is already out of the table
    // when it runs — it only removes the map entry and disposes the session.
    this.deps.registry.temp.adopt(previewId, creation.resident, () => {
      this.disposeEntry(previewId);
    });
    this.entries.set(previewId, { runner, session: creation.session });
  }

  /**
   * Adopt a hosted offscreen render (`renderOffscreen`'s returned id) as the
   * session's current input window. Resolution is SINGLE-PATH: a landing for
   * a LIVE session routes to the runner, which resolves the id through its
   * injected `takeSource` closure (transfer-on-take out of the registry's
   * hosted map) and swaps/replaces the session's window; a landing for an
   * UNKNOWN/retired id resolves here and releases the texture straight back
   * to the pool — a retirement racing the render cannot leak it. Exactly one
   * of the two paths runs per call, and both hit the same singleton hosted
   * map, so the id is consumed exactly once.
   */
  attach(previewId: string, sourceId: string, region: GpuIntRect): void {
    const entry = this.entries.get(previewId);
    if (!entry) {
      const retained = this.deps.registry.offscreen.take(sourceId);
      if (retained) this.deps.releaseSourceTexture(retained.texture);
      return;
    }
    entry.runner.attach(entry.session, sourceId, region);
  }

  /**
   * Dispatch one ordered work batch: the runner encodes the GPU passes and
   * submits; a genuine encode bumps the id's epoch so the composite
   * signature invalidates and the next frame re-composites with the fresh
   * pixels. A no-op batch (no session, declined encode, fully off-canvas)
   * leaves the epoch untouched.
   */
  submit(previewId: string, batch: GpuSessionBatch): void {
    const entry = this.entries.get(previewId);
    if (!entry) return;
    if (entry.runner.submitBatch(entry.session, batch)) {
      this.deps.registry.temp.bump(previewId);
    }
  }

  /** Pen-up readback of the session's accumulated pixels over `rect`
   * (null when the session is gone). Async: WebGPU staging copies settle on
   * the queue. */
  read(previewId: string, rect: GpuIntRect): Promise<GpuSessionReadback | null> {
    const entry = this.entries.get(previewId);
    if (!entry) return Promise.resolve(null);
    return entry.runner.readPixels(entry.session, rect);
  }

  /**
   * Close one session. Idempotent. Order matters and mirrors the observer
   * path: the map removal + dispose run FIRST (returning adopted inputs),
   * then the registry release destroys the adopted resident and fires the
   * adopt-time hook (which no-ops — the id already left the map).
   */
  end(previewId: string): void {
    this.disposeEntry(previewId);
    this.deps.registry.temp.release(previewId);
  }

  /**
   * The single retirement entrance for a preview id — identical to
   * {@link end}. Kept as a distinct name so retirement call sites (frame
   * backstops, engine teardown) read as retirement, not session teardown.
   */
  retire(previewId: string): void {
    this.end(previewId);
  }

  /**
   * Teardown everything THIS dispatcher hosts (device loss / engine
   * destroy). Private resources dispose per session; each registered
   * runner's caches sweep after the sessions; the registry entries under
   * these ids are the registry's own sweep (its clear fires the adopt-time
   * hooks into this map — already empty, so they no-op).
   */
  clear(): void {
    for (const previewId of [...this.entries.keys()]) {
      this.end(previewId);
    }
    for (const runner of this.runners.values()) {
      runner.releaseCaches?.();
    }
  }

  /** Live-session count (leak-detection diagnostics: after a full session
   * lifecycle this must return to its floor). */
  get size(): number {
    return this.entries.size;
  }

  /**
   * The shared teardown body (map removal + runner dispose) — the exact body
   * the adopt-time release observer runs. Never touches the registry: the
   * entry is either already released (observer path) or about to be released
   * by the caller ({@link end}).
   */
  private disposeEntry(previewId: string): void {
    const entry = this.entries.get(previewId);
    if (entry === undefined) return;
    this.entries.delete(previewId);
    entry.runner.disposeSession(entry.session);
  }
}
