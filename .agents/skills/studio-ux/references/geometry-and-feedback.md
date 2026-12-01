# Geometry and feedback

Decisions for component shape and for how the studio reports what happens. Loaded from [studio-ux](../SKILL.md).

## Component geometry

Choose the component's role and size variant, then its relation to its container. Compare height, radius, curve, inset and material together; equal radii alone do not make a coherent set, and wrapping alone does not justify larger radii. The [radius standard](../../../../docs/ui-radius.md#radius-scale) owns values and exceptions.

- **Inset:** coordinate inner and outer curves. Radius subtraction is exact only for concentric circular arcs; for superellipses it is a nominal rule, so look at the diagonal whitespace as well as the side gaps.
- **Flush or adjoining:** the enclosure owns the exposed corners; inner joins stay square. Hover fills follow that contour without clipping menus or focus.
- **Independent child card or group:** its own role and size tier, not the dialog radius.
- **Circles and capsules** keep their shape, avatar container and image included; ordinary controls use the shared curve.

Keep fills, strokes and overlays stable across hover, pressed, selected, loading and disabled. Reuse the [card and elevation materials](../../../../docs/ui-radius.md#settings-cards): shadows already carry neutral hairlines, so keep semantic state-coloured borders without doubling neutral edges. Compare related controls at actual size, in the affected themes and states and with long labels and narrow layouts; static checks reject unsupported declarations, and only a rendered comparison judges fit. [Geometry cases](../../../../docs/ui-design-review-cases.md#geometry) help with doubt.

## Interaction and feedback

Follow [error-handling](../../error-handling/SKILL.md#localized-actionable-visible-reports). Choose feedback by how long the message lives:

- Transient success or failure uses the app-wide Toast, owned by a host that survives the reporting panel (a `shell.overlay` entry, for example). A deletion may close its source panel, and a Toast owned by that panel would vanish with it. Never toast a pending state.
- A failed operation keeps the data visible; a failed deletion keeps the row.
- A failure the surface owns (a failed query with Retry, field validation) uses an in-place notice, compact beside populated content; only an empty panel centres a full error state.
- Errors are short and plain, one sentence where possible, with no internal jargon except a needed diagnostic code. Reserve space or overlay notices so neighbours do not shift.
- Lists load as skeletons; other page-level loads centre a bare spinner. One loading treatment per page, concurrent regions included.
- Every menu, popover and tooltip closes on an outside click (and Escape when focusable), fits the viewport with an edge margin and escapes ancestor clipping, using a portal to `body` when needed. Flip only into a side that fits; never oscillate when neither does.
- Use the shared scrollbar styles with a small inset; bars stay inside rounded containers without clipping.
- New headers and pages account for macOS and Windows window chrome. Menu, Modal and overlay primitives consume `--dsh-frame-top-clearance`; fix a local macOS inset with a scoped `[data-platform='darwin']` override and a stylesheet assertion, not by changing the global variable.
