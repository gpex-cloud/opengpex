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
 * Internal System Command IDs
 * The core engine and built-in services communicate via these IDs.
 * These commands are marked as Protected, preventing third-party plug-ins from intercepting them.
 */

// 1. Viewport & Transform
export const ADV_VIEWPORT_ROTATE = 'adv.viewport.rotate';
export const ADV_VIEWPORT_ROTATE_LEFT = 'adv.viewport.rotate_left';
export const ADV_VIEWPORT_ROTATE_RIGHT = 'adv.viewport.rotate_right';
export const ADV_VIEWPORT_FLIP = 'adv.viewport.flip';
export const ADV_VIEWPORT_FLIP_H = 'adv.viewport.flip_h';
export const ADV_VIEWPORT_FLIP_V = 'adv.viewport.flip_v';
export const ADV_VIEWPORT_STRAIGHTEN = 'adv.viewport.straighten';
export const ADV_VIEWPORT_FIT = 'adv.viewport.fit';
export const ADV_VIEWPORT_ACTUAL = 'adv.viewport.actual_size';
export const ADV_VIEWPORT_ZOOM = 'adv.viewport.zoom';
export const ADV_VIEWPORT_RESET = 'adv.viewport.reset_transform';


// 2. Frame & Creation Management (Frame/Creation)
export const ADV_FRAME_BRANCH_FILE = 'adv.frame.branch.file';
export const ADV_FRAME_BRANCH_CROP = 'adv.frame.branch.crop';
export const ADV_FRAME_RESIZE_CANVAS = 'adv.frame.resize_canvas';
export const ADV_FRAME_REVERT = 'adv.frame.revert';
export const ADV_FRAME_RESAMPLE = 'adv.frame.resample';
export const ADV_FRAME_REPLACE = 'adv.frame.replace';
export const ADV_FRAME_REMOVE = 'adv.frame.remove';
export const ADV_FRAME_TRUNK = 'adv.frame.trunk';
export const ADV_FRAME_SET_DRAFT = 'adv.frame.set_draft';
export const ADV_GPEX_PACK = 'adv.gpex.pack';
export const ADV_GPEX_UNPACK = 'adv.gpex.unpack';
/** Export-to-file logic (egest decision + GPU render + files.encode → Blob). */
export const ADV_FRAME_EXPORT_ENCODE = 'adv.frame.export.encode';

// 3. Asset Management
export const ADV_ASSET_SYNC = 'adv.system.asset.sync';

// 3. Layer Management
export const ADV_LAYER_TOGGLE_ALL = 'adv.layer.toggle_all';
export const ADV_LAYER_TOGGLE_OTHERS = 'adv.layer.toggle_others';
export const ADV_LAYER_MERGE_DOWN = 'adv.layer.merge.down';
export const ADV_LAYER_MERGE_VISIBLE = 'adv.layer.merge.visible';
export const ADV_LAYER_MERGE_RASTERIZE = 'adv.layer.merge.rasterize';
export const ADV_LAYER_MERGE_RASTERIZE_GROUP = 'adv.layer.merge.rasterize_group';
export const ADV_LAYER_MERGE_GROUP_DOWN = 'adv.layer.merge.group_down';
export const ADV_LAYER_MERGE_BACK = 'adv.layer.merge.back';
export const ADV_LAYER_MERGE_SELECTED = 'adv.layer.merge.selected';

// 4. Clip & Selection Operations
export const ADV_LAYER_CLIP_CUT = 'adv.layer.clip.cut';
export const ADV_LAYER_CLIP_COPY = 'adv.layer.clip.copy';
export const ADV_LAYER_CLIP_PASTE = 'adv.layer.clip.paste';
export const ADV_LAYER_CLIP_DRILL = 'adv.layer.clip.drill';
export const ADV_LAYER_CMDJ_COPY = 'adv.layer.cmdj.copy';
export const ADV_LAYER_CMDJ_CUT = 'adv.layer.cmdj.cut';
export const ADV_LAYER_MASK_TOGGLE = 'adv.layer.mask.toggle';
export const ADV_LAYER_MASK_INVERT = 'adv.layer.mask.invert';
export const ADV_LAYER_MASK_REMOVE = 'adv.layer.mask.remove';
export const ADV_LAYER_MASK_CLEAR = 'adv.layer.mask.clear_all';

