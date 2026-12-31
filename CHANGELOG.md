# Changelog

All notable changes to OpenGPEX are documented in this file.

## 2.7.2

- Files: When a document format needs an engine that is not yet on disk, a small on-screen panel shows real download progress; engines that are already available never flash it.
- New Document: The dialog stays open while the blank document is created — the button shows progress, the form locks so what you see matches what will be created, and a failure keeps your settings for an immediate retry.

## 2.7.1

- Workspace: The tools inside a drawer group keep their configured order even when the group has never been positioned on a sidebar.

## 2.7.0

- Filters: A new **preview window** in the Filters drawer shows the filtered crop live while a dial drags. On open it parks itself on the most detailed region of the picture (foliage, architecture, texture — never a blank sky), and it stays put while you drag so the feedback never jumps around.
- Filters: Dragging a filter dial no longer recomputes the whole picture at reduced quality — only the chain from the dial you are actually touching runs, and stages above it keep their already-rendered detail. Large documents keep upstream sharpness during a drag.
- Filters: Dragging a **gradient handle** now slides a dark weight mask over a frozen photo — you see exactly where the gradient acts while the drawer's preview window shows the real result. The picture itself re-renders once, at full quality, on release.
- Filters: Linear gradient handles now show direction (square on the strong side, triangle on the weak side), the **Invert gradient** button hides during a drag so fast flicks cannot cancel it, and entering filter or gradient editing automatically leaves brush mode.
- Filters: **Film Grain** size now scales relative to the image's short edge, so grain looks consistent across resolutions when viewed fit-to-screen.
- Viewport: Fit, actual-size and zoom views now reserve clearance for the bottom **Tab Dock**, so images no longer sit behind it.
- Layers: Layer thumbnails decode asynchronously to prevent drawer animation stutter when opening or refreshing large multi-layer documents, and filter and mask group rows share the same count-then-delete badge order.

## 2.6.8

- Layers: The layer list now runs on the editor's own lightweight motion engine — dragging rows to reorder, the temporary collapse of attached stacks during a drag, and the sublayer / mask / effect / filter fold-outs all animate consistently.
- Workspace: Group Tabs share the same motion engine — reordering no longer jitters when a sibling drawer changes height or when tabs have different widths.

## 2.6.7

- AI Tools: model download state now stays truthful and in sync — revisiting a tool tab no longer flashes a "checking" state or shifts the panel height, and downloads, imports and deletions update the AI tools and Settings together.
- Workspace: **Group Tabs** reordering is rebuilt — a small drag threshold prevents accidental drags on clicks, and neighbouring tabs glide consistently while you reorder.
- Panels: the **Engine Inspector**, **Storage**, **Layout** and **Format Strategy** floating panels gain an expand/collapse toggle between compact and enlarged sizes, floating panels share one set of size presets, and they anchor more reliably near their trigger.
- Theme: switching light/dark now cross-fades smoothly instead of snapping.

## 2.6.6

- Presets: **Sepia** now renders as a true warm-brown toned monochrome — it previously came out as plain black-and-white.
- Presets: **Teal & Orange** and **Cinematic Look** now read as a lighter dose of themselves at Weak and Medium strength — their colour character no longer drifts at lower strengths.
- Presets: A fidelity pass over the built-in grades — **Film Warm** gains neutral shadows and quieter greens, **Food** keeps greens fresh instead of neon while tomatoes and sauces still pop, **Golden Hour** keeps some blue in the sky under the amber, **Moody** protects skin and orange tones from its earthy desaturation, **Vintage** warms its highlights, **Slide** keeps neutrals clean, **Teal & Orange** deepens its teal floor, and **Vivid** keeps whites bright.
- Looks: **Tri-X Grain** now reads clearly grainier and coarser than the Film Grain look — closer to the real stock's heavy silver grain — and **Flash Film** falls off much harder toward the frame edges, like an on-camera flash.

## 2.6.5

- Presets: A new **Presets** drawer joins the Tune group — 22 colour grades, six ready-made Looks that combine a grade with film texture or a vignette, and your own saved looks in one wall. Save, rename, export and import looks as files; grades and the whole look reset with one click, and hand-made edits always survive.
- Presets: Four new Looks — **Film Grain** (cool film + soft grain), **Tri-X Grain** (hard black-and-white grain), **Faded Film** (washed print with light grain) and **Cinematic Look** (teal-and-orange with a theatrical vignette) — plus **Portrait Vignette** grounding and everyday scene grades for **Food**, **Landscape**, **Moody**, **Sepia** and **Warm Airy**. Strength tiers keep true monochrome black-and-white at every level.
- Filters: A new **Film Grain** filter renders real silver-halide grain — clumped, stronger in midtones, fading to nothing in deep shadows and highlights — with **Amount**, **Size** and **Roughness** dials. The existing Add Noise filter is unchanged. Looks now preview the actual grain and vignette on their cards.
- Workspace: Drawer group tabs collapse to icons when inactive, the Presets header shows its preset count, and drawer tabs, icons and the Tab Dock receive visual polish.

## 2.6.4

