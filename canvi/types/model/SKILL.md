# 3D Builds

Start with `canvi new model --title "Footbridge"`. For an existing build, read
`canvi get ID` and its project files first. Write plain data under `project/`.
Publish a folder containing that directory with `canvi publish FOLDER --id ID`.

`project/model.json` describes the assembly in build order. For example,

```json
{
  "unit": "m",
  "tools": ["Scale ruler"],
  "before": ["Confirm the drawing scale."],
  "parts": [
    {"name":"Deck","file":"deck.stl","material":"Timber","color":"#c08a56","make":["Review the deck outline."],"step":"Place the deck in the model."},
    {"name":"Rails","file":"rails.stl","material":"Steel","step":"Align the rails with the deck."}
  ],
  "supplies": [{"name":"Mounting bracket","qty":4,"material":"Steel"}],
  "views": [{"kind":"wind","name":"Estimate wind"},{"kind":"response","name":"Frequency response"}],
  "setting": [{"name":"River","file":"river.stl","color":"#517e99"}]
}
```

- Supply a binary or ASCII STL for each part in assembled coordinates, Z up.
  A file name starts with a letter or digit and uses letters, digits, spaces,
  dots, underscores and hyphens. Use unique names. Up to 48 meshes, 16 MiB
  each and 24 MiB together. Coordinates default to mm. Set `unit` to `m`
  for meters. A part can override the project unit. Downloads keep source units.
- Select a part and choose **Edit by hand**. Drag an arrow to move it or
  a round handle to turn it. Enter exact values in the toolbar. Drag the
  background to orbit. Done saves a version. Cancel discards the preview.
  Keep each part's optional `"placement":{"moveMM":[0,0,12],"rotateDeg":[0,0,90]}`
  when revising the build. Rotate about the original bounding box center
  around fixed X, then Y, then Z. Translate along those axes in millimeters
  even in meter projects. The assembly, 3MF and guide use this placement.
  Individual files, machine dimensions and beam axes stay in source coordinates.
- Choose **Draw** to sketch on the XY floor, even in an empty build. Drag
  opposite corners for a box, center to rim for a cylinder, or the centerline
  for a square bar. Adjust dimensions before adding the new STL. Use
  **Measure** to drag between visible surfaces or points on the floor.
  The ruler estimates distance from the rendered mesh at screen resolution.
- Give every required piece a name, material, quantity (`qty`, default 1)
  and a concrete `step` describing how to make or fit it. Include purchased
  items, fasteners, tools and consumables without meshes in `supplies`.
  Identify unknowns. Do not guess weights (`grams` per piece), strength,
  print settings or missing hardware. Review the guide for missing items.
- Use `setting` for optional surroundings visible only in Try it. Mark a light
  source with `"light":true`. The illumination and assembly sequence are previews.
  For a moving object add a `path` of 2 to 256 XYZ offsets to its setting
  entry, for example `"path":[[-4,0,0],[0,0,0.2],[4,0,0]]`. Offsets are in
  project units. Playback interpolates them over 12 seconds.
- Supply `tools`, `before`, per-part `make` and final `finish` as lists of up
  to 64 instructions each. Include requirements and cautions in their steps.
  Add `note` to a supply for purchasing detail. With no meshes, use
  `"parts":[]` and fill in the preparation and finish steps. A part can
  include `"cad":"deck.step"` for an original STEP download alongside its
  make steps. Place the file in `project/`. It counts toward the 24 MiB total.