// 4b. Bitmap Mask Operations
export const ADV_LAYER_BITMAP_MASK_ADD = 'adv.layer.bitmapMask.add';
export const ADV_LAYER_BITMAP_MASK_UPDATE = 'adv.layer.bitmapMask.update';
export const ADV_LAYER_BITMAP_MASK_APPLY_BATCH = 'adv.layer.bitmapMask.apply_batch';
export const ADV_LAYER_BITMAP_MASK_REMOVE = 'adv.layer.bitmapMask.remove';
export const ADV_LAYER_BITMAP_MASK_TOGGLE = 'adv.layer.bitmapMask.toggle';
export const ADV_LAYER_BITMAP_MASK_CLEAR = 'adv.layer.bitmapMask.clear_all';

// 4c. Clipping Mask Operations
export const ADV_LAYER_CLIP_MASK_TOGGLE = 'adv.layer.clipMask.toggle';
export const ADV_LAYER_CLIP_MASK_RELEASE_GROUP = 'adv.layer.clipMask.release_group';

// Adjustment masks (the grade chain) — toggle / remove one entry, or clear
// the whole chain in one undo step (the group row's stack delete).
export const ADV_LAYER_ADJUST_MASK_TOGGLE = 'adv.layer.adjustMask.toggle';
export const ADV_LAYER_ADJUST_MASK_REMOVE = 'adv.layer.adjustMask.remove';
export const ADV_LAYER_ADJUST_MASK_REMOVE_ALL = 'adv.layer.adjustMask.removeAll';

// Layer render effects (A8) — toggle one chain entry's enabled flag. This is
// the ONLY effect command in the adv namespace: it mutates document state
// (the chain), so it belongs here like its mask siblings. The effects
// drawer's OTHER commands stay plugin-owned — they drive the drawer's gesture
// session (begin/fast/commit), and `openEffectInstancePanel` is pure UI
// routing (pushes the
// drawer onto activeSidebarIds + sets a signal), which cannot be an adv
// command; those dispatch by protocol id through actions.executeCommand.
export const ADV_LAYER_EFFECT_TOGGLE = 'adv.layer.effect.toggle';

// Non-destructive pixel filters (Layer.filters) — maskless whole-image add,
// mask commit, param update, toggle, remove.
export const ADV_LAYER_FILTER_ADD = 'adv.layer.filter.add';
export const ADV_LAYER_FILTER_SET_MASK = 'adv.layer.filter.setMask';
export const ADV_LAYER_FILTER_UPDATE_PARAMS = 'adv.layer.filter.updateParams';
export const ADV_LAYER_FILTER_TOGGLE = 'adv.layer.filter.toggle';
export const ADV_LAYER_FILTER_REMOVE = 'adv.layer.filter.remove';
export const ADV_LAYER_FILTER_REMOVE_ALL = 'adv.layer.filter.removeAll';

// 5. Irregular Selection (lasso / wand / AI matting → polygon → bitmap mask)
//
// Note: there is intentionally NO `set` / `clear` adv command
// here. Producers (lasso / wand handlers, AI matting pipelines) write the
// frame's `irregularCropBox` directly via `actions.setIrregularCropBox`,
// matching the rect/pathellipse pattern of writing `imageCropBox` /
// `canvasClipBox` directly. The only adv command in this group is
// `toLayerMask`, which is an irreducible 3-step transaction (project +
// bake + addBitmapMask + clear) that needs the executeCommand atom.
export const ADV_LAYER_CLIP_TO_MASK = 'adv.layer.clip.toMask';

// 7. System Signals
// Used to synchronize temporary flags across plug-ins in the global state