- Filters: Add Noise gains a **Gaussian Grain** switch — bell-shaped, photo-like grain as an alternative to the flat film grain — and a **Seed** dial (0 keeps each filter's own pattern; a number pins it).
- Filters: Vignette gains **Offset X / Offset Y** to slide the falloff centre, and **Roundness** to morph the shape from a frame-fitting ellipse to a perfect circle.
- Filters: The noise panel now shows a **Monochrome** switch (luminance grain vs colour noise) — previously this was an implicit default with no control.

## 2.6.3

- Workspace: Related drawers now fold into a single bar slot — the **AI** group (AI Bridge, Comfy Bridge, AI Tools) and the **Tune** group (Adjustment, Filters, Layer Effects). Hover a group pill to see its members, click to open, and switch members from tabs inside the panel.

## 2.6.2

- Retouch: Four new toning brushes join the panel — Dodge brightens, Burn darkens, Sponge boosts or tames saturation, and Red Eye clears flash red-eye — each with its own dials, and Dodge and Burn gain a Protect Tones switch that keeps colours true while toning.
- Filters: A filter born while a selection is active now confines itself to that selection; a new or different selection later births its own separate instance, so differently-scoped looks stack instead of overwriting each other.
- Workspace: The craft panel no longer empties when you momentarily leave craft mode (for example pressing Space to pan).
- Brushes: The texture paint brush "Sponge" is renamed "Sea Sponge" to make room for the new Sponge retouch tool.

## 2.6.1

- Workspace: Internal engineering cleanup — nothing visible changes in this release.

## 2.6.0

- Masks: Adjustments and filters can now be faded with a gradient — drag a linear or radial falloff on the canvas and the effect eases out along it, with a draggable midpoint to rebalance the fade.
- Masks: Mask editing now holds a single focus — starting to edit another mask hands the canvas over and retires the previous editor, so two editors can no longer fight over the same strokes.
- AI Bridge: Both AI drawers gain an input source picker — generate from the active layer, the merged frame, or the active layer with the selection acting as an inpainting mask.

## 2.5.6

- Workspace: Entering selection mode or Re-Canvas from another tool now remembers that tool — leaving either returns you to where you were instead of dropping to the default, and picking a different tool yourself cancels the memory.
- Color: The native screen sampler now lives inside the eyedropper button's dropdown menu, below the two canvas sampling modes, instead of standing alone in the toolbar.

## 2.5.5

- Filters: Three new single-dial filters — Texture brings out fine surface detail, Clarity adds punch to midtones while protecting highlights and shadows, and Dehaze removes or adds atmospheric haze — each live on the canvas as you drag.
- Filters: Group buttons in the Filters drawer header now show a small dot while that group's dials hold non-default values, so applied filters stay visible from any group.
- Adjustments: Curves masks in the Layers panel gain an "Open in Adjustments drawer" button — the Curves panel overlays that saved curve read-only in amber dashes until dismissed.

## 2.5.4

- Color: New HSL colour mixer with eight bands and a target-adjustment tool — press any colour on the canvas and drag to shift its hue, saturation or brightness, with greys, pastels and highlights protected.

## 2.5.3

- Workspace: Refined the look of the Layers panel — tighter seamless rows, larger thumbnails, and cleaner highlights for masks, groups and menus.

## 2.5.2

- Presets: Six built-in looks — Vivid, Portrait, Film Warm, Film Cold, Golden Hour and Night — now use the new white-balance and highlight/shadow sliders for richer, more faithful grading.
- Presets: Preset thumbnails now render the new white-balance and highlight/shadow sliders correctly.

## 2.5.1

- AI Bridge: Both AI drawers can now generate inside your current selection.
- AI Bridge: ComfyUI results gain a landing split button — new layer, branch frame, or new frame.
- AI Bridge: Oversized generative results now land scaled to exactly fill the canvas (overflow cropped).
- AI Bridge: New built-in workflow "Inpaint with Selection (UNET/CLIP/VAE)".
- AI Tools: The AI Eraser now respects holes in a selection.

## 2.5.0

- Filters: A new Filters drawer brings three new filters — Add Noise, Vignette and Motion Blur — each with its own dials.
- Filters: Filters are grouped into Blur, Sharpen, Noise, Pixelate and Lens Correction.
- Workspace: Cutting or clipping a layer that carries live filters now bakes the filtered pixels into the result, so the cut edge matches what you see.
- Workspace: The presets panel tab "Filters" is renamed "Presets" — the word Filters now refers only to the new filter system.

## 2.4.4

- Updates: The app now checks for updates at least once per day (in addition to the existing 12-hour cycle), so a new release surfaces promptly even after skipped days.

## 2.4.3

- Retouch: Clone, Heal, Blur and Sharpen strokes now take their shape from the brush picked in the Retouch panel — all 19 brushes render exactly as with the Brush tool, and the Retouch panel remembers its own brush and dials.
- Retouch: A new "Brush Tip Parameters" section adds 16 dials — Taper, Roundness, Angle, Follow, Wet Edges, Texture, Noise, Transfer, Spacing and more — for shaping retouch strokes.
- Retouch: A "Reset all to defaults" menu action restores every retouch mode and brush dial in one click (Brush and Eraser settings are untouched).
- Heal: Fixed ghost shadows along a dragged stroke, streak artifacts inside healed spots, and overly grainy results; heal no longer skips parts of a stroke.
- Wand: Tolerance is now adjustable in the options bar and remembered.
- Workspace: Number fields now step with the arrow keys, faster the longer you hold; fixed drawer button placement and section reordering glitches.
- Brushes: The brush panel shows only the controls each brush can actually use, and its amber highlights follow each tool's own settings.

## 2.4.2

- Brushes: The Transfer Opacity dial is back — with a pen, light pressure now caps how dark an area can get no matter how long you scrub it, while heavier pressure allows darker buildup (with a mouse, strokes behave as before because mouse input carries no pressure).
- Brushes: Dragging any slider in the brush panel is smooth again — values keep following the drag and settle into place when the slider is released.
- Brushes: The brush panel's "Reset all to defaults" action is now shown in red, matching its wipe-every-tuning scope.
- Brushes: The brush list now opens with the currently selected brush centered in view instead of scrolled to the top.

## 2.4.1

- Brushes: Scatter brushes (Spatter, Charcoal, Sketching Pencil and others) now spread their dots evenly around the stroke instead of piling them along the centerline.
- Brushes: Thick Paint strokes are now smooth and opaque — the individual dab structure no longer shows through as overlapping coin-shaped blobs.
- Brushes: Spatter dots no longer suddenly grow far larger than the brush size mid-stroke.
- Brushes: Stroke ends no longer grow a thin tail or a small bump caused by an old leftover setting.
- Brushes: A new "Reset all to defaults" action in the brush panel restores every brush to its factory parameters in one click (your saved custom brushes and per-tool brush choices are untouched).
- Brushes: The Transfer Opacity dial is temporarily hidden — it currently behaved identically to Transfer Flow and will return once it can genuinely lower a stroke's opacity ceiling under light pressure.

## 2.4.0

- Brushes: 12 new factory brushes arrive in a new Paint category — Chalk, Sketching Pencil, Willow Charcoal, Spatter, Grunge Stamp, Sponge, Bristle Flat, Thick Paint, Watercolor, Ink Bleed, Canvas Texture and Confetti.
- Brushes: New brush settings — Flow, Airbrush build-up, Wet Edges, Texture, Noise, Transfer and Color Dynamics — and the brush panel is regrouped into collapsible sections with per-row modified indicators.
- Retouch: Blur, Sharpen, Mosaic, Clone and Heal now show a preview rendered by the same engine that produces the final result — what you see while holding the stroke is exactly what you get on release, at any zoom level and under any layer stack. Clone also responds faster while dragging.
- Mosaic: Mosaic is now made of square blocks aligned to the pixel grid — strokes start and end square, straight strokes lock to an axis while you hold the key, and a dedicated Block Size control replaces borrowing the brush diameter.
- Storage: Saving is more robust on large documents — an interrupted save no longer strands pictures, and dev-mode hot reloads keep image caches alive.
- Filters: Blur, Sharpen and Mosaic strokes could sample slightly wrong pixels on some GPUs; the painted filter masks are now also stored losslessly.

## 2.3.5

- Pen: Dark specks are now also gone from the stroked outlines of feathered vector shapes — the previous fix covered fill-only edges, this one completes shapes whose stroke color differs from their fill.

## 2.3.4

- Performance: Dragging the Edge Feather or Blur sliders on a large image now stays smooth — the canvas previews at a lighter resolution during the drag and returns to full detail the moment you release.
- Pen: Feathering a vector shape now fades its edges outward instead of eating into the shape — the shape keeps its size, and the stroke ring fades together with the fill.
- Pen: Blur on a vector shape now spreads past the shape's edges instead of stopping at an invisible rectangle.
- Layers: Rasterizing or merging layers now keeps their soft Edge Feather and Blur halo instead of cropping it at the old bounding box, so the baked pixels match what you saw on canvas.
- Pen: The pen panel is reorganized into two tabs — "To Shape" holds Fill, Stroke and Create Shape Layer; "To Mask / Selection" holds Mask Feather, Apply as Mask and Convert to Selection.
- Pen: Feathered vector shapes no longer show dark specks along their outline.
- Workspace: The Edge Feather slider now goes up to 40 px.

## 2.3.3

- Selection: Expanding or contracting a selection now lands its edge exactly where it should — some shapes previously gained or lost several pixels along the boundary because of an inaccurate distance computation.

## 2.3.2

- Selection: Self-crossing selections (a figure eight, a star drawn in one stroke) now show and cut the true enclosed area — the hollow crossing center stays outside the selection, and Layer via Cut no longer punches through it.
- Selection: Combining selections (Shift/Alt) and Invert Selection now keep every island of a multi-part selection instead of dropping or re-filling half of it.
- Selection: A failed selection combine or invert now keeps your current selection and shows a notice instead of silently clearing it.
- Selection: Quick retraced strokes no longer drop the whole selection when the trail doubles back on itself — tiny stray fragments are cleaned up before committing.
- Selection: Rotating a multi-part selection (Peel) now frames all of its parts, not just the first.

## 2.3.1

- Markers: Large ellipse markers draw with a smooth rounded outline again instead of showing faint flat segments along the edge.
- Performance: Retouching or moving layers on a canvas that has marker shapes on it no longer stutters — markers keep their already-drawn pixels instead of being redrawn from scratch every frame.
- Workspace: Deleting an earlier branch no longer causes the next one to reuse an existing number — numbering now continues past the highest existing one.

## 2.3.0

- Layers: Clipping masks are here — clip any layer to the opaque shape of the layer directly below it. Create or release from the layer row menu or with Cmd+Opt+G; a badge marks the mask layer and shows how many layers it clips.
- Layers: Clipping groups stay alive when you reorder layers — the group remains anchored around the moved mask, layers left without a mask are released instead of silently re-attaching elsewhere, and masks with eraser strokes or shapes cut the content along their true edges.
- Workspace: Dropdown submenus now show each item's keyboard shortcut next to its label.
- Workspace: The drawer corner pill stays visible while the pointer is anywhere over the expanded panel, and the collapsed rail centers on its anchor.

## 2.2.19

- Workspace: Pen path drafts now follow canvas resizing, resampling and image replacement instead of staying behind the artwork.
- Pen: Curve focus now spans the working draft and the selected shape layer. Selecting a layer on the canvas or in the layers panel moves the focus onto it, the focused curve draws solid while every other pen curve draws dashed, and anchor highlights no longer bleed onto matching indices of other layers.
- Pen: Curve actions now tell "selected" from "all". "Apply as Mask", "Convert to Selection" and "Create Shape Layer" convert the selected curve with an all-curves option in their dropdowns, clearing splits into "Clear Selected Path" and "Clear All Drafts", and "Release Path to Draft" appends to the existing draft instead of replacing it.
- Pen: Shape layers stay editable while an unsaved draft is on the canvas. Anchors remain draggable (the closer surface wins a click), and Fill / Stroke / Stroke Width always follow the focused curve family.
- Pen: Double-clicking a draft curve while another tool is active now jumps into the pen tool with that curve selected.

## 2.2.18

- Workspace: Layer list rows now align edge-to-edge with the panel header, and the Channels view matches.
- Workspace: Layer numbers no longer count group rows, so row numbering stays gap-free.
- Workspace: Selected layer highlight in light mode is now indigo and no longer blends into an expanded group's surface.
- Workspace: Hovering a group row now outlines every member layer on the canvas, collapsed groups included.
- Workspace: Double-click a group's drag handle to collapse or expand it, and group rule lines are now neutral gray in both themes.
- Color: Dark mode now gives layer type badges, the text badge and the collapsed group badge a black card with white glyphs.
- Workspace: A new "Visible Rows" setting in Settings > Layers caps how many rows show before the list scrolls.
- Workspace: Painting on a photo right below recent strokes now joins those strokes' Drawing Group instead of creating a detached layer.
- Workspace: New stroke groups now start expanded, and joining an existing group no longer changes its collapsed state.
- Workspace: The colored nature bar on layer rows is wider and easier to spot.
- Export: The resize/export controls in Image Info now start collapsed.
- Workspace: Toggling loop while an animation is playing now applies immediately.
- Performance: Committed brush layers stop re-rasterizing every frame while other tools draw, fixing stutter when retouching beneath large paint layers.

## 2.2.17

- Performance: Brush and retouch strokes on both 8-bit and 16-bit documents now appear instantly on pen-up without blocking the next stroke, while preserving full 16-bit precision across saves and reloads.
- Retouch: Painting Mosaic on large canvases now stays smooth as the painted area grows, matching Blur and Sharpen.
- Fixed: Animated GIF playback frames no longer render blank, and eraser focus mask previews stay intact after a page refresh.
- Storage Info: Added high-precision paint data entries to the storage breakdown and layer details, and fixed false orphan counts for active paint layers.

## 2.2.16

- Retouch: The Clone Stamp is now always a clean round brush — it no longer takes on the shape of the brush selected in the Brush tool.
- Retouch: Clicking a tool in the Retouch panel now switches to the Retouch tool when it isn't active yet.
- Retouch: Clone Stamp now copies at full resolution and full bit depth — cloned texture stays sharp on large canvases, and 16-bit documents clone bit-exact.
- Retouch: cloning far away from the sampled anchor — or across very large canvases — no longer slows down or reserves extra memory; capture cost stays proportional to the stroked area.
- Retouch: Fixed a color shift when a heal or clone stroke covered strokes made earlier in the same drag.
- Retouch: Fixed heal strokes on 16-bit documents (sRGB, Display P3, Adobe RGB) shifting the color of the entire layer — every additional stroke no longer drifts strokes that were already placed.
- Retouch: Fixed the Clone Stamp's outline rings not lining up.
- Retouch: Results that heal or clone place on a new layer keep 16-bit quality.
- Retouch: Heal now samples 16-bit documents at full precision and captures sharper detail on large canvases.
- Color: Fixed dark or wrongly tinted brush and retouch results on wide-gamut documents (ProPhoto, Adobe RGB, Rec.2020).
- Color: Wide-gamut documents (ProPhoto, Adobe RGB) no longer open too dark, and their brightness no longer jumps after a refresh.
- Color: Heal and Clone strokes now keep accurate colors on wide-gamut documents instead of shifting toward the document profile.
- Image Formats: Rec.2020 PNG files now import and export with correct colors.
- Image Formats: TIFF, JPEG and AVIF files carrying a rotation tag or box now open upright instead of sideways.
- AI Tools: The AI Eraser's Replace mode no longer flattens 16-bit documents to 8-bit — the edited layer keeps its full color depth.
- Export: 16-bit Adobe RGB and ProPhoto exports now match their embedded ICC profiles exactly.
- Color: Fixed the color mismatch in effect preset thumbnails.
- Workspace: Fixed undo behaving incorrectly when the first edit on a freshly opened document was a paint stroke.

## 2.2.15

- AI Upscaler: Replace mode now preserves the document's color profile and depth, and keeps the source so replaced content can be restored.
- Internal: the color engine modules (engine/color) moved to a dedicated top-level color module (core/color) — no functional changes.

## 2.2.14

- Fixed: long dab-brush strokes no longer fall behind the cursor mid-stroke and snap back toward the start — the stroke now tracks the pointer all the way through the drag.

## 2.2.13

- Masks: new tint toggle on mask rows — see where a mask paints, colored on canvas (filter/eraser red, restore blue).
- Retouch: holding Alt to restore now lights the mask tint while you stroke.
- Eraser: painted Restore masks now shield rescued areas from later erasing; hide or delete the mask to lift the shield.
- Eraser: restore rows drop the pencil action — hold Alt while erasing to paint into a restore mask.
- Layers: eraser/restore mask pairs now sit side by side in mask lists, newest pair on top.
- Performance: top-layer erasing is now fast on photo layers too.
- Fixed: texture brushes keep their grain on the first stroke after a refresh.
- Brush: Save-as-New is hidden for now (it would lose a texture brush's grain).
- Fixed: mask group popups could stay open after editing ended.

## 2.2.12

- Performance: dragging Blur, Clip Feather, or any color slider on a large image now previews live while you drag and snaps back to full sharpness the moment you release — no more frame drops on layers that carry blurs or pixel filters.
- Color: Blur can now be confined to a selection — it applies only inside the frozen selection shape, with a feather-soft boundary and zero effect outside it.
- Color: a new Clip Feather slider in the adjustment drawer softens the boundary of a selection-confined adjustment, and it can be dragged live.
- Color: Blur strength now goes up to 40 (previously 20) for adjustment and retouch blur.
- Retouch: painting Blur, Sharpen or Mosaic no longer slows down as the painted area grows.
- Fixed: color-adjustment edits on layers that also carry blurs or pixel filters now take effect immediately, instead of being ignored until another edit lands.
- Fixed: selection-confined adjustments no longer drift off their region on vector layers.
- Selection: pressing outside a selection while transforming it now commits it on the spot, so the replacement selection can be drawn immediately.
- Layers: setting Blur back to 0 no longer leaves an empty mask row in the Layers drawer.
- Changed: when a layer has both Edge Feather and Blur, feathering now applies before blurring — results differ slightly at large strengths.

## 2.2.11

- Retouch: hold Alt while using Blur, Sharpen or Mosaic to temporarily restore (erase) painted coverage — release, even mid-stroke, snaps right back to painting.
- Retouch: the Paint/Restore choice for Blur, Sharpen and Mosaic is now a live indicator that follows Alt instead of a clickable toggle.
- Retouch: clone sources now survive an app refresh.

## 2.2.10

- Eraser: hold Alt to temporarily restore erased areas — release (even mid-stroke) snaps right back to erasing; Tab no longer switches between erasing and restoring.
- Eraser: start a stroke with Shift to erase into a brand-new mask record instead of adding to the existing one.
- Performance: brush and eraser strokes no longer drop frames on layers that carry several masks.
- Performance: erasing on the top layer of a multi-layer document now skips redrawing the layers underneath, keeping strokes smooth on complex files.
- Layers: bitmap mask rows are now labeled "#N Eraser Mask" / "#N Restore Mask", and multi-mask group rows are tidier — family name and count only, with the count right-aligned.

## 2.2.9

- New non-destructive pixel filters: Blur, Sharpen and Mosaic apply where you brush and stay fully editable — the original pixels are never changed.
- The three retouch tools are rebuilt on this filter system: a stroke now paints an editable filter mask (with brush hardness, a Paint/Restore choice, and selection limits) instead of baking the effect into pixels, so results can be re-tuned or removed at any time.
- New "Filters" group in the Layers panel: every filter instance stays listed (even when switched off), with show/hide, delete, and one-click jump back to its retouch tool.
- Filter stacks survive layer copy, merge, resize and .gpex round trips.
- Retouch: strokes no longer pick up content from layers above the one you are retouching; a new "Current & Below / Current Layer" choice controls how much of the stack feeds the fix.
- Heal and clone: fix-up brushes now honor the set brush size and land centered under the crosshair instead of shrinking and offsetting on large documents.

## 2.2.8

- Workspace: every craft tool — Brush, Marker, Pen, Text, and Retouch — now has its own self-contained panel inside a unified tool container, replacing the old shared craft drawer. Panels remember your settings and open straight onto the active tool, and sliders gain exact typed value entry next to them via a new shared parameter engine.

## 2.2.7

- Brush: textured dab brush strokes now preserve full 16-bit wide-gamut color precision after release, eliminating banding and color shifts between the live drag preview and the committed layer.
- Layers: live vector, text, and color layers now display their layer type instead of a misleading 8-bit depth badge in the image info panel, and use a distinct active indicator color in the layers list.

## 2.2.6

- Color: fine-tuning a picked color through the RGB or HSL number fields no longer silently flattens wide-gamut colors to ordinary sRGB — the other channels and the color space are preserved at full precision.
- Color: recent colors and harmony suggestions now remember the full color, so wide-gamut picks re-enter the panel just as wide as they left it; older saved recents keep working.
- Color: Reset restores the exact originally picked color instead of its 8-bit approximation.

## 2.2.5

- Workspace: Merge Down now works naturally around groups — merging onto a group adds the layer into it as its topmost member, and the bottom layer of a group merges straight into the layer below the group, cleaning up groups left empty.
- Workspace: group rows gain a "Merge Down" action that flattens the whole group together with the layer beneath it (alongside the existing in-place Rasterize).
- Workspace: merged and rasterized results no longer get pulled back into automatic drawing groups when you keep drawing.
- Workspace: Merge Visible no longer leaves an empty group behind when all of a group's visible layers merge away; groups with hidden members are kept.

## 2.2.4

- Brush: texture brushes gain a collapsible Texture Jitter section — dial the grain's size randomness, angle variation and scatter per brush, and save your settings into custom brushes.
- Brush: picking a brush now switches it for every tool at once — brush, eraser and retouch all follow the same pick instead of each tool remembering its own.
- Brush: fixed a brief brightening flash when lifting the pen after a texture stroke.

## 2.2.3

- Brush: the brush and eraser panels now share a global brush library — factory brushes (hard round, soft airbrush, ink taper, calligraphy flat, pixel pencil, charcoal pencil) plus your own saved ones follow you across documents, each tool remembers its last pick, and every brush remembers how you dialed it, with reset, update and save-as-new on the picker.
- Brush: the Charcoal pencil is now a true texture brush — it paints with real charcoal grain; texture strokes respect the active selection and fold into the Drawing Group like other marks, and the eraser works the same way when a texture brush is picked for it.
- Brush: brush thumbnails show the real stroke character, and old saved presets move into the library automatically.
- Brush: the tip Follow toggle now applies to texture brushes only — flat vector tips keep a fixed calligraphy angle while you turn, and long texture strokes preview faster.
- Workspace: the text panel's font dropdown no longer gets cut off by short panels, and the drawing panel's settings button gains a "reset to defaults" action for the current brush.

## 2.2.2

- Layers: consecutive brush strokes, text boxes, markers and pen shapes now fold into one collapsed "Drawing Group" — a long drawing session takes a single panel row. Expand it to edit any mark on its own; one Undo removes the newest mark together with the group it created.
- Layers: any layer group can now be flattened from its menu into a single image layer named after the group; hidden layers inside are left out.
- Brush: the on-canvas brush cursor now shows the brush glyph badge in its bottom-right corner, matching the eraser cursor.

## 2.2.1

- Workspace: the re-canvas Fit In / Fit Out presets now size and place the crop box correctly on rotated photos, including ones rotated a quarter turn.
- Workspace: the selection mode now survives a page reload, the same way your other tools do.
- Effects: the effects drawer remembers which effect tab you had selected.

## 2.2.0

- Brush: strokes render in real time while you drag and stay fast on long strokes; brush and marker previews appear in the correct layer order.
- Brush: calligraphic taper feels better — fuller entry, sharper exit, longer tails — and the tip no longer changes when you lift the pen. Double-click a taper slider to match the other end.
- Brush: with Smoothing on, a dotted guide shows the cursor-to-pen lag, and lifting the pen no longer snaps a straight line.
- Brush: tablet strokes no longer start collapsed or pulse when the pressure signal drops.
- Interface: the brush panel is regrouped, with collapsible Stroke & Taper and Dynamics sections.
- Workspace: your active tool survives a page reload.
- Brush: the marker preview now looks exactly like the finished shape.
- Engine: the first stroke after opening a document starts right away.

## 2.1.6

- Selection: Layer via Copy now honors the same "keep the selection" preference as Layer via Cut.
- Adjustments: the panel that opens after reload is also the panel that Reset applies to (Reset Current Panel no longer loses track of the opening choice).

## 2.1.5

- Effects: the effects drawer no longer adds hidden Undo steps — Cmd+Z always reverts your real edits, and tweaking a switched-off effect keeps its values while the effect stays off.
- Interface: the shadow direction dial now expands into a large floating dial while you drag (Shift for fine adjustment), with a live distance/angle readout.

## 2.1.4

- Effects: pressing Undo (Cmd+Z) with the layer effects drawer open no longer gets stuck undoing the drawer's own setup; it now undoes your actual last edit again.
- Onboarding: the welcome dialog is refreshed into a "What's New" overview of recent features and shows once again for existing users.
- Engine: internal GPU pipeline refactoring for maintainability and resource hygiene.

## 2.1.3

- Adjustments: tweaking adjustments no longer silently removes a disabled adjustment entry from the layer; explicit resets and deletions still clear every entry as before.
- Interface: double-click a drawer's title bar to collapse every other drawer docked on the same side (drag still lives on single click).
- Selection: the AI selection tool now has its own accent color in the clip toolbar.

## 2.1.2

- Layers: Stroke now offers the same Blend mode picker as Drop Shadow and Outer Glow — an outside or centered stroke can blend directly with the artwork behind the layer (Multiply darkens the stroke into the background, Screen brightens it out of dark scenes), while its inner half stays attached to the content.

## 2.1.1

- Layers: Drop Shadow and Outer Glow now offer a Blend mode picker that mixes the shadow or glow directly with the artwork behind the layer — Multiply deepens a shadow into the background color, Screen brightens a glow out of dark scenes, and all 16 modes are available. New effects default to Multiply (shadow) / Screen (glow); existing effects keep their current look.

## 2.1.0

- Layers: two new effects complete the glow family — Inner Glow tints the inner edge of any layer's visible content with a soft luminous band, and Inner Shadow presses a shaded ring into the inner edge (with an offset dial, blur, spread and strength).
- Layers: the layer effects suite is here — seven effects (Stroke, Shadow, Inner Shadow, Outer Glow, Inner Glow, Color Overlay, Grad Overlay) cover the everyday styling set, each with its own panel, blend modes and per-effect controls. Ready for real-world use.

## 2.0.74

- Layers: new Gradient Overlay effect — tint a layer's visible content with a two-color gradient (From / To), with Linear and Radial styles, an angle control for any direction, scale, strength and the full 16-mode blend picker.
- Layers: six ready-made gradient presets with high-contrast color pairs (Ibiza Sunset, Sublime Vivid, Kye Meh, Aqua Marine, Witching Hour, Moonlit Asteroid) — click one to fill both stops instantly.
- Layers: effect tabs are now grouped by effect family — outline first (Stroke), then glows and shadows, then overlays.
- Layers: gradient angle control greys out in Radial style, since a radial falloff has no direction.

## 2.0.73

- Layers: new Outer Glow effect — add a glowing halo around any layer's visible content, with color, blur, spread and strength sliders. Large spreads still follow the true content shape (letter gaps stay visible in the halo) instead of collapsing into a rectangle.
- Layers: every effect panel gains a reset button that restores the effect's factory-default settings in one click.
- Layers: effect tabs now always show their delete button — for a category not added to the layer yet it appears dimmed, so the tab row stays consistent.

## 2.0.72

- Layers: new Color Overlay effect — tint any layer's visible content with a single color while keeping every detail edge, with the full set of 16 blend modes (grouped like the reference product's menu) and a strength slider.
- Layers: the effects panel now lists only the effects that actually work (Stroke, Shadow, Color Overlay) — future effects join the list as they ship, instead of showing empty placeholders.
- Layers: the effects panel header gains a disable-all button that turns every effect off in one click (nothing is removed — each effect stays in its list and can be re-enabled).
- Brush: fix strokes with taper off occasionally failing to draw after a saved document is reopened (a frozen point list could block new strokes).

## 2.0.71

- Layers: new Drop Shadow effect — add a shadow behind any layer's visible content, with color, offset (drag the angle dial to point the shadow in any direction), softness, spread and strength.
- Layers: shadow spread grows the shadow outward before it softens, so tight halos and wide soft shadows stay distinct at the same size.
- Layers: effects with shadows stay sharp where masks, non-destructive erasures and cropped fragments cut the layer — outlines and shadows now follow the true visible edge everywhere.

## 2.0.70

- Layers: new layer effects — give any layer a Stroke outline drawn around its visible content, with color, size and inside / center / outside placement, and a live preview that follows your slider drags in real time.
- Layers: effects live in a dedicated panel — turn each effect on or off with an eye toggle, delete them, and switch between effect kinds from the panel header (each kind shows its on/off state at a glance, including the category dropdown).
- Layers: effect rows appear next to masks in the layers list, with quick jump and add buttons per effect kind.
- Effects: the effect list leads with the kinds that actually work today (Stroke, Shadow) instead of following the reference product's menu order.

## 2.0.69

- Storage panel: the topology tree becomes searchable and gains an integrity audit, so storage problems can be diagnosed directly from the panel instead of cryptic console warnings.

## 2.0.68

- Workspace: selection outlines (marching ants) now follow the Straighten preview in real time while you drag — they used to stay put and jump to the new position only after you released.
- Crop (Re-Canvas): after straightening, the crop box bar gains Fit In and Fit Out — one tap sizes the box to the largest upright area with no transparent corners, or to the full rotated image with corners kept. The box stays draggable and adjustable before you apply.
- Image Info: the Selection size card now shows the rectangle you actually drew — exact integers at any tilt, with the tilt angle annotated (hidden when the selection is straight) — instead of a larger, fractional bounding box.

## 2.0.67

- Workspace: new free-angle Straighten control in the View toolbar — drag the compass to level a tilted photo, hold Shift to snap to 15° steps, double-click to snap back to level. The readout keeps a running total of your corrections, and selections, outlines and HUD anchors follow the live preview in real time.
- Workspace: the ±90 rotate / flip buttons collapse into one compact menu, and the menu now aligns with the toolbar button instead of drifting off it.
- Adjustments: the adjustment drawer's Reset menu gains a Settings entry that sets which panel the drawer opens on by default — the Basic adjustments panel or the filter presets panel.
- Frames: fixed a rare glitch where animated or multi-page imports could create frames with colliding internal ids, producing duplicate-layer UI glitches — ids now carry a unique suffix.


## 2.0.66

- AI Tools: new AI Denoiser — NAFNet / SCUNet models with New Layer / New Frame outputs. Large-image warnings now key off megapixels, so ordinary photos no longer trigger them.
- AI Tools: the Denoiser and Upscaler keep 16-bit sources at full depth end-to-end (f32 inference, 16-bit output) and honestly narrow Adobe RGB / Display-P3 to sRGB before inference.
- Retouch: new Remove All Dust button in the Heal panel — one tap cleans dust specks across the whole layer, landing on the heal layer so the result stays undoable and erasable. A sensitivity slider trades cleaning strength against detail preservation; thin strokes and texture are protected.
- Color: fixed Hue Rotate showing NaN after an edit that left the adjustment arm partially filled.


## 2.0.65

- Retouch: the Mosaic tool expands into a five-tool retouch set — Heal, Clone, Mosaic, Blur and Sharpen — switchable with Tab, each with its own layer icon
- Retouch: free-entry stamp size alongside the XS–XL presets, plus an edge hardness slider from fully soft to razor sharp
- Adjustments: adjustment masks whose grade returns to neutral are now removed automatically instead of piling up as empty entries

## 2.0.64

- Edge Feather: feathering an irregular cut-out or lasso fragment no longer clips flat against the fragment's bounding box — the soft fade now extends fully around the shape, including where the contour touches the fragment edges

## 2.0.63

- Workspace: opening OpenGPEX in a browser without WebGPU now shows a clear explanation with per-platform supported browsers and a reload button — instead of a silently blank canvas
- Export: three one-click save presets in the Save menu — Avatar, Sharing and Banner — each exports a correctly sized JPEG in one tap without touching your export settings

## 2.0.62

- Rule-of-thirds composition guides are back, now always visible over rectangular selections and the canvas-resize frame — they no longer disappear while dragging or hovering, and they never appear over non-rectangular selections.
- Canvas resize (Re-Canvas) interaction fixes: diagonal dragging from the frame corners works again, the pointer now matches the action at every position (crosshair outside, move inside, resize at edges) consistently in every entry mode, and APPLY stays disabled until the frame actually differs from the canvas so a no-op apply can no longer wipe the active selection.

## 2.0.61

- Filters: 20 one-click photo looks with live previews of your own photo, applicable at Weak / Medium / Strong strength
- Filters: save your current look as a custom preset — rename it on its card, and share looks between devices with JSON export/import
- Filters: an applied preset keeps its highlight after a reload, and hand tuning always survives a look swap
- Workspace: drawer panels taller than the screen now scroll internally instead of pushing other drawer entries out of reach
- Healing: a new Heal mode in the Mosaic brush removes blemishes and small objects with the surrounding texture, on its own layer with full undo

## 2.0.60

- Image Formats: importing and exporting GIF files works again in the cloud deployment — the decoder/encoder libraries failed to load there since a recent release, showing an import error instead

## 2.0.59

- Selection: the transform handles now sit exactly on the marching-ants border and the pixel grid after scaling or rotating an upright selection, on every layer kind — previously the handle box could end up stranded between pixels while the selection itself looked snapped
- Selection: drawing a selection while a brush-stroke (or text, color, group) layer is active now snaps to the pixel grid exactly like selecting on an image layer — previously only selections drawn over image layers landed on the grid

## 2.0.58

- Layers: sweeping the layer list stays smooth at large layer counts — the per-row hover controls drop their decorative chrome layers, and rows outside the viewport skip rendering entirely while remaining in the list
- Layers: hovering a row in the layer list now also highlights that layer's outline on the canvas and follows it in the info panel — previously the list-side hover never reached them
- Layers: pressing a row's eye or lock control scales its icon slightly for feedback
- Storage: orphaned pool assets past a 10-minute age threshold are recycled automatically, the panel separates memory vs storage usage into distinct bars, and mislabeled detached-asset entries are corrected

## 2.0.57

- Markers: the inner edge of a star's thick outline now has sharp straight-line corners — matching the outer points — instead of small curved facets, at any stroke width while the hollow still exists
- Text: dragging a text layer's corner handle no longer makes characters flicker or briefly vanish mid-drag, even during long fast resizes of long text
- Markers: selecting a marker while the marker tool is off no longer overrides the shape kind you last picked in the panel; gestures that mean "edit this layer" (double-click, Cmd-click, Escape) still switch the panel to the selection's shape

## 2.0.56

- Markers: every marker shape is rebuilt around one rule — what you draw is what you get. The selection box hugs the drawn ink tightly instead of leaving an empty band, the drag preview appears from the first pixel and always matches the final render, clicks pass through empty interiors to the layers underneath, and thick outlines stay one continuous band without gaps, bumps or clipped edges. Stars and polygons fill the drag box as their true shape with fixed point/side sets, arrows, lines and double arrows share one rebuilt line shape, and callout tails can be dragged anywhere; shapes drawn in older documents open unchanged
- Shapes: a wide ellipse's outline now has the same thickness all the way around instead of fattening over its flat ends, and rounded rectangles keep an even outline at any corner radius
- Markers: with anti-aliasing on, the fill and the outline of a filled marker no longer show a faint background seam between them
- Markers: holding Shift while resizing a marker scales it proportionally, and releasing Shift mid-drag returns to free scaling; a drag started while Shift was already held now responds correctly instead of doing nothing
- Markers: double-click a marker's corner handle — or press the Regular button in the marker panel — to snap its box back to the shape's regular proportions

## 2.0.55

- Selection: clicks and hover now follow a layer's true outline — cut and peel products, and fragments with non-rectangular shapes, respond only inside their visible shape instead of their whole bounding box
- Selection: clicking through the empty gaps of sparse content (scattered brush strokes, hollow shape fills, images with transparent areas) now reaches the layers underneath instead of grabbing the top layer's bounding box — vector brush strokes, pen shapes and markers are included, and clip target picking still selects a layer as a whole

## 2.0.54

- Fills: a selection fills as its exact shape — ellipse, lasso and wand included — with a complete soft edge when feathered, and the keep-selection preference now applies to fill
- Layers: Refocus on a fragment with no recorded tool now re-arms your last-used selection tool (rectangle as the fallback) instead of always the lasso

## 2.0.53

- Workspace: drawer panels are reordered by dragging their header (press-drag to move, click the title to still open its switcher), and the dragged panel always stays on top of its neighbors
- Workspace: each drawer panel has a single compact pill at its top corner with dock-to-other-side and collapse actions — it appears only while you hover that corner and no longer blocks the panel edge
- Markers: marker shapes with straight edges (arrows, lines, stars, callouts, polygons) no longer leave stray lit pixels when an edge lands exactly on the pixel grid — edges are covered exactly, and the canvas and the exported image now rasterize identically
- Layers: drawing shapes and text boxes snaps them to the pixel grid, and resizing a text box keeps its text pixel-sharp instead of softening it
- Layers: layers land exactly on the pixel grid when a drag ends, consistent across every tool
- Engine: bounding-box handling is unified — one placement-alignment service for layers, a single lattice-snap for pixel windows, and shared anti-aliasing margins; selection metadata and layer-record invariants gain regression guards; lint now enforces that feature code reaches geometry through the service layer

## 2.0.52

- Layers: the layer menu gains a Rasterize action — a layer is baked into pixels and its cut link to the source is severed
- Image Formats: baked selections on odd-width canvases stay pixel-sharp (no more half-pixel blur or shift)
- Playback: animated GIF playback runs on a dedicated lightweight pipeline, with a progress bar, seeking and pause/resume
- Image Formats: frame thumbnails are cropped to the image's actual content
- Image Formats: GIF frame-limit import samples the animation at even intervals (re-importing no longer shows stale frames)
- Layers: re-cutting a legacy feathered fragment with a hard selection keeps its soft edge
- Workspace: status HUDs step aside while a blocking prompt is open

## 2.0.51

- Image Formats: 16-bit images keep one authoritative color identity end to end — cold reload, resize and cache eviction all read the same record, and the high-depth cache now stores bare pixels only (no per-entry color copies that could drift or degrade)
- Fills: solid-color layers are now drawn straight from their declared color with full working-linear precision — no intermediate pixel texture, no per-color cache entries, nothing that can be evicted, mis-tagged or churned by rebuilds (the fill-dark and fill-visibility classes of regressions are structurally gone). Fills keep their position and selection-cut behavior, keep working under blur and other filters, and stay correct across HDR on/off, export and cold reloads
- Workspace: the storage panel gains an in-use vs orphan store audit with purge actions, a shard index and per-day grouping — orphaned cache entries can now be inspected and purged directly from the panel
- Workspace: the layer service API is reorganized into `factory` / `clip` / `bake` namespaces with every call site migrated; the render pipeline gains a single translation seam that decides how every layer type becomes drawable (analytic geometry, declared colors and pixel assets resolve through one place); engine caches are renamed to ImageBitmapCache / HighDepthCache / GainMapCache and the render controller owns HDR surface switching directly

## 2.0.50

- Clip & Cut: the four clip commands now share a single decision table driven by the product's nature — a covering "Layer via Cut" behaves exactly like a Cut, cutting without a selection works, a landed Cut dissolves the selection (a preference can keep it) and Copy keeps it with the marching ants converging onto the region that was actually taken
- Fragments: every fragment records its true cut outline — at clip time, through peel commits and across later transform bakes — so Refocus always re-arms the exact shape, and re-cutting a fragment keeps the result where it was placed
- Peel: commits are race-guarded (confirming twice in quick succession or editing while a commit bakes can no longer corrupt the session), and paint, text, marker and solid-fill layers can now be peeled — the fragment form follows the same rules as copy/cut
- Rendering: solid-color layers now render reliably and true to the picked color — fixes fills showing as nothing (or a single pixel), and fills rendering darker than picked; new text layers always render fully opaque
- Layers: merging layers that have other layers sandwiched between them now shows a notice that stacking may change
- Workspace: the clip toolbar gains a dedicated Deselect button; the hub panel gains a runtime diagnostics view (per-plugin configuration and state)

## 2.0.49

- Layers: Copy, Cut and both "Layer via" commands are now driven by a single clip strategy — one rules table decides the outcome for every layer type, replacing scattered per-command logic. Hard-edged cuts on plain bitmap layers keep their lossless crops; feathered cuts and cuts on layers carrying bitmap masks bake exact pixel fragments instead — and text, brush, pen and shape layers always do. The source layer stays fully editable behind the cut hole
- Layers: merging now always composites the selected layers exactly as seen into the bottom layer. The lossless merge re-routing is gone, and deleting a cut fragment never heals the source — restoring a cut is Merge Back / Merge Fragments. Text layers now merge into a complete paint layer, and merged results keep the bottom layer's name and group
- Selection: feather is now part of the selection itself — a fresh draw bakes in the toolbar value, editing while a selection is active updates it live, and the feather travels with everything: Copy, Cut, Layer via Copy/Cut, clipboard, Apply as Mask, brush strokes (soft falloff at the selection edge), Fill as New Layer and peel (soft fragment and soft hole)
- Layers panel: merge buttons show a spinner while a merge runs and lock the other merge actions; layer rows color-code logical (cyan) and baked (pink) layers; Delete in the layer menu requires a double-click confirmation; Refocus moved into the layer menu; Move In no longer lists the layer's current group; Merge Back / Merge Fragments menu entries only appear when they can act
- Reliability: changing the selected layer no longer produces an undo step. Undo now always rewinds the last real edit, restoring the layer selection together with the document
- Workspace: rotating or flipping the canvas now keeps the selection's recorded angle, so displacement/angle readouts stay correct after canvas transforms
- Engine: a shared decision-table runtime now drives both the file ingest matrix and the new clip strategy (first-match rules with explicit wildcards); the ingest decision behavior is unchanged and fully regression-covered

## 2.0.48

- Peel: fragments peeled from a layer now rebuild their outline from the actual pixels (alpha tracing) at the moment they are committed — the fragment layer records its true cut shape, and it survives later transforms; a bounding box is only used when the trace finds nothing
- Refocus: peeling a region and pressing Refocus now selects the fragment's actual outline and re-arms the tool it was cut with (including rotated or scaled fragments, and ellipse/lasso/wand/sam cuts) instead of a bounding rectangle with the lasso tool
- Workspace: fixed undoing a fragment peel commit — the first undo previously landed on a stateless intermediate (fragment visible, no confirm/cancel buttons) and needed a second undo to reach the live peel session; undoing now rewinds the commit in one step straight back to the undecided peel
- Layer Service: the layer service internals were reorganized — clip/cut fragment creation, size changes and baking now live in dedicated service families (clipping/resizing/baking), and every layer now explicitly declares whether it owns its pixels or shares a source (this drives edge-feather routing and the new outline records)

## 2.0.47

- Markers: the marker frame now supports resizing from any point on all four edges, proportional scaling from the corner handles (hold Shift for free resizing), an Esc button that exits the tool, and a displacement/angle readout that follows moves and rotations in every mode
- Pen: the pen layer frame gains the same four-edge resizing, proportional corner scaling (Shift to unlock), Esc button, and an every-mode displacement/angle readout
- Text: the displacement/angle readout now follows text-layer moves and rotations in every mode, including while editing; resize handles on rotated text boxes show direction-accurate cursors; fixed rotated boxes growing while typing and the selection highlight drifting off the selected characters
- Workspace: displacement and angle readouts are temporarily shown for selections, markers, pen and text layers only; plain-layer drags will regain their readout in a later update

## 2.0.46

- Workspace: redefined the z-index system — how panels, dialogs, menus, tooltips and notifications overlap on screen, so they always stack in the right order
- Workspace: clearer error message when the browser cannot create a blank document due to missing cross-origin isolation
- Developer Tools: the Layout Blueprint inspector now shows the stacking hierarchy and can scan the live page for layering issues

## 2.0.45

- Workspace: fixed an undo ledger defect where edits made right after an undo could fall outside every recorded step and crash the next undo with an internal patch error — undo/redo now always keep an edit baseline on the restored state, so any follow-up edit (tool cleanups, panel writes, peel settle) stays undoable; redoing after new edits now follows the standard "new edits discard redo" behavior, and the Undo button state reflects pending edits more accurately
- Workspace: cancelling a text editing session after changing text styles no longer leaves a phantom undo step

## 2.0.44

- Workspace: selections are no longer confined to the canvas — a selection can be moved partly or wholly outside the canvas and persists there, while newly drawn selections (rectangle, ellipse, lasso) still land inside it; a press outside the canvas starts drawing at the nearest canvas edge, and the marching ants now draw into the workspace instead of being cut off at the boundary

## 2.0.43

- Workspace: reworked the peel feature end to end — cutting out a fragment now enters a single floating state driven through its marching-ants outline (drag to move, handles to scale and rotate, an action bar to place, cancel or reset size), fragments keep their original pixels through repeated transforms, and survive a page refresh
- Workspace: unified transform feedback — every move, scale and rotation (selections, fragments, layers, text, pen) now shares one position/rotation chip, live size labels and direction-correct handle cursors, with a Settings switch to hide the labels

## 2.0.42

- AI Tools: using the segmentation selection tool before its model is installed now downloads the model through the same progress panel as the model manager, and cancelling that download no longer reports an error
- Color: Fill now respects the active selection in any mode, not only while the selection tool is active, and consumes the selection afterwards (one undo restores both); with no selection it fills the whole canvas instead of showing an error

## 2.0.41

- Image Formats: on the hosted editor, creating a new image and every other 16-bit lane (TIFF and 16-bit PNG import, 16-bit export) work again — the image engine's worker was being blocked by a missing security header since 2.0.24

## 2.0.40

- Workspace: new Create Image command (both on the welcome page and in the main menu) — start from a blank canvas instead of an existing file, choosing a size preset or custom dimensions, background, colour profile and bit depth; new documents are created as PNG, a lossless container, so nothing is degraded before you start editing

## 2.0.39

- HEIC: HDR mode now works for photos shot on older iPhones — iOS 16 and iOS 17 captures previously showed an HDR switch that did nothing; it now brightens highlights correctly (verified against real captures from all three generations)
- Export: the Resize & Export panel's color space, bit depth, quality and metadata options now live under a collapsible Advanced Options section, collapsed by default

## 2.0.38

- RAW: DNG files now render from their own embedded color, tone and exposure data, with sharpening and HDR highlights (iPhone ProRAW) as each file specifies
- Image Formats: JPEG HDR photos written in the plain ISO gain-map form (common on phones) are now recognized as HDR
- Workspace: turning HDR off now fades smoothly back to standard range, matching the fade-in when it turns on

## 2.0.37

- Text: the text panel's colour control is now a compact swatch row, matching the brush panel style
- Workspace: fixed a family of state glitches when mixing typing, dragging, panning and zooming in quick succession — most visibly, text edits are no longer silently discarded by a follow-up click, and an editing session can no longer get stuck unable to exit

## 2.0.36

- Text: text boxes now hug their content — the invisible padding around text is gone, the box edge sits flush with the glyphs, and the caret stays vertically centered at any line height
- Text: style changes (line height, letter spacing, font size, colour…) now resize the box in real time, both while editing and on a selected layer
- Text: undo while editing is now predictable — each style adjustment is its own undo step, undo/redo pressed inside the editor never reaches the document history, and no style change can slip past undo
- Text: resizing is now predictable — corner handles scale the box and text together, edge handles resize along one axis only, and each box edge can be grabbed directly

## 2.0.35

- Clipboard: cross-document pasting reworked — pasted layers keep their original bit depth and color space, fragments land centered on the target canvas, and pasting as a new frame builds from the original pixels; a paste that has to fall back to an 8-bit image now says so
- Workspace: the Info panel now shows the active layer's own true bit depth (including 8-bit) instead of the document's, and the Canvas card drops its depth badge

## 2.0.34

- Layers: peeling a fragment off a layer (Cmd/Ctrl+drag the selection) is now fully non-destructive — committing no longer bakes the source layer; the fragment lands as its own new layer above it and the hole stays as an editable mask, so deleting or toggling the mask puts the pixels back

## 2.0.33

- Layers: layer groups rebuilt — collapsed groups take a single compact row, expanded groups show a slim header over a tinted surface, and both groups and their layers drag-reorder
- Masks: two or more masks of the same family on a layer collapse into one row with a hover panel to manage them

## 2.0.32

- Color: adjustments are now non-destructive adjustment masks — every adjustment is a chain step that renders in commit order and can be confined to a selection

## 2.0.31

- Editing: in-progress tool drafts are now document state — a new frame-level draft system keeps unfinished work per canvas, through restarts and saved files, with every change flowing through the normal undo history
- Pen Tool: rebuilt on that draft system — paths survive closing the app and saved .gpex round-trips, stay visible when you switch tools (Cmd/Ctrl+drag moves the whole path), undoing a mask/selection/shape commit brings the path back with it, and canvas rotate/flip keeps the draft aligned with the pixels
- Pen Tool: professional-grade path editing — natural corner folding and curve shaping while you draw, add or remove points directly on the path, smooth closing, per-shape moving, and a cursor that always shows what the next click will do

## 2.0.30

- Brush: new input dynamics in the Drawing panel — Smoothing (rope-model steadying for mouse and stylus), Taper (calligraphic stroke ends with independent Start and End sliders plus a link toggle — sharpen one end for calligraphy exits, or both for blade tips), Pressure Opacity (stylus pressure to ink density), and Velocity (fast-thin, slow-thick).
- Brush: save, apply and delete named brush presets capturing the full parameter set.
- Brush: pressure now also modulates ink opacity per point when Pressure Opacity is enabled; strokes replay and export identically.

## v2.0.29

- Selection: combine selections with the mouse — hold Shift while drawing a new selection to add it to the existing one, hold Alt to subtract from it; works with the rectangle, ellipse, lasso and magic wand tools, and the marching ants preview the combined shape live while you drag
- Selection: every selection can now be transformed — hover a selection to reveal the handles, then drag corner knobs to resize (Shift for proportional), the border anywhere along its length for one-sided resizing, and the round handle above the top edge to rotate (Shift snaps to 15° steps, and a rotated selection can always be brought back upright)

---

## v2.0.28

- Selection: keyboard shortcuts M / L / W / S jump straight into the marquee, lasso, magic wand and AI selection tools (M again flips rectangle/ellipse, the Mosaic brush moves to O), and Space toggles selection mode
- Selection: a selection is now a document-level entity — it survives switching tools and app restarts, stays visible as marching ants in every mode, and Select All / Deselect (Cmd/Ctrl+A / Cmd/Ctrl+D) work in every selection tool
- Selection: draw a selection first and brush, eraser, restore, mosaic and all grading tools (adjustments, curves, levels, channel mixer, color balance) apply only inside it — Photoshop-style local editing
- Editing: Cmd/Ctrl+drag moves the object under the pointer in every tool, with a matching move cursor; drawing over an existing marker or pen shape adds a new one instead of moving it, and in the text tool a single click on existing text starts editing

---

## v2.0.27

- Pen Tool: new vector pen — click to place anchors, click-drag to pull out curve handles, and close the path on the first anchor; anchors and handles stay editable afterwards (drag to move, add or delete points, straight or curved segments), with fill and stroke settings. A finished path can be rendered into a layer, turned into a selection, or applied as a layer mask. Drafts survive switching tools and frames, and Esc backs out in two steps: first the in-progress segment, then the whole draft
- Editing: in-progress tool work now has its own undo/redo — while a pen path is being drawn, Undo/Redo step through the anchors you placed instead of touching document history, and return to the document once the path is committed or discarded
- Selection: lasso and polygon selections can be converted into an editable pen path from the selection options ("Apply as Bezier", with an anchor-count setting); the separate "Import Selection" and "Edit with Pen" entries are gone

---

## v2.0.26

- Rendering: the zoom-driven density-band compositing design has been removed entirely — the canvas is now composited once at the document's own resolution and simply magnified when you zoom in; a new "Retina-sharp rendering" option (on by default) keeps vector and text edges crisp at 100% on retina screens

---

## v2.0.25

- Import: AVIF files without colour metadata (untagged, as written by many encoders) now open as sRGB instead of being rejected with a misleading HDR message; genuine PQ/HLG HDR AVIF is still declined
- Import: 4-bit palette PNGs now open correctly, with EXIF orientation applied exactly once
- Import: animated GIFs, 16-bit grayscale PNGs, 16-bit CMYK TIFFs and multi-page TIFFs now open again (they had silently failed since the decision-table refactor)
- Import: WebP files with transparency are now detected correctly, so content bounds are measured instead of skipped
- RAW: Edit → Export now offers "Keep EXIF Data" for RAW documents, preserving camera metadata into PNG/JPEG/TIFF/WebP exports
- AVIF: exports now embed the colour profile and EXIF metadata they promise; color space is tagged for every AVIF so macOS Preview and other apps no longer misread exports as sRGB
- AVIF & JPEG: chroma subsampling is now full 4:4:4 — visibly better color edges on saturated content; JPEG is encoded by a new high-fidelity engine (files are somewhat larger)
- Export: Save always re-encodes through the export pipeline; the hidden shortcut that copied unedited files verbatim is gone (Save Original on the chevron menu is unchanged)

---

## v2.0.24

- Workspace: new markers, text boxes and brush strokes are no longer folded into automatically created "Group Markers" / "Group Texts" / "Group Strokes" layer groups — each one is placed as a plain layer directly above the active layer, leaving grouping entirely up to you
- Export: the bit depth selector now follows the document by default, matching the behavior of the color space setting; the active tab is green while it matches the document and amber when it deviates
- Export: 16-bit PNG and TIFF exports now carry the real 16-bit pixel values instead of garbage or fully transparent pixels
- Export: PNG exports now store the DPI setting correctly in the file

---

## v2.0.23

- Marker Tool: major update — five new shapes (Line, Double Arrow, Polygon, Star, Callout speech bubble with a draggable tail) join Rectangle, Ellipse and Arrow; markers now select and edit like text boxes: click to select, drag to move or resize, double-click to jump into the tool, and each shape remembers its own style. Text boxes and markers share one selection frame style

---

## v2.0.22

- Text Tool: major rework — text boxes now behave like standard design tools: click to select, drag to move or resize, double-click to edit, with all text boxes outlined while the tool is active. Text rendering and the editing caret are pixel-faithful to what you see while typing, including line wraps, spaces and boxes that are too small for their content

---

## v2.0.21

- Export: AVIF files now export as true HDR when the document's HDR switch is on — 10-bit BT.2020 PQ with the correct color metadata marker, so HDR phones and TVs show real highlights instead of a washed-out SDR render (switch off still exports the regular SDR rendition)
- Export: BT.2020 is now a selectable color space for SDR exports; previously choosing it silently fell back to the working color space
- Workspace: new Format Strategy panel showing how every image format is decided on import and export — which rule applies, which rules it shadows, and what each format supports, with live filtering
- Image Formats: 10/12-bit BT.2020 AVIF images now import with correct wide-gamut colors (previously the color space was misread and colors came out off)

---

## v2.0.20

- Workspace: the pixel grid now stays aligned with image pixels while zooming in deep into large documents — previously the grid lines could drift out of alignment during continuous zoom-in (fixable only by reloading) ; a brief sharpness step when crossing the alignment point is expected

---

## v2.0.19

- Workspace: marker tool (rect / arrow / ellipse) is now the first fully plugin-owned tool — its data model, GPU translation and drag preview live in the plugin instead of the core engine; no functional changes

---

## v2.0.18

- Workspace: zooming deep into a document (past 1000%) no longer drops frames — the visible region is only re-rendered when the zoom level band changes or the view genuinely moves away, instead of on every zoom step; smooth on two-layer documents after cut/extract-to-layer
- Color: fixed blend modes such as Darken and Screen failing to render (the layer would draw incorrectly and log GPU errors)
- Workspace: fixed stray console assertion noise when copying, cutting, or dragging layers created from a selection

---

## v2.0.17

- Color: RAW photos now open with a vivid style preset by default, switchable off from the info panel's format badge (amber = on); the pre-grade effect is still a work in progress and will be refined in later versions
- Workspace: fixed cut/extract-to-layer producing mostly transparent results on some documents, and a second cut no longer shifts the cut-out content
- Workspace: fixed half-pixel jaggies on cut-to-layer edges when anti-aliasing is off
- Workspace: anti-aliasing for clip shapes is now a per-tool switch (per session) instead of one shared toggle

---

## v2.0.16

- Workspace: the editor now caps and proactively releases its own GPU memory on large documents — big memory drop when switching tabs or after idle

---

## v2.0.15

- Workspace: brush, marker and eraser gestures on large canvases are now driven by a named, hardened pipeline — Incremental Compositing — with no change to rendering output

---

## v2.0.14

- Workspace: new "Send Feedback" entry in the cloud menu — send a bug report or idea straight to the team from inside the editor, with a diagnostics block (app version, browser/OS, screen, GPU info) you can read before sending; no canvas content or document data is ever included

---

## v2.0.13

- Image Formats: UltraHDR JPEG photos (the Android/Google gain-map format, e.g. from gainmaps.com) now open with their true HDR brightness on HDR-capable displays — the same presentation as HEIC gain-map photos, with a smooth fade-in
- Export: edited documents can now be saved back as UltraHDR JPEG — the exported file carries an embedded gain map and shows HDR brightness in compatible viewers (Chromium browsers, gainmaps.com, macOS 15+ Photos)

---

## v2.0.12

- Image Formats: iPhone Adaptive HDR (HEIC gain-map) photos now open with their true HDR brightness — highlights render beyond SDR white on HDR-capable displays, matching macOS Photos, with a smooth fade-in; toggling HDR off returns to the original SDR rendition

---

## v2.0.11

- Image Formats: HDR photos (PQ/HLG AVIF) now open with their true brightness on HDR-capable displays instead of being flattened into SDR white
- Export: new OpenEXR (.exr) export keeps highlight values above SDR white intact for HDR/compositing workflows
- Color: compositing, blending and adjustments no longer clip pixel values above display white, so HDR content survives every editing step
- Workspace: new HDR presentation toggle in the image info panel (with an HDR badge) to switch a document between HDR and SDR rendering
- RAW (DNG/ProRAW): high-contrast photos no longer render with blown-out, pure-white highlights — the tone curve's highlight shoulder now adapts to each photo's own dynamic range, while typical photos render pixel-for-pixel unchanged
- Color: the per-photo highlight-shoulder placement now also carries the RAW rendering signal internally, replacing the former separate render-intent tag (no user-visible change)

---

## v2.0.10

- Color: implemented a much wider working color space — vivid colors in Adobe RGB / Pro Photo photos are no longer clipped while you edit; previews, markers and brushes render in true-to-color wide gamut, and exports keep the full color range (Pro Photo for PNG/TIFF, Display P3 for JPEG/WebP/AVIF)

---

## v2.0.9

- Image Formats: fixed color distortion when opening HEIC/HEIF photos across different browsers
- Workspace: resolved display glitches and dark mode appearance on the welcome screen for Safari

---

## v2.0.8

- Adjustments: real-time histogram previews for Curves and Levels, updating dynamically as you tweak tone sliders and curve control points
- Color Tools: seamless wide-gamut color consistency and accurate synchronization across drawing tools

---

## v2.0.7

- Image Formats: faster HEIC/HEIF loading with hardware acceleration on supported devices, and improved high-precision AVIF image support
- Export: added a "Save Original" option in the export menu to quickly download untouched source files (such as original RAW photos)

---

## v2.0.6

- Adjustments: added an Edge Feather slider to smoothly soften layer edges, with an option to simultaneously feather the source hole for seamless blending
- Canvas: added customizable pixel grid line styles (dual-tone, dark, or light) in Settings with smart display tuning for crisp, non-intrusive guides

---

## v2.0.5

- Canvas: fixed pixel grid misalignment on large images at high zoom levels, ensuring grid lines accurately align with actual pixels
- Drawing Tools: refined hardness and edge smoothing behavior for the eraser and brush, making soft erasing more intuitive and seamless

---

## v2.0.4

- Workspace & UI: auto-opened side panels now stay open while you are actively using them, preventing accidental closing
- Layers: fixed layer thumbnail previews for AI eraser patches and cropped images
- AI Tools: smoother tool switching and refined mask controls, with safeguards during active tasks

---

## v2.0.3

- Typography: added recently used fonts to the font picker for quicker access, with smoother system font discovery
- Selection Tools: streamlined edge feathering with direct numeric input right in the options bar
- Workspace & UI: refined sidebar panels with cleaner spacing, unified title bars, and a more compact look
- Tools: automatically returns to normal editing mode after using the eyedropper to fill color

---

## v2.0.2

- Performance: eliminated unnecessary background re-rendering when the canvas is idle, reducing battery drain and fan noise
- AI Bridge: expanded supported models and improved connection handling for custom API services
- AI Tools: improved model download progress tracking with more accurate file size indicators

---

## v2.0.1

- Text Editing: improved inline text selection and cursor interactions
- Typography: fixed rendering issues with oversized fonts and decorations to ensure all characters display reliably

---

## v2.0.0

- Updates: added built-in update notifications and release guides to help you stay up to date
- Canvas: fixed canvas aspect ratio distortion when zooming in on non-square projects
- Account & Login: improved verification code input to automatically clear previous digits and focus the first box when requesting a new code
- Stability: improved project migration from v1 versions to handle photos and RAW images smoothly

---

## v2.0.0-beta.12

- Startup: added live status feedback during initial loading and data upgrades, with protection against accidental page closure during migrations
- Feedback: streamlined action alerts and error messages into clear, unified notifications

---

## v2.0.0-beta.11

- Clipboard: improved image paste support, allowing images copied directly from desktop apps to be pasted seamlessly into the canvas

---

## v2.0.0-beta.10

- Text: text layers now render in real time as crisp vector typography, staying sharp at any zoom level and in high-resolution exports without pixelation

---

## v2.0.0-beta.9

- Anti-aliasing toggle is now available independently for selection, eraser, restore, marker, and brush tools, with crisp hard edges when off and smooth edges when on
- New unified rendering engine for erase/restore masks: unlimited mask layers per image, faster preview, and lower memory usage
- Improved marching-ants performance for very large selections at high zoom

---

## v2.0.0-beta.8

- Selection: refactored the selection system with unified edge rendering and viewport culling, delivering pixel-accurate masks and smoother canvas interactions

---

## v2.0.0-beta.7

- Architecture & Maintenance: streamlined internal shape geometry models and retired legacy edge options for cleaner and more consistent vector rendering

---

## v2.0.0-beta.6

- Performance & Monitoring: added real-time main-thread power load indicator (PWR) to Metrics HUD with duty-cycled sampling to track UI responsiveness without extra overhead

---

## v2.0.0-beta.5

- Performance: streamlined AI model downloads to prevent memory buildup, keeping canvas interactions smooth and responsive
- UI & Stability: optimized panel animations to cut down heat and fan noise, with smoother streaming responses across AI tools

---

## v2.0.0-beta.4

- Workspace: refined Tab Dock and thumbnail sizing for a cleaner, more compact layout
- Visuals: upgraded project thumbnail resolution for significantly clearer previews when saving and sharing

---

## v2.0.0-beta.3

- Color Accuracy: fixed an issue where wide-gamut Display P3 images appeared washed out or desaturated, ensuring vivid and faithful color reproduction across all displays

---

## v2.0.0-beta.2

- Cloud Sync: added v1 and v2 tags to cloud projects, with save counts now clearly shown as Rev
- Project Compatibility: seamlessly open and upgrade v1 projects from the cloud into v2
- Data Migration: automatically migrates your previous local drafts when upgrading to v2
- Onboarding: cleaner welcome experience with smoother tips and guide cards

---

## v2.0.0-beta.1

- Rendering: next-generation GPU engine now fully powered by WebGPU, delivering ultra-smooth real-time composition, instant live previews, and significantly reduced CPU overhead
- Color: standardized on a Linear Display-P3 working color space in 16-bit float (with ultra-wide gamut planned for post-v2.0), featuring unclamped GPU gamut mapping and ICC support to keep colors vibrant, accurate, and faithful across displays and exports
- File Import: new decision-matrix architecture that systematically evaluates file format, color space, and decoding channels, guaranteeing lossless raw fidelity, correct metadata, and proper EXIF orientations
- File Export: unified decision-matrix export and bake pipeline on top of off-screen GPU rendering, ensuring pixel-perfect parity with on-screen visuals alongside native wide-gamut and 16-bit high-depth output
- Masking: new dual-track mask system cleanly separates freehand brush erasing from vector geometric clipping, allowing smooth transforms and non-destructive editing with zero quality loss
- Tools: Brush, Eraser, and Mosaic now run on dedicated, responsive interaction paths for zero-lag strokes and cleaner edits

---

## v1.3.2

- Markers: rectangle, ellipse, and arrow annotations now render in real time as crisp vector shapes — they stay sharp at any zoom level and in high-resolution (2×/4×) exports, with no more blurred edges from bitmap scaling
- Markers: style changes (color, stroke width, corner radius, fill) now apply instantly with zero lag
- Markers: fill opacity now looks identical between the live preview and the final result

---

## v1.3.1

- Snapping: holding Shift or Alt while moving a selection now fully turns off snapping, matching how it already works for layers, text, and markers

---

## v1.3.0

- AI Bridge: new **Agent Copilot** — a chat assistant that understands your canvas and can drive the editor for you (transform, selections, layers, background removal, export, and more); open it from the tab dock (⌘K)
- Agent: streaming replies with Markdown, multi-conversation history, product-doc search, and Auto / Concise / Detailed styles; toggle on or off in Settings
- Heads-up: works best with capable models (≥8B) for reliable tool use

---

## v1.2.5

- AI Bridge: now supports 7 services — OpenAI, Claude, Gemini, Grok, Qwen, LocalAI, and Ollama; add as many endpoints as you need and switch between them
- AI Bridge: new **Describe** page writes a prompt from your image, replacing the old Variations page
- AI Bridge: improved model list display; removed the developer mock mode — an API key is now always required
- Snapping: hold Shift or Alt while dragging to temporarily turn off smart guides for precise placement; release the key to re-enable
- Panels: jumping to a settings tab now brings that tab into view
- Heads-up: your AI Bridge endpoints and API keys need to be added once again after updating

---

## v1.2.4

- Text & Markers: freely rotate text and markers by dragging the new rotation handle above the selection box; hold Shift to snap to 15° increments
- Fixed a visual glitch where markers briefly re-animated after finishing a rotation drag
- Re-Canvas: the W/H inputs in the popover now update in real time while dragging the selection box

---

## v1.2.3

- Snapping: rotated text and markers now snap to canvas edges, centers, and other layers while you resize them, with the usual straight guide lines
- Resize handles: text and marker overlays now share a single reusable gizmo — same look, fewer bugs
- Layers panel: group rows are more compact with a refined amber color scheme

---

## v1.2.2

- Text & Markers: consecutively added text or markers now group together automatically, and new items land right above the layer you have selected

---

## v1.2.1

- Text: the text editing box now follows canvas rotation — the box, handles, and resize behavior all line up correctly after you rotate the canvas
- Layers panel: tidier, more compact layout with refined spacing and icons

---

## v1.2.0

- Markers: new annotation tool — drop rectangles, arrows, and ellipses on your image, then move, resize, and restyle them anytime since they stay fully editable; resizing stays accurate even after you rotate the canvas

---

## v1.1.5

- AI Tools: model list now shows all models your endpoint offers with clearer errors; local/home-network backends (ComfyUI, Ollama, LocalAI) work out of the box again
- Metrics HUD: added a quick hide button
- Internal: reorganized fast-track interaction code and removed dead code — no behavior change

---

## v1.1.4

- Resize: fixed cut-out pieces disappearing or shifting when resizing the document; pieces, masks, blur, and text now scale correctly and stay sharp

---

## v1.1.3

- Masks: "Apply as Mask" now creates vector masks instead of bitmap masks — lighter, sharper, and correctly aligned on rotated or flipped layers
- Internal: removed unused legacy bitmap-mask code from Delete Selection

---

## v1.1.2

- Cut & Copy: improved how pieces are cut from areas that already had pieces removed — no more overlaps, duplicated content, or gaps when adding or deleting pieces

---

## v1.1.1

- Eraser: fixed erasing on a cut-out (lasso) fragment wiping out the whole fragment instead of just the brushed area

---

## v1.1.0

- Layers: added layer groups — organize your layers into folders you can collapse, expand, and rearrange
- Layers: fixed duplicated layers sometimes carrying over masks from the original

---

## v1.0.0

First stable release.

---

## v1.0.0-beta.61

- AI Tools: Segmentation and Smart Eraser now work together — select an object with SAM, then erase it in one click; added "Replace" output mode to Smart Eraser
- Export: fixed edge artifacts on layers with non-rectangular clips when merging or exporting

---

## v1.0.0-beta.60.3

- Export: fixed resized images saving at original dimensions instead of the requested size

---

## v1.0.0-beta.60.2

- Storage Panel: fixed opacity display, GC safety, history purge UX; removed "Save Shards"; restyled AI Models purge to cyan
- DelayedConfirm: improved progress bar visibility on colored buttons

---

## v1.0.0-beta.60.1

- Rendering: faster initial display and tile loading for large images

---

## v1.0.0-beta.60

- Brush / Mosaic: paint bake offloaded to a dedicated Worker — eliminates frame drops on large canvases
- Rendering: tile cache notifications coalesced per animation frame, reducing unnecessary redraws during progressive tile loading

---

## v1.0.0-beta.59

- Mosaic Brush: pixelates the full visible canvas instead of a single layer, with adaptive downsampling for large canvases
- Brush: fixed a brief flash/flicker that could appear between finishing a stroke and the result being rendered

---

## v1.0.0-beta.58

- Clip Tool: added union merge — select multiple cut fragments and combine them into a single layer with full vector precision, no rasterization
- Clip Tool: adjusted union merge rules to allow parent-child fragment merging
- Clip Tool: improved geometry operations for polygon union and intersection
- Rendering: fixed sub-pixel seams between nested cut fragments at non-integer zoom levels (path-type visibleShape expansion)

---

## v1.0.0-beta.57

- Clip Tool: cut operations are now fully reversible — merge back restores the original layer with zero quality loss, even across multi-level recursive cuts
- Clip Tool: all selection × layer shape combinations (including path-on-path) now resolve with precise geometry, eliminating fallback to pixel rasterization

---

## v1.0.0-beta.56

- Clip Tool: unified cut/copy logic — lossless when possible, seamless fallback to physical
- Clip Tool: cut holes now use vector masks, eliminating visible edge seams on subsequent operations
- Clip Tool: added path-based ellipse selection for accurate ellipse clips without shape distortion

---

## v1.0.0-beta.55.1

- AI Tools: fixed upscaler commands not responding due to inconsistent naming

---

## v1.0.0-beta.55

- AI Tools: unified model cache with local export/import — all AI models share a single managed storage layer; cached models can be saved as zip and re-imported on another device without re-downloading
- Image Info: cleaner display for AI generation metadata and frame details

---

## v1.0.0-beta.54

- Code Quality: unified asset ID naming across all public APIs (`assetId` everywhere, no more `id`/`hash` inconsistency)
- Code Quality: renamed all internal `crop*` identifiers to `clip*` for consistent naming with the Clip tool system

---

## v1.0.0-beta.53

- Brush & Mosaic: fixed race condition on rapid strokes and eliminated flash artifact during bake
- Eraser: fixed not working on text layers

---

## v1.0.0-beta.52

- Export: unified to a single 8-bit composite pipeline, removed 16-bit paths (prep for WebGPU)
- Storage: removed in-memory rawBuffer cache — source files now stored directly in IndexedDB
- Storage Panel: added detailed storage info panel showing asset pool, frame metrics, history, and model cache usage

---

## v1.0.0-beta.51

- Import: batch progress indicator ("Loading 2/5…"), smarter duplicate handling (overwrite/keep both/skip), and separate GIF/TIFF pipelines for better reliability
- Re-Canvas: new interactive edge-resize mode — drag canvas edges directly to crop or expand
- Viewport: fixed a 1-frame stretch glitch when resizing the window
- PNG: orientation now reads correctly from AI-generated images (e.g. Gemini) that store it in XMP
- Layers: live displacement label shown while dragging a layer (e.g. "→ 42 ↓ 18")
- Smart Guides: toggle state saved to preferences (persists across sessions)

---

## v1.0.0-beta.50

- Selection: added **Invert Selection** using polygon boolean ops for clean geometry; fixed magic wand expand/contract missing edge pixels
- Re-Canvas: smart edge anchoring — numeric resize pins the aligned edge and expands from the opposite side; pixel grid rounding always applied
- Viewport: **fix canvas edge sub-pixel artifacts** — pixel-snap artboard clip & backdrop to eliminate ghost lines during pan/zoom
- Pixel Grid: fix ghost line residuals during panning (clearRect margin expansion)

---

## v1.0.0-beta.49

- Interaction: **fixed critical mis-detection** where micro-movements during click were misread as drag — click threshold tightened for precise control; move-delta indicator no longer flashes on trivial movements
- Selection: Re-Canvas now starts at 110% of the canvas size for easier expansion; ellipse handles always visible; tool switching preserves previous selection for quick round-trip editing

---

## v1.0.0-beta.48

- Interaction: redesigned transform gesture system with structured intents and declarative rules; added async handler for click-to-compute tools; pointer metadata (pressure, tilt, device type) now available in events; transaction state machine with lifecycle guards; Esc key gesture cancellation
- Perf: idle ticker no longer wakes on bare mouse movement, reducing GPU usage when hovering
- UI: improved tab grouping with stable identifiers for i18n

---

## v1.0.0-beta.47

- Cloud Gallery: add download progress display when opening files

---

## v1.0.0-beta.46

- AI Tools: new Inpaint Eraser tool for removing unwanted objects from images; added Transformers.js as an alternative inference engine for better compatibility; reorganized shared modules (download, inference, UI) to reduce duplication
- Perf: marching ants path simplification (Douglas–Peucker reduces complex selections from 5k–50k to ≤1200 vertices before SVG rendering, with reference-equality caching) and idle ticker skip (`useFastSync` subscribers skip execution when not interacting and buffer unchanged, eliminating continuous 60fps CPU overhead)
- Storage: improved storage usage display

---

## v1.0.0-beta.45

- ComfyBridge: unified Refresh button with auto-sync, connection timeout, auto-detect seed params on import, improved server history panel
- Export: simplified download pipeline with host-layer filtering; 16-bit toggle auto-syncs with source bit depth
- UI: increased font sizes in ComfyBridge panels for better readability

---

## v1.0.0-beta.44

- Linear-light blending: canvas preview now matches export for 16-bit and Display P3 documents, including HSL blend modes (hue, saturation, color, luminosity)
- Fix visible seam lines on tiled layers with blend modes or reduced opacity
- Layers panel: Blend & Opacity section is now collapsible (collapsed by default)

---

## v1.0.0-beta.43

- Fix filter flash when adjusting multiple layers simultaneously
- Fix exported images appearing rotated or color-shifted in certain viewers
- Middle-click pan, Ctrl+drag selection, and scroll-zoom fixes for better Windows/cross-platform support
- Text overflow indicator and improved layer thumbnails in panels
- Simplified tool-switching in the craft toolbar

---

## v1.0.0-beta.42.1

- TIFF EXIF round-trip: support extracting and re-embedding EXIF from TIFF sources on export, with automatic byte-order conversion when endianness differs
- Consolidate metadata type definitions into a single module for cleaner imports
- Resize & Export panel: add collapsible section header, simplify TIFF advanced options

---

## v1.0.0-beta.42

- Modular file handlers: each image format (JPEG, PNG, TIFF, AVIF, HEIC, WebP, RAW) is now split into separate encode, decode, and metadata modules for better maintainability
- Unified metadata model: a two-layer design (semantic + raw) ensures EXIF, ICC, and DPI data survive import→edit→export without loss
- Native metadata parsing: new ISOBMFF and TIFF IFD readers replace third-party workarounds for reading embedded metadata

---

## v1.0.0-beta.41

- Viewport scroll overhaul: fix erratic zoom/pan on Windows mouse wheels, normalize Firefox scroll units, add Shift+scroll for horizontal panning
- Fix tile flicker: layers no longer flash white blocks while tiles are loading; transparent tile areas are now skipped to save memory
- Mosaic tool: added XL size preset for larger pixelation blocks; hold Cmd/Ctrl to paint on a new layer
- Fix divider borders not visible in dark mode across drawer panels
- New Preferences panel in Settings: switch between Legacy and Modern scroll modes; changes apply instantly and persist across sessions
- User preferences infrastructure with automatic localStorage persistence and declarative manifest for future settings
- Decouple snap/smart-guide configuration from plugin layer into core PresetsFactory, eliminating reverse dependency from stage to plugins
- Add "Reset to Defaults" buttons to Preferences and SmartGuides settings panels
- DebugInfoPanel: add tile cache monitoring metrics
- AVIF export: add dedicated `avif-worker.js` (@jsquash/avif) and `USE_VIPS_FOR_ICC_AVIF` switch to route encoding between isolated Worker (default, crash-safe) and vips-heif (ICC embed)

---

## v1.0.0-beta.40

- New Mosaic tool: paint over areas to pixelate them, with S/M/L block-size presets (shortcut: M)
- Improved cursor badge positioning for all brush tools

---

## v1.0.0-beta.39

- Wide gamut color support: Display P3 and Adobe RGB images now keep their full colors on import
- Linear-light compositing: layer blending and Gaussian blur produce more natural results on bright areas
- Fast export: unedited single-layer images export instantly without re-encoding
- Smart canvas color space: automatically uses P3 when both image and display support it
- Each document now tracks its working color space
- Centralized color pipeline replacing scattered per-format logic
- New SVG slider widget (`FancySvgSlider`) replacing native range inputs in all adjustment panels; removed legacy `FancySlider`; renamed `FunctionGroup` → `FunctionTabs`

---

## v1.0.0-beta.38

- Zoom slider overhaul: piecewise scale mapping with center-pivot zoom, clickable tick marks (.25–32x) with snap-to-tick, larger hit areas
- TabDock frame navigation (Alt+←/→): restrict to trunk frames only, skip branch frames
- Unified filter pipeline: all adjustments now go through a single rendering path (no more legacy/advanced split)
- Improved brightness and contrast curves (midtone-weighted quadratic + tanh S-curve, preserves blacks and whites)
- Filter rendering performance: cache results during pan/zoom to avoid redundant recomputation
- Viewport zoom range expanded to 10%–12800% with centralized constants
- Fix LAN access: auto-detect local IPs for dev server cross-origin allowlist
- Fix image loading crash on HTTP LAN by adding MurmurHash3-128 fallback hash

---

## v1.0.0-beta.37

- Rework brush-related keyboard shortcuts and fix Alt/Option key issues on macOS
- Fix code-gen script parsing issue with commented-out lines
- UserGuidePanel: redesign as category-grouped layout with collapsible sections, deduplicate opacity digit keys into a single entry
- Keyboard shortcuts: add Settings Panel `⌘,`, fix Download to `⌘⇧S` (remove conflicting `⌘⇧E`), add `category` field to `EditorCommand` type for all commands

---

## v1.0.0-beta.36

- Color Balance: new adjustment panel for shadow/midtone/highlight color shifts with luminosity preservation and smooth tone-region blending (Cmd+B / Ctrl+B)
- Supports 8-bit and high-resolution (16-bit/32-bit) rendering paths
- Adjustment drawer panel switcher now shows keyboard-shortcut letters instead of icons

---

## v1.0.0-beta.35

- Channel View: view individual R/G/B/A channels as grayscale, or any two-channel combination in color
- New Channels panel in the Layers drawer with per-channel toggle buttons
- Refactor LayersDrawer: extract LayersPanel for cleaner code organization

---

## v1.0.0-beta.34

- ICC color management: accurate import conversion for non-sRGB profiles (Adobe RGB, ProPhoto, Display P3) and lossless profile round-trip across all formats (JPEG, PNG, WebP, AVIF, HEIC)
- AVIF encoding now uses the unified vips engine (vips-heif) — faster, smaller footprint, and supports ICC profile embedding and DPI metadata
- Histogram in Levels panel now computed at full resolution in a background Worker, matching Photoshop's RGB composite display without blocking the UI
- Cross-platform keyboard shortcuts (Cmd on Mac, Ctrl on Windows/Linux) for all major actions
- New hotkeys: Cmd+U/M/L to open adjustment panels, Cmd+A/D for select all/deselect, number keys 1–0 for quick layer opacity, Alt+Backspace for fill as new layer
- Fix snapping, layer movement, peel/merge, and birth-position guides for rotated/flipped layers

---

## v1.0.0-beta.33

- Landing page: refreshed feature badges, dynamic version, GitHub link, and clearer shortcut display
- Cloud login: dual-channel OAuth relay for SharedArrayBuffer environments
- Simplified viewport camera init and improved cloud sync state tracking

---

## v1.0.0-beta.32

- Redesign pixel engine: replace single monolithic service with a modular facade + dispatcher architecture for better maintainability and performance
- New dedicated worker handlers for compositing, decoding, resampling, tiling, high-depth processing, and file I/O
- Separate on-screen (interactive) and off-screen (export) rendering paths
- Rewrite Pixel Grid overlay from CSS gradients to Canvas2D — reduces per-frame cost from ~16ms to ~0.3ms with idle dirty-checking
- Overhaul overlay performance: tiered ticker scheduling, shared state snapshot caching, and inactive subscriber sleeping — sustains 120fps with 30+ active overlays
- Refactor brush tool internals into a stroke module with session-based paint and mask modes
- Refactor frame import pipeline into cleaner importer modules
- Add idle power management: automatically throttle animation ticker to 4fps after 2 seconds of inactivity, and fully sleep it when the browser tab is hidden — eliminates CPU heating when idle at high zoom

---

## v1.0.0-beta.31

- Unified composite pipeline: eliminate redundant decode round-trips during render and export
- ComfyUI Bridge: active-layer input now includes transforms, masks, and adjustments
- ComfyUI Bridge: sync workflow parameters directly from a live ComfyUI instance — types, ranges, and dropdown options are now auto-detected
- ComfyUI Bridge: settings panel split into dedicated Environments and Workflows tabs
- Tab Dock: Metrics HUD can now be toggled on/off in settings

---

## v1.0.0-beta.30

- Unify clip selection internal representation — all tool types (rect/ellipse/lasso/wand) now use a single polygon format, enabling consistent shape recognition and anti-alias routing across the entire pipeline
- Improve layer merge and export: color layers render natively without pre-rasterization; layer adjustments are now applied in 16-bit precision during high-res export
- Drawer auto-reveal: add `'restore'` mode — drawers that were closed before auto-reveal will close again when the trigger condition clears

---

## v1.0.0-beta.29

- Improve "Refocus Selection" in Layers Drawer to correctly restore irregular selections (lasso, wand, SAM) and switch back to the original clip tool
- Fix irregular selections (lasso, wand) not respecting the anti-alias setting when used for color fill or export crop
- Fix "Select from Alpha" not switching the active clip tool to wand after producing a polygon selection
- Fix Turbopack build warnings caused by over-broad Node File Tracing in plugin API routes

---

## v1.0.0-beta.28

- Add **ComfyUI Bridge** drawer — connect to ComfyUI, manage and run workflows with real-time progress, browse generation history
- Fix exported images missing text and solid-color fill layers
- Support color-fill into irregular selections (lasso, wand)
- New shared widgets: FancyGroup, ComfyNumberInput, StatusBanner
- Refresh AI drawer icons and simplify AIBridgeDrawer UI

---

## v1.0.0-beta.27

- Decompose monolithic AIToolsDrawer into feature-based sub-modules with per-feature panel, commands, protocols, hooks, settings, worker, and client
- Extract shared model infrastructure (ModelCard, ModelSettingsShell, ModelDownloader, download utilities, useModelManager)

---

## v1.0.0-beta.26

- Add AI Segmentation (SAM) clip tool with point/box prompts, dedicated Web Worker, and unified model download & cache service layer
- Improve selection move-delta label: directional arrows (→←↑↓) with absolute values, visible throughout drag
- Enhance FileLoader overlay UI and refactor widget system (remove legacy components)
- Extend gen-plugin-types auto-generation to cover all plugin command declarations

---

## v1.0.0-beta.25

- Fix peel interaction losing layer adjustment effects on fragments and double-applying on merge
- Add edge snapping for resize handles — dragged edges snap to canvas/layer boundaries, with scope toggle in SmartGuides settings
- Show real-time move-delta label (Δ x, y) when dragging clip selections
- Refactor clip selection move to support smart guide alignment and pixel-accurate snapping
- Fix peel stamp (CMD+Alt drag) losing host pixels on repeated stamp operations
- Fix clear selection discarding peeled pixels instead of merging them back
- Refactor ClipOverlay interactions into modular tool subdirectories (regular, lasso, wand)
- Fix OptionBar z-index occlusion by DrawerBar

---

## v1.0.0-beta.24

- Unified source-bitmap cache across the editor, halving peak memory usage during heavy edits
- Bounded filter cache memory to prevent excessive retention on multi-layer 4K workflows
- Extracted shared `NumberField` component for consistent numeric input across panels
- Per-tile filter caching for large images (8K/16K) to eliminate flashing during adjustments
- Fixed Curves/Levels/Mixer having no visible effect during slider interaction (Fast-Track preview)
- Fixed preview artifacts: blank frame on mouse release, incorrect bounds on downsampled layers
- Renamed Color Grading drawer to Adjustment drawer (Photoshop-standard terminology)
- Added reusable `FancySlider` widget with custom house-shaped thumb shared across panels

---

## v1.0.0-beta.23

- Introduce the new **Color Grading** drawer that unifies Basic (Brightness / Contrast / Saturation / Hue / Blur), Curves, Levels, and Channel Mixer under a single entry, replacing the standalone Adjustment drawer and shrinking the sidebar from 7 to 6 icons
- Deliver real-time preview for Curves, Levels, and Channel Mixer — the canvas now updates smoothly as you drag any slider, without flashing back to the original image between ticks
- Support multi-page TIFF import with options to load pages as separate layers, independent animation frames, or first page only
- Add JPEG-in-TIFF compression on export with an interactive quality slider and advanced settings (Predictor, Byte Order, BigTIFF, custom tile sizes)
- Enable 16-bit multi-layer composite export end-to-end, with automatic 8-bit fallback when unsupported
- Prevent tiling seam artifacts for layers using non-default blend modes by isolating them into an offscreen composition pass

---

## v1.0.0-beta.22

- Implement Layer Blend Modes (Multiply, Screen, Overlay, etc.) and Opacity/Fill settings, including integrated UI controls in Layers Drawer and rendering pipeline updates
- Fix AnimationDrawer loop playback reset race condition by implementing render-phase sequence transitions and auto-pausing on active modal confirm/choice dialogs
- Implement 16-bit High Fidelity Exporter using WASM Libvips, supporting high-depth TIFF/PNG export from original source bytes, compression options, and export controls

---

## v1.0.0-beta.21

- Introduce unified `FileService` module to handle image decoding, encoding, and metadata management, replacing legacy format-specific helpers
- Add native TIFF format support (import/export) via `wasm-vips` client-side Web Worker, including None, LZW, and ZIP compression options
- Add native multi-frame GIF decoding and encoding support via `gifuct-js` and `gifenc` libraries
- Implement an Animation Drawer plugin (`drawers.animation`) providing animation playback controls, looping, frame rate overrides, and export capabilities (GIF/APNG)
- Add dedicated GIF Revert Path in the `Revert to Original` command to re-decode the original GIF from the asset store and rebuild all layers in-place
- Add a master expand/collapse toggle for all host layers in the Layers Drawer panel

---

## v1.0.0-beta.20

- Refactor global history into independent, per-frame undo/redo stacks (`state.history.byFrameId`) to isolate history state and prevent viewport jumps
- Implement continuous stamp copying with 0ms temporary layer (`role: 'frag'`) optimistic updates and offscreen Web Worker compositing
- Add Web Worker-driven selection operations (inversion, alpha-channel extraction, and polygon offset) with dedicated Option Bar controls
- Implement dual-path marching ants (black base path + animated white/red foreground path) to guarantee selection visibility against any background

---

## v1.0.0-beta.19

- Add DPI / resolution system: per-frame DPI, EXIF extraction on import, DPI preset dropdown with print-size display and resample toggle in Image Info panel
- Add EPS format import via Ghostscript WASM rasterization with user-selectable DPI dialog
- Enhance SVG import with user-selectable rasterization DPI and pixel-dimension preview

---

## v1.0.0-beta.18

- Lock background layer and branch base layer by default during frame/layer creation (Photoshop parity)
- Redesign Clip Mode navigation: Space key toggles clip mode (enter/exit), while Tab and Shift+Tab handle forward/backward tool cycling
- Eliminate opacity transitions on the Brush overlay badge to prevent a transient "+" symbol flash during mode switches
- Improve responsiveness of `FancyConfirm` dialogs by increasing max-width and enabling multi-line wrapping with auto word breaking to prevent truncation issues

---

## v1.0.0-beta.17

- Implement bitmap mask editing mode with integrated eraser/restore sub-modes (Tab key toggle) and active tool linkage in `LayerDrawer` and `CraftDrawer`
- Add visual mask focus isolation overlay showing masked (hidden) areas with a semi-transparent green tint
- Support OffscreenCanvas compositing and asset registration for irregular mask cutouts/drilled selection deletion
- Support rasterizing irregular selections (lasso, wand, AI) to alpha-channel mask PNG assets with optional edge feathering
- Fix subpixel anti-aliasing seam gaps in `cutToLayer` by calculating dynamic logical shrink based on rendering scale
- Enhance `ActionDropdown` with option dividers, improved viewport positioning relative to window scroll, and updated click event triggers

---

## v1.0.0-beta.16

- Add config-driven filtering for `SmartGuides` snapping targets and exclude layer types in a new settings panel
- Implement `useVolatileInteraction` hook for high-frequency interaction subscriptions to prevent unnecessary global React renders
- Optimize `DrawerBar` layout transitions: support double-click to isolate panels, smooth drag-and-drop animations, and styled side-dock/collapse buttons
- Refactor `AiGenerationPanel` in `ImageInfoDrawer` using CSS theme variables and a cleaner two-column details layout
- Improve authentication dialog mounting by portal-rendering the `LoginModal` to the document body to resolve z-index bugs

---

## v1.0.0-beta.15

- Add dynamic `FontService` supporting IndexedDB local caching, Google Fonts discovery, and local font access
- Add `FontPicker` widget to the text craft panel with fallback alignment to closest available weights
- Implement resolution-adaptive default text sizes and dynamic size slider limits based on canvas dimensions
- Scale text resize handles counter-proportionally to canvas zoom to keep their screen size constant (8px)
- Add custom canvas pixel `ColorSampler` with precision crosshairs and a magnifier grid overlay (shortcut 'I')
- Refactor inline text editing into a session-driven pattern (create/modify)
- Fix paint brush bake command not updating `cx`/`cy`/`visibleShape`, causing bounding box to stay stale on subsequent strokes

---

## v1.0.0-beta.14

- Add declarative drawer auto-reveal/auto-collapse system driven by editor state transitions (e.g., active tools, layer counts)
- Resolve TypeScript type resolution issues by introducing `gen-plugin-types` script to auto-generate `commands.d.ts` declarations for all plugins
- Refactor cross-plugin constants into namespace-grouped typed API schemas to enhance auto-completion and type safety

---

## v1.0.0-beta.13

- Add selection feather (0–250px edge softening) for masks, drill, layer-via-copy/cut operations
- Add camera RAW format support (CR2, CR3, NEF, ARW, DNG, etc. 1200+ formats) via libraw-wasm client-side decoding
- Improve magic wand selection quality: 4-neighbor BFS to prevent diagonal leakage, morphological closing to fill holes, connected-component filtering, Chaikin curve smoothing
- Reorganize sidebar drawer layout (left/right split), improve AI Bridge drawer UX, add hover glow on drawer bar items

---

## v1.0.0-beta.12

- Add AI background removal plugin (BgRemovalDrawer) with RMBG 1.4 and InSPyReNet models, custom HuggingFace model support, fully client-side inference (WebGPU → WASM fallback)
- Add application-level memory tracker (ResourceTracker) with per-category allocation stats and top-N large object visibility
- Redesign DebugInfoPanel with real-time FPS counter, JS heap metrics, and ResourceTracker integration
- Enhance LayoutInfoPanel and StorageInfoPanel with richer diagnostics
- Refine ClipOverlay interactions and ClipOptions commands

---

## v1.0.0-beta.11

- Add Onboarding plugin with spotlight bubbles and everyday tips guidance system
- Smart paste workflow: auto-create frame when pasting with no canvas, show choice dialog (New Layer / New Frame) when pasting with active frame
- Redesign landing page with animated orbs, mesh grid, and fluid blob accents (pure CSS GPU animations)
- Fix AI Bridge streaming error when calling gpt-image models via litellm gateway

---

## v1.0.0-beta.10

- Add custom cursors for clip tools (rect, ellipse, lasso, wand — each with crosshair + tool badge)
- Implement useClipCursor hook to auto-apply cursor override when clip mode is active
- Add dedicated TOOLTIP z-index (10100) to ensure tooltips always float above popovers
- Add tool identity badge to brush cursor (droplet for brush, × for eraser)
- Add anti-alias (AA) support for lasso and wand tools
- Decouple clip bake from Esc key, rebind to Enter

---

## v1.0.0-beta.9

- Migrate clip tool to per-frame model with independent imageCropBox / irregularCropBoxes per frame
- Simplify core type system (actions, primitives, models, state)
- Consolidate geometry operators (polygon, transform)
- Simplify reducer and useEditorStore with per-frame data flow
- Fix imageCropBox reset on frame create/resize
- Simplify camera init with layout-aware centering

---

## v1.0.0-beta.8

- Clip Polygon Overlay interaction
- Polygon / Lasso crop visualization overlay

---

## v1.0.0-beta.7

- Pinned ToolMenu layout as an icon-only dock with tooltips
- Adjust ToolMenu width to 280px
- Fix viewport camera centering skew when tool menu is pinned

---

## v1.0.0-beta.6

- Preparatory version bump (baseline before workspace layout refactor)

---

## v1.0.0-beta.5

- GIF and BMP format detection support
- HUD notification system (actions.notifyHUD)
- Refactor brush opacity/hardness keyboard shortcuts
- Snap brush size adjustments to multiples of 5

---

## v1.0.0-beta.4

- Optimize ImageInfoDrawer and widget layouts

---

## v1.0.0-beta.3

- SSO cross-site login sync with optimized auth flow UI
- Fix OAuth popup centering relative to browser window

---

## v1.0.0-beta.2

- Fix cloud save/open asset extraction bug

---

## v1.0.0-beta.1

- Editor core architecture (layer system, rendering pipeline, state management)
- Plugin system (base plugin: brush, text, crop, eraser, shapes, etc.)
- Tiled rendering engine with viewport interaction
- Local storage (IndexedDB + localForage)
- File format support: JPEG, PNG, WebP, AVIF, HEIC, PSD, SVG