- Stress test isolates one straight, uniform beam. Check its span along the
  longest coordinate or supply a part `axis` such as `[1,1,0]` for a diagonal.
  End A is the minimum projection. Placement and camera changes leave the
  span and local bending plane unchanged. The arrows identify load stations.
  The separate deflection plot leaves the actual mesh intact.

  A part may include this illustrative `study`. Use sourced properties for
  the bending direction and document them in the part note. A trial in the
  viewer is temporary. Publish a revised study to retain it in history.

  ```json
  {"support":"simple","loads":[{"name":"Cart","force":120,"at":0.35},
    {"name":"Self-weight","force":40,"at":"uniform"}],
    "modulus":5000,"youngGPa":70,"inertia":150000,
    "strength":130,"required":2,"limit":3}
  ```

  Use 1 to 12 positive, parallel transverse loads in N with names up to 40
  characters. Give a fraction from A (0 to 1) or `"uniform"` for total N
  spread over the full span. The default is a 100 N midpoint example.
  Use `"simple"` for pin and roller or `"clamp"` for fixed A and free B.
  Supply Z (`modulus`, mm³) for bending stress, E (`youngGPa`, GPa) and
  I (`inertia`, mm⁴) for displacement. Optional targets use `strength` in
  MPa, a `required` strength/stress factor and `limit` in mm.

  Run `require('./beam.js')(spanMM, study, scale)` in Node for the same
  samples and peaks. Scale defaults to 1. Invalid inputs return undefined.
  The load multiplier uses the first target reached among complete inputs.
  This linear static Euler-Bernoulli estimate omits weight unless supplied,
  shear deformation, local geometry, joints, torsion and buckling. It cannot
  verify a structure. Check the assumptions and compare with measurements.

Keep questions and reviews read-only. Wait for permission before publishing
changes or sharing progress. For approved edits, report real milestones,
changing the file name to focus Follow on the part being worked on. Progress
is visible to everyone with access. Clear it when finished or interrupted.

```
canvi doc set ID build/progress '{"text":"Shaping the rails","file":"rails.stl"}'
canvi publish FOLDER --id ID --msg "Add the rails"
canvi doc rm ID build/progress
```

## Breadboard

Choose **Breadboard** in any build. Tap a hole to trace everything wired to
it. **Try example** starts a five-step walkthrough on an empty board. Choose
**Done** for the whole layout, then **Save** to make a version or **Discard**
to return to the saved board. **Steps** replays placements in order. To add
a jumper, resistor or LED, choose the tool and tap two unused holes. **Undo**
cancels a pending lead or removes the last placement.

Use **Top** for precise placement. In **3D**, drag to rotate the board and
see where leads enter it. **Inside** reveals the contact strips. Tap the
active view again to reset its angle. Zoom in on a selected hole and drag
to pan. Switching views preserves the layout and the current step.

Keep the optional `breadboard` array in `project/model.json` when revising a
build. A board needs no meshes. Here is a complete example.

```json
{"parts":[],"breadboard":[
  {"kind":"jumper","from":"E4","to":"F4"},
  {"kind":"jumper","from":"T+4","to":"A4"},
  {"kind":"resistor","from":"H4","to":"H10"},
  {"kind":"led","from":"F10","to":"F13"},
  {"kind":"jumper","from":"J13","to":"B-13"}
]}
```

Use columns 1 through 16. In each column, A through E share one strip and
F through J share another across the center gap. The four rails are `T+`,
`T-`, `B+` and `B-` for top and bottom. Each has separate sections 1 through
8 and 9 through 16. Use each hole once. Only jumpers join strips. The LED
anode goes in `from` and the cathode in `to`. This diagram traces connections
only. It does not simulate power or verify a circuit. Real boards can differ.

## Files and estimates

An editor can import STL, OBJ or core 3MF in the browser. Select the units
of STL and OBJ before import. One OBJ becomes one part. Use planar convex
faces with up to 64 corners. A 3MF package may use stored or deflated ZIP
entries, one local model, build transforms and local components. Each mesh
placement becomes a part. Remove nonprintable build items before import.
Imports normalize OBJ and 3MF to STL, using ASCII to retain precision
when a large offset would distort single-precision coordinates.
3MF export writes assembled geometry in mm. It omits the setting, colors,
instructions, slicer options and textures. STEP attachments are downloads
only. The browser limits OBJ and 3MF to 160,000 triangles per file, ZIPs to
256 entries and 32 MiB expanded, and model XML and 3MF exports to 16 MiB.
Per-part ZIPs use the 24 MiB project budget plus notes and directory entries.

