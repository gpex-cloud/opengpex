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
 * index.ts — Single public facade and whitelisted geometry exports.
 *
 * Feature layers (plugins, stage, core/advanced) must NOT import internal
 * operator modules (`./operators/*`) directly — ESLint `no-restricted-imports`
 * enforces that boundary. Import the static `geometry` namespace facade (or
 * one of the tree-shakeable named exports below for worker bundles) instead:
 *
 *     import { geometry } from '@opengpex/editor/core/geometry';
 *     const area = geometry.polygon.computeRingArea(ring);
 *
 * All operators exposed here are pure, stateless, DOM-free functions.
 */

import { Matrix3x3 } from './matrix';
import {
  screenToWorld, worldToScreen, worldToLocal, localToWorld, screenToLocal, localToScreen,
  localToWorldRect, worldToLocalRect, localToWorldCenter, getLayerLocalAABB,
  calculateResizedRect, clampRectWithAspect, clampPointToRect, balanceVectorByAspect,
  clampRectWithOverlap, getLayerBoundingBox, getRectIntersection, getSurroundingRects,
  isPointInRect, isPointInShape,
  getRectUnion, getMultiRectUnion, getLocalRectCenter, getWorldRectCenter,
  layerHitLocal, inflateRect, computeAnchoredClipWindow,
} from './operators/space';
import {
  asWorldRect, asLocalRect, asWorldPoint, asViewportRect,
  type GeometryService, type Frame, type Layer, type WorldRect, type IMatrix3x3, type LayerPoseOverride,
  type CameraState, type Rect, type Point2D, type Dimensions, type WorldPoint, type PolygonFlags,
  type ViewportPoint, type CameraCenterOptions, type WorldShape, type LocalShape, type LocalRect, type Shape,
  type LocalPolygon, type WorldPolygon,
} from '@opengpex/editor/core/types';
import {
  frameLocalToLayerLocal, layerLocalToFrameLocal, intersectWithLayer, getStairedSvgPath, getSmoothSvgPath,
  localToWorldShape, worldToLocalShape, unitedShapeOfLayers, scalePathData, translatePathData,
  shapeToPathData,
} from './operators/shape';
import {
  computePolygonBounds, localToWorldPolygon, worldToLocalPolygon,
  frameLocalToLayerLocal as polyFrameToLayer, layerLocalToFrameLocal as polyLayerToFrame, polygonToSvgPathD,
  isPointInPolygon, isPolygonsIdentical, computeRingArea, simplifyOpen, simplifyRing, translatePolygon,
  scalePolygon, rotatePolygon, solveGizmoResizeScale, measureGizmoResizeAnchor, computeRotationBox, toScreenRotationBox,
  ellipsePathToLocalPolygon, polygonToShape, deriveEdgeDisplayMode, rasterizeRingsToMask,
} from './operators/polygon';
import { scaleGradient, translateGradient, gradientCoverageSupportRect, gradientContentToken } from './operators/gradient';
import { traceAlphaRings } from './operators/alpha';
import { computeEdt } from './operators/distanceField';
import {
  shapeToPoint2D, point2dToLocalShape, point2dToLocalPolygon,
  invertRings, isBoundingRing, computePolygonBounds as computePolygonBoundsP2D,
  rectToLocalPolygon, ellipseToLocalPolygon, isPointInPathRings,
  parsePathDataToRings, ringsToPathData,
} from './operators/point2d';
import {
  snapRect, snapEdge, snapEdgeRotated, snapToPixel,
  snapLocalRectToLatticeRounded, snapLocalRectToLatticeExpanded, snapWorldRectToLatticeExpanded, snapPolygonToLatticeRounded,
  snapCanvasRect,
} from './operators/snapping';
import {
  decomposeMatrix,
  getLayerWorldMatrix,
  getOrientationMatrix,
  getLayerLocalMatrix,
  computeFragmentCenter,
  computeLayerMovePose,
  isRotatedPose,
  rotatePoseAboutPivot,
  circumscribedRectSize,
  inscribedRectSize,
  transformFrame,
} from './operators/transform';
import {
  fragmentPoseFromLayer,
  getFragmentContentCenter,
  getFragmentBakeRoi,
  followFragmentSelection,
  migrateFragmentContour,
} from './operators/fragment';
import { normalizeAngle, snapAngle, snapRotationRad, poseScreenAngle } from './operators/rotator';
import {
  getFitCamera,
  projectZoom,
  projectPan,
  getCameraMatrix,
  getViewportWorldRect,
  getVisibleRect,
  visibleGridWindow,
  quantizeGridOffset,
  type VisibleRectOptions,
} from './operators/camera';

