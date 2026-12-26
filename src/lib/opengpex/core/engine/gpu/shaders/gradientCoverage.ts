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
 * gradientCoverage.ts — GPU compute fill for PARAMETRIC GRADIENT coverage
 * (the adjust-family mask's linear/radial falloff fields). The CPU authority
 * of the exact falloff contract lives in
 * `core/geometry/operators/gradient.ts` (`gradientCoverageWeight`) — this
 * shader is its f32 transcription, texel-for-texel (registry MANUAL_TWINS
 * lockstep pair; edit both sides together). Where the polygon fill
 * (`vmask.ts`) solves even-odd rings, a gradient has NO rings: the weight is
 * a closed-form scalar field, so this fill evaluates one formula per texel
 * and never touches edge buffers.
 *
 * ── MULTIPLY SEMANTICS ──
 * A confined stage's coverage is the PRODUCT of its terms
 * (`MaskedFilterStageCoverage`): rings × gradient is the selection ∩
 * gradient composition. This fill therefore READS the stage's already-baked
 * polygon term (a plain sampled `texture_2d`, bound as the neutral 1x1 white
 * dummy when the stage has no rings term — Dawn's module-scoped bind-group
 * rule: every pipeline built from this module must bind every group the
 * module references, so the slot is ALWAYS bound) and writes
 * `.a = w_polygon × w_gradient` into the output bake. With no rings term the
 * read-back is 1 and the bake is the pure gradient field.
 *
 * ── COORDINATE CONTRACT ──
 * Identical to the vmask fill: the sample point is
 * `p = (texel + 0.5) * px_scale + origin` in the gradient's layer-local
 * parameter space, with `origin` being the windowed bake's top-left corner
 * (0,0 on a full-layer bake). Output `rgba8unorm`, `.rgb = 1`, `.a` = the
 * multiplied coverage — the same storage shape the gather copies into the
 * per-layer coverage arrays the grade and masked-filter passes sample.
 *
 * @module core/gpu/shaders/gradientCoverage
 */

/** Compute workgroup tile edge (8 × 8 texels/group, same tile as the vmask fill). */
export const GRADIENT_WORKGROUP_SIZE = 8;

/** Size of the GradientUniforms block in bytes (64B = 16 u32/f32 slots). */
export const GRADIENT_UNIFORM_SIZE = 64;

export const GRADIENT_WGSL = /* wgsl */ `
struct GradientUniforms {
  dims      : vec2<u32>,   // offset 0  — bake texture size in texels
  flags     : u32,         // offset 8  — bit0 = radial, bit1 = inverted
  _pad0     : u32,         // offset 12
  px_scale  : vec2<f32>,   // offset 16 — texel (x+0.5, y+0.5) -> gradient px space
  origin    : vec2<f32>,   // offset 24 — windowed bake: gradient-space coord of texel (0,0)
  point_a   : vec2<f32>,   // offset 32 — linear: p0 (full-effect start); radial: centre
  point_b   : vec2<f32>,   // offset 40 — linear: p1 (zero-effect end); radial: (rx, ry)
  cos_sin   : vec2<f32>,   // offset 48 — radial: (cos(angleRad), sin(angleRad)); linear unused
  plateau   : f32,         // offset 56 — radial full-effect centre fraction (raw; clamped in-shader)
  midpoint  : f32,         // offset 60 — linear transition midpoint [0.05, 0.95] (clamped in-shader)
};

// The stage's already-baked polygon term (neutral 1x1 white dummy when the
// stage carries no rings term — the read-back is then exactly 1.0).
@group(0) @binding(0) var<uniform> u : GradientUniforms;
@group(0) @binding(1) var coverage_tex : texture_2d<f32>;
@group(0) @binding(2) var out_tex : texture_storage_2d<rgba8unorm, write>;

// The falloff contract, transcribed from gradientCoverageWeight (the TS
// authority). KEEP THE TWO IN LOCKSTEP: same clamps, same epsilon, same
// branch structure.
fn gradient_falloff_weight(p : vec2<f32>) -> f32 {
  var w : f32;
  if ((u.flags & 1u) != 0u) {
    // Radial: rotate the centre offset into the ellipse frame (y-down,
    // clockwise-positive), normalize per axis, plateau ramp with the hard
    // step at the degenerate plateau.
    let d = p - u.point_a;
    let ax = d.x * u.cos_sin.x + d.y * u.cos_sin.y;
    let ay = -d.x * u.cos_sin.y + d.y * u.cos_sin.x;
    let dist = length(vec2<f32>(ax / max(u.point_b.x, 0.001), ay / max(u.point_b.y, 0.001)));
    let plateau = clamp(u.plateau, 0.0, 1.0);
    if (plateau >= 1.0 - 0.0001) {
      w = select(0.0, 1.0, dist < 1.0);
    } else {
      let t = clamp((dist - plateau) / (1.0 - plateau), 0.0, 1.0);
      w = 1.0 - t;
    }
  } else {
    // Linear: axis projection with the segment-length-squared denominator;
    // a degenerate (zero-length) segment clamps to t = 0, i.e. w = 1.
    // Two-segment linear re-anchor keeps slopes bounded at extreme midpoints
    // and reduces to the identity when midpoint = 0.5.
    let delta = u.point_b - u.point_a;
    let segLen = max(length(delta), 0.001);
    let rawT = clamp(dot(p - u.point_a, delta) / (segLen * segLen), 0.0, 1.0);
    let m = clamp(u.midpoint, 0.05, 0.95);
    let t = select(
      0.5 + (0.5 * (rawT - m)) / (1.0 - m),
      (0.5 * rawT) / m,
      rawT <= m,
    );
    w = 1.0 - t;
  }
  if ((u.flags & 2u) != 0u) {
    w = 1.0 - w;
  }
  return w;
}

@compute @workgroup_size(${GRADIENT_WORKGROUP_SIZE}, ${GRADIENT_WORKGROUP_SIZE}, 1)
fn cs_main(@builtin(global_invocation_id) gid : vec3<u32>) {
  // Out-of-bounds guard: the dispatch is ceil(dims / workgroup), so the last
  // tiles overhang. Threads outside the texture must not load or store.
  if (gid.x >= u.dims.x || gid.y >= u.dims.y) {
    return;
  }

  let p = (vec2<f32>(f32(gid.x), f32(gid.y)) + vec2<f32>(0.5, 0.5)) * u.px_scale + u.origin;
  let w_polygon = textureLoad(coverage_tex, vec2<i32>(i32(gid.x), i32(gid.y)), 0).a;
  let w = w_polygon * gradient_falloff_weight(p);
  textureStore(out_tex, vec2<i32>(i32(gid.x), i32(gid.y)), vec4<f32>(1.0, 1.0, 1.0, w));
}
`;