Add up to 16 named `views` as the project evolves. The plus menu offers
`wind` (steady drag), `bounce` (undamped natural frequency) and `response`
(steady motion of one linear mode under a sinusoidal load) when declared.
Use measured inputs and document their sources. A simple beam estimate
cannot establish capacity. Have a qualified professional review any real
design before use.

For a reproducible sweep, read the server's built-in function with
`canvi get model physics.js`. After inspecting it, save it as `physics.cjs`
and use Node to compare trial inputs. For example,

```js
const response = require('./physics.cjs')
for (const damping of [0.05, 0.1]) {
  const samples = response(100, 1, damping, 5)
  console.log(damping, samples.reduce((a, b) => a[1] > b[1] ? a : b))
}
```

Use positive stiffness (N/m), effective mass (kg), damping ratio and force
amplitude (N), in that order. The result has 201 frequency (Hz) and amplitude
(m) pairs from zero through twice the natural frequency, or is undefined
for invalid inputs. Compare with the browser CSV and record any discrepancy.

### Workshop limits and variation

Use a named machine or fabrication service and cite the limits you checked.
All workshop dimensions use mm, even on meter-scale models. Omit unknown
capabilities. This example uses fictional measurements.

```json
{
  "machine":{"name":"Demo printer","source":"Sample profile A","volume":[200,200,150],"filament":1.75,"materials":["PLA"]},
  "parts":[{"name":"Case","file":"case.stl","material":"PLA","qty":2,"filament":1.75,"stock":{"amount":14,"unit":"g"}}],
  "fits":[{"name":"Clearance","source":"Sample drawing B","min":0.08,"max":0.12,"terms":[
    {"name":"Bore","nominal":10,"tolerance":0.03},
    {"name":"Shaft","nominal":-9.9,"tolerance":0.01}
  ]}]
}
```

For a PCB, put `"pcb":{"trace":0.15,"gap":0.15,"drill":0.3}` on the
machine for its minima and on the part for the smallest features in the
design. These values come from the author. Canvi compares dimensions and
material names. It does not parse board layouts, slice a model or plan
fixture clearance. For a flat board add `"normal":"Z"` inside the part's
`pcb` object, using the assembly axis perpendicular to the board (X, Y or Z).
When a hand edit tilts the board off-axis, the editor stores the original
mesh axis as `sourceNormal` instead. Use only one of these fields. Without
a normal the fit is unknown. Other parts try all six axis orders.
The fit check rounds mesh extents to seven significant digits in mm.
Allow additional clearance for manufacturing and model precision.
Stock is per piece, including on supplies.

Each fit adds signed nominal dimensions with independent, uniformly
distributed errors bounded by each ± tolerance. Use up to 8 fits with
16 terms each, at most 6 decimal places and magnitudes up to 1,000,000 mm.
Vary all tolerances or one term and download the 4,096 trials. The guide
keeps the original tolerances. To repeat the calculation in Node, inspect
`canvi get model workshop.js`, save it as `workshop.cjs` and call
`require('./workshop.cjs').simulateFit(fit, 1, -1)`. Scale goes from 0
to 2 by 0.01. Use a zero-based term index or -1 for all.

A person can enter their equipment and available materials in **Parts >
My machine**. This prepares a request in Chat. Check the exact variant
against manufacturer documentation, cite the source in the machine profile,
and ask about missing constraints. Compare stock sizes, nozzle or tool limits,
material grades, support clearances and process tolerances where relevant.
List unknowns. Use measured or slicer-reported quantities for consumables.

For a per-part ZIP, put companion file names in `files` on the part, such
as `["board.kicad_pcb","top.gbr","holes.drl"]`. Use at most 32 local files
and the same naming rules as STL. Use Gerber, drill, KiCad, CSV, PDF, SVG
or DXF. The packet includes notes, these files and the original STEP if
present, otherwise the stored STL. Files are passed through without machining
or validation of the design. Review them before fabrication.

To show a scale figure walking through Try it, include an entry in `setting`
like `{"name":"Walker","person":true,"heightMM":1750,"path":[[0,0,0],[3,0,0]]}`.
The path locates the feet in project units. A person is a visual reference
and applies no load.