export const geometry: GeometryService = {
  Matrix: Matrix3x3,
  space: {
    screenToWorld: (vx: number, vy: number, canvasDim: Dimensions, camera: CameraState) => screenToWorld(vx, vy, camera, canvasDim),
    worldToScreen: (wx: number, wy: number, canvasDim: Dimensions, camera: CameraState) => worldToScreen(wx, wy, camera, canvasDim),
    worldToLocal: (wx: number, wy: number, canvasDim: Dimensions) => worldToLocal(wx, wy, canvasDim),
    localToWorld: (px: number, py: number, canvasDim: Dimensions) => localToWorld(px, py, canvasDim),
    localToWorldRect: (rect: Rect, canvasDim: Dimensions) => localToWorldRect(rect, canvasDim),
    localToWorldCenter: (
      startCenter: { cx: number; cy: number },
      startLocalRect: Rect,
      nextLocalRect: Rect,
      orientation: { rotation: number; flip?: { h: boolean; v: boolean } },
    ) => localToWorldCenter(startCenter, startLocalRect, nextLocalRect, orientation),
    worldToLocalRect: (rect: WorldRect, canvasDim: Dimensions) => worldToLocalRect(rect, canvasDim),
    screenToLocal: (vx: number, vy: number, camera: CameraState) => screenToLocal(vx, vy, camera),
    localToScreen: (px: number, py: number, camera: CameraState) => localToScreen(px, py, camera),
    localToScreenRect: (rect: Rect, camera: CameraState) => {
      const { x, y } = localToScreen(rect.x, rect.y, camera);
      const k = camera.k;
      return asViewportRect({ x, y, w: rect.w * k, h: rect.h * k });
    },
    worldToScreenRect: (rect: WorldRect, canvasDim: Dimensions, camera: CameraState) => {
      const { x, y } = worldToScreen(rect.x, rect.y, camera, canvasDim);
      const k = camera.k;
      return asViewportRect({ x, y, w: rect.w * k, h: rect.h * k });
    },
    getLayerLocalAABB: (l: Layer, wr: WorldRect, extra?: LayerPoseOverride) => {
      const wm = getLayerWorldMatrix(l, extra);
      return getLayerLocalAABB(l, wr, wm);
    },
    calculateResizedRect: (p: WorldPoint, a: WorldPoint, asp?: number, t?: string, sd?: Dimensions) => calculateResizedRect(p, a, asp, t, sd),
    clampRectWithAspect: (r: Rect, b: Dimensions, a: WorldPoint, asp?: number) => clampRectWithAspect(r, b, a, asp),
    clampPointToRect: (p: Point2D, r: Dimensions) => clampPointToRect(p, r),
    balanceVectorByAspect: (v: Point2D, a: number, d: Point2D) => balanceVectorByAspect(v, a, d),
    getRectIntersection: <T extends Rect>(r1: T, r2: T, minSize?: number) => getRectIntersection(r1, r2, minSize),
    getLocalRectCenter: (rect: Rect) => getLocalRectCenter(rect),
    getWorldRectCenter: (rect: Rect, canvasDim: Dimensions) => getWorldRectCenter(rect, canvasDim),
    getRectUnion: <T extends Rect>(r1: T, r2: T) => getRectUnion(r1, r2),
    getMultiRectUnion: <T extends Rect>(rects: T[]) => getMultiRectUnion(rects),
    getSurroundingRects: <T extends Rect>(outer: T, hole: T) => getSurroundingRects(outer, hole),
    clampRectWithOverlap: <T extends Rect>(r: T, b: Dimensions, m?: number) => clampRectWithOverlap(r, b, m),
    getLayerBoundingBox: (l: Layer, extra?: IMatrix3x3) => {
      const wm = extra || getLayerWorldMatrix(l);
      return getLayerBoundingBox(l, wm);
    },
    // Point Hit Tests
    isPointInRect: (p: Point2D, r: Rect) => isPointInRect(p, r),
    isPointInShape: (p: Point2D, s: Shape) => isPointInShape(p, s),
    isPointInPathRings: (p: Point2D, rings: Point2D[][]) => isPointInPathRings(p, rings),
    layerHitLocal: (w_pos: WorldPoint, layer: Layer) => layerHitLocal(w_pos, layer),
    inflateRect: <T extends Rect>(rect: T, margin: number) => inflateRect(rect, margin),
    computeAnchoredClipWindow: (canvas: Dimensions, maxArea: number, aspect: number, anchor?: { readonly x: number; readonly y: number }) =>
      computeAnchoredClipWindow(canvas, maxArea, aspect, anchor),
  },
  transform: {
    isRotatedPose: (l: Pick<Layer, 'rotation' | 'flip'>) => isRotatedPose(l),
    getLayerWorldMatrix: (l: Layer, extra?: LayerPoseOverride) => getLayerWorldMatrix(l, extra),
    getOrientationMatrix: (rotation: number, flip?: { h: boolean; v: boolean }) => getOrientationMatrix(rotation, flip),
    getLayerLocalMatrix: (l: Layer, f: Frame, extra?: LayerPoseOverride) => getLayerLocalMatrix(l, f.canvas, extra),
    getLayerCenter: (l: Layer) => {
      const wm = getLayerWorldMatrix(l);
      return asWorldPoint({ x: wm.tx, y: wm.ty });
    },
    decomposeMatrix: (matrix: IMatrix3x3, refRotation?: number) => decomposeMatrix(matrix, refRotation),
    /** Pivot the canvas straighten turns about (effective clip rectangle center). */
    transformFrame: (
      frame: Frame,
      operation: 'rotate_r' | 'rotate_l' | 'flip_h' | 'flip_v',
      remapDrafts?: (drafts: Record<string, unknown> | undefined, canvas: { w: number; h: number }) => Record<string, unknown> | undefined,
    ) => transformFrame(frame, operation, remapDrafts),
    rotatePoseAboutPivot: (layer: Pick<Layer, 'cx' | 'cy' | 'rotation'>, pivot: Point2D, canvas: Dimensions, thetaDeg: number) => rotatePoseAboutPivot(layer, pivot, canvas, thetaDeg),
    circumscribedRectSize: (w: number, h: number, thetaDeg: number) => circumscribedRectSize(w, h, thetaDeg),
    inscribedRectSize: (w: number, h: number, thetaDeg: number) => inscribedRectSize(w, h, thetaDeg),
    computeFragmentCenter: (worldCenter: Point2D, visibleOffset: Point2D, rotation: number, flip: { h: boolean; v: boolean }) => computeFragmentCenter(worldCenter, visibleOffset, rotation, flip),
    computeLayerMovePose: (layer: Layer) => computeLayerMovePose(layer),
    normalizeAngle: (deg: number) => normalizeAngle(deg),
    snapAngle: (deg: number, step: number) => snapAngle(deg, step),
    snapRotationRad: (deltaRad: number, baseRad: number, stepDeg?: number) => snapRotationRad(deltaRad, baseRad, stepDeg),
    poseScreenAngle: (angleDeg: number, rotationDeg: number, flip?: { h: boolean; v: boolean }) => poseScreenAngle(angleDeg, rotationDeg, flip),
    fragmentPoseFromLayer: (l) => fragmentPoseFromLayer(l),
    fragmentContentCenter: (params) => getFragmentContentCenter(params),
    fragmentBakeRoi: (params, pad) => getFragmentBakeRoi(params, pad),
    followFragmentSelection: (selection, start, end, frame) =>
      followFragmentSelection(selection, start, end, (p) => worldToLocal(p.x, p.y, frame.canvas)),
    migrateFragmentContour: (rings, layer, frame, start, end) =>
      migrateFragmentContour(rings, layer, frame, start, end, (p) => worldToLocal(p.x, p.y, frame.canvas)),
    rotatedPolygonBox: (poly, angleRad) => computeRotationBox(poly, angleRad),
    toScreenRotationBox: (box, cam) => toScreenRotationBox(box, cam),
  },
  camera: {
    getFitCamera: (viewport: Dimensions, content: Dimensions, options?: CameraCenterOptions) => getFitCamera(viewport, content, options),
    projectZoom: (current: CameraState, zoomDelta: number, anchor: ViewportPoint, limits?: { min: number; max: number }) => projectZoom(current, zoomDelta, anchor, limits),
    projectPan: (current: CameraState, delta: Point2D) => projectPan(current, delta),
    getCameraMatrix: (frame: Frame, camera?: CameraState) => getCameraMatrix(camera || frame.camera, frame.canvas),
    getViewportWorldRect: (viewportDim: Dimensions, camera: CameraState, canvas: Dimensions, padding = 0) => getViewportWorldRect(viewportDim, camera, canvas, padding),
    getVisibleRect: (viewportDim: Dimensions, cam: CameraState, options?: VisibleRectOptions) => getVisibleRect(viewportDim, cam, options),
    visibleGridWindow: (
      viewportDim: Dimensions,
      cam: CameraState,
      gridOffset: { readonly x: number; readonly y: number },
      options?: VisibleRectOptions,
    ) => visibleGridWindow(viewportDim, cam, gridOffset, options),
    quantizeGridOffset: (v: number) => quantizeGridOffset(v),
  },
  snapping: {
    snapToPixel: <T extends Rect | Point2D>(r: T, strategy?: 'round' | 'floor' | 'ceil') => snapToPixel(r as Rect & Point2D, strategy) as T,
    snapPoint: (pos: Point2D) => snapToPixel(pos),
    snapRect: (rect: Rect, frame: Frame, options?: { clamp?: boolean; threshold?: number; excludeLayerId?: string; snapToCanvas?: boolean; snapToBirth?: boolean; snapToLayers?: boolean; excludeLayerTypes?: string[]; ignoreLockedLayers?: boolean; ignoreSmallLayers?: boolean; smallLayerThreshold?: number; maxSnapTargets?: number }) => snapRect(rect, frame, options),
    snapEdge: (rect: Rect, handle: string, frame: Frame, options?: { threshold?: number; snapToCanvas?: boolean; snapToLayers?: boolean; maxSnapTargets?: number }) => snapEdge(rect, handle, frame, options),
    snapEdgeRotated: (
      localRect: Rect,
      handle: string,
      pose: { rotation: number; flip: { h: boolean; v: boolean }; startCenter: { cx: number; cy: number }; startLocalRect: Rect },
      frame: Frame,
      options?: { threshold?: number; snapToCanvas?: boolean; snapToLayers?: boolean; maxSnapTargets?: number },
    ) => snapEdgeRotated(localRect, handle, pose, frame, options),
    snapLocalRectToLatticeRounded: (rect: LocalRect, opts?: { snapDimension?: boolean }) =>
      snapLocalRectToLatticeRounded(rect, opts),
    snapLocalRectToLatticeExpanded: (rect: LocalRect) =>
      snapLocalRectToLatticeExpanded(rect),
    snapPolygonToLatticeRounded: (poly: LocalPolygon) => snapPolygonToLatticeRounded(poly),
    snapWorldRectToLatticeExpanded: (rect: WorldRect, canvasDim: Dimensions) =>
      snapWorldRectToLatticeExpanded(rect, canvasDim),
    snapCanvasRect: (cam: CameraState, canvas: Dimensions, dpr: number) =>
      snapCanvasRect(cam, canvas, dpr),
  },
  shape: {
    getSmoothSvgPath: (shape: LocalShape) => getSmoothSvgPath(shape),
    getStairedSvgPath: (shape: LocalShape) => getStairedSvgPath(shape),
    frameLocalToLayerLocal: (shape: Shape, frame: Frame, layer: Layer) => frameLocalToLayerLocal(shape, frame, layer),
    intersectWithLayer: (shape: LocalShape, layer: Layer) => intersectWithLayer(shape, layer),
    localToWorldShape: (shape: Shape, source: Layer | Frame) => localToWorldShape(shape, source),
    worldToLocalShape: (shape: WorldShape, target: Layer | Frame) => worldToLocalShape(shape, target),
    layerLocalToFrameLocal: (shape: Shape, layer: Layer, frame: Frame) => layerLocalToFrameLocal(shape, layer, frame),
    unitedShapeOfLayers: (layers: Layer[]) => unitedShapeOfLayers(layers),
    scalePathData: (pathData: string, scaleX: number, scaleY: number) => scalePathData(pathData, scaleX, scaleY),
    translatePathData: (pathData: string, dx: number, dy: number, scaleX?: number, scaleY?: number) =>
      translatePathData(pathData, dx, dy, scaleX, scaleY),
    shapeToPathData: (shape: LocalShape) => shapeToPathData(shape),
  },
  polygon: {
    computePolygonBounds: (rings: Point2D[][]) => computePolygonBounds(rings),
    localToWorldPolygon: (poly: LocalPolygon, source: Layer | Frame) => localToWorldPolygon(poly, source),
    worldToLocalPolygon: (poly: WorldPolygon, target: Layer | Frame) => worldToLocalPolygon(poly, target),
    frameLocalToLayerLocal: (poly: LocalPolygon, frame: Frame, layer: Layer) => polyFrameToLayer(poly, frame, layer),
    layerLocalToFrameLocal: (poly: LocalPolygon, layer: Layer, frame: Frame) => polyLayerToFrame(poly, layer, frame),
    polygonToSvgPathD: (
      poly: LocalPolygon,
      gridOffset?: { readonly x: number; readonly y: number },
      window?: { readonly k0: number; readonly r0: number; readonly k1: number; readonly r1: number },
    ) => polygonToSvgPathD(poly, gridOffset, window),
    deriveEdgeDisplayMode: (antiAliased?: boolean, ssdepMode?: boolean) => deriveEdgeDisplayMode(antiAliased, ssdepMode),
    isPointInPolygon: (point: Point2D, rings: readonly (readonly Point2D[])[]) => isPointInPolygon(point, rings),
    computeRingArea: (ring: readonly Point2D[]) => computeRingArea(ring),
    rasterizeRingsToMask: (rings: Point2D[][], width: number, height: number, gridX?: number, gridY?: number) =>
      rasterizeRingsToMask(rings, width, height, gridX, gridY),
    simplifyOpen: (points: Point2D[], epsilon: number) => simplifyOpen(points, epsilon),
    simplifyRing: (ring: Point2D[], epsilon: number) => simplifyRing(ring, epsilon),
    translatePolygon: (poly: LocalPolygon, dx: number, dy: number) => translatePolygon(poly, dx, dy),
    isPolygonsIdentical: (polys: readonly (LocalPolygon | undefined)[], epsilon?: number) => isPolygonsIdentical(polys, epsilon),
    scalePolygon: (poly: LocalPolygon, anchor: Point2D, sx: number, sy: number, angleRad?: number) => scalePolygon(poly, anchor, sx, sy, angleRad),
    rotatePolygon: (poly: LocalPolygon, center: Point2D, angleRad: number) => rotatePolygon(poly, center, angleRad),
    solveGizmoResizeScale: (mode, pointerLocalX, pointerLocalY, boxW, boxH, opts) =>
      solveGizmoResizeScale(mode, pointerLocalX, pointerLocalY, boxW, boxH, opts),
    measureGizmoResizeAnchor: (poly, thetaRad, mode) => measureGizmoResizeAnchor(poly, thetaRad, mode),
    regularShapeToLocalPolygon: (tool: 'rect' | 'pathellipse', rect: LocalRect, flags?: PolygonFlags) =>
      tool === 'rect'
        ? rectToLocalPolygon(rect, flags)
        : ellipseToLocalPolygon(rect, flags ?? { antiAliased: true }),
    ellipsePathToLocalPolygon: (rect: LocalRect, flags?: PolygonFlags) => ellipsePathToLocalPolygon(rect, flags),
    polygonToShape: ((poly: LocalPolygon | WorldPolygon) => polygonToShape(poly as LocalPolygon)) as GeometryService['polygon']['polygonToShape'],
  },
  point2d: {
    shapeToPoint2D: (shape: LocalShape) => shapeToPoint2D(shape),
    point2dToLocalShape: (rings: readonly Point2D[][], antiAliased: boolean) => point2dToLocalShape(rings, antiAliased),
    point2dToLocalPolygon: (rings: Point2D[][], flags?: PolygonFlags) => point2dToLocalPolygon(rings, flags),
    invertRings: (rings: Point2D[][], boundingW: number, boundingH: number) => invertRings(rings, boundingW, boundingH),
    isBoundingRing: (ring: readonly Point2D[], boundingW: number, boundingH: number) => isBoundingRing(ring, boundingW, boundingH),
    computePolygonBounds: (rings: Point2D[][]) => computePolygonBoundsP2D(rings),
    parsePathDataToRings: (pathData: string) => parsePathDataToRings(pathData),
    ringsToPathData: (rings: Point2D[][]) => ringsToPathData(rings),
  },
  gradient: {
    scaleGradient: (g, sx, sy) => scaleGradient(g, sx, sy),
    translateGradient: (g, dx, dy) => translateGradient(g, dx, dy),
    gradientCoverageSupportRect: (g) => gradientCoverageSupportRect(g),
    gradientContentToken: (g) => gradientContentToken(g),
  },
  alpha: {
    traceAlphaRings: (pixels, width, height, threshold, simplifyEpsilon) =>
      traceAlphaRings(pixels, width, height, threshold, simplifyEpsilon),
  },
  distanceField: {
    computeEdt: (mask, w, h, inside) => computeEdt(mask, w, h, inside),
  },
  getScale: (frame: Frame, camera?: CameraState) => (camera || frame.camera).k,
  asWorldRect: (r: Rect) => asWorldRect(r),
  asLocalRect: (r: Rect) => asLocalRect(r),
};
