---
name: studio-ux
description: Use when designing, building or reviewing anything a person sees in Delorun's studio or desktop app (layout, icons, loading, notices, themes), before a change reaches `main`; keeps the stock look available and checks the rendered result.
---

# Studio UX

Delorun's studio is upstream's studio, improved where the improvement wins and always reversible. This skill holds the quality bar, the review loop and the decision rules for the pictures a person sees. Alignment, spacing, icons and responsive rules sit in [references/](references/); load only the ones the task needs.

## The quality bar

- Every visible surface, loading states included, looks designed by a professional studio. A skeleton mirrors the real screen's layout and branding; a rectangle per region is not a skeleton.
- A surface is done after it is compared side by side with the screen it stands for, at desktop and phone width, in light and dark, and the comparison would satisfy a design lead.
- Check each layout at 390 px and at 1440 px wide. No large empty bands: key controls, such as code or PIN cells and the controls of single-purpose screens, size relative to their container and fill the available width. [Responsive UI](references/responsive.md) sets the 16 px floor for touch text fields.

## Stock first

- Delorun changes the studio through plugins on upstream's slots, theme layers and registries, never by patching upstream's components for appearance. Every upstream slot stays available.
- The "Stock DSH look" option restores upstream's studio in one step; a Delorun surface that cannot be turned off that way is a defect.
- Every new chat offers upstream's four modes: Standard, PTC, Minimal and Creator. A change to profile rows, presets or the plugin manager checks that the composer's mode menu still lists all four and that each mode's turn shows its tools.
- When reporting a Creator-mode test, name the plugin it built plainly, so the test plugin is not mistaken for the mode.

## Act only for the person

- Never send a message on the person's behalf. A plugin that prepares a prompt writes it into the composer, and the person sends it; a start message is written once, into a chat that has never sent.
- Notices do not interrupt. An update or a status change is a small row with a popover, never a modal; a modal is for a decision the person must make before continuing.
- Choices from a small fixed set are a menu or chips, not a free text box.

## Work in approved steps

Product experience changes in maintainer-approved steps: propose a small step with a sample or screenshot, get it approved, then build the next. Do not build a whole redesign ahead of approval. A new icon glyph needs the maintainer's approval before it lands; a draft stays local.

<a id="required-review-loop"></a>
## UI change workflow

Choose effort by impact and regression risk; an ordinary change does not need a full design audit. Cover visible loading, error, disabled, expanded and focus states.

| Change | Required inspection | Record |
|---|---|---|
| Local copy, icon reuse, colour or spacing | The actual page, the affected neighbours and the relevant states; the applicable tests | A short report of results and gaps |
| Page layout, shared components or global styles | The affected relationships and consumers; each distinct layout, content and state variant in assembled pages | The scope, in a line. Keep the starting version and comparable images when they explain a broad change |
| Explicit comprehensive review | The agreed regions and relevant states; inspected results, defects and uninspected scope kept apart | The [review cookbook](../../../docs/cookbook/reviewing-ui-design.md) gives the coverage record |

<a id="minimum-checks-for-affected-ui"></a>
Minimum checks, even for a small change. Open the actual page and inspect the changed element with its directly affected neighbours; CSS or an isolated component alone is not evidence.

- **Colour or opacity:** light and dark themes, including foreground and background pairs and state combinations.
- **Layout, spacing, typography or sizing:** a constrained container, long or wrapping content, both sides of a changed breakpoint, alignment, clipping and access to actions.
- **Interaction:** the changed path and the focus, disabled, loading, error and expanded states it can affect.
- **Shared components or global styles:** the affected consumers, in distinct assembled layouts; one example does not establish coverage.

If a required scene is unavailable, say what was not checked, why, and how to check it; a labelled fixture is partial evidence, not a pass on the actual page. Passing tests and reading the source do not establish the rendered result. Documentation-only changes and refactors with evidence of unchanged rendering need no new captures; say so. For a before and after, keep the real starting version, uncommitted work included, and never recreate a missing "before" image. Check again before handoff only what is new: cumulative interactions, missing checks and invalidated evidence.

The [client tests](../../../packages/client/AGENTS.md) and the still-picture evidence in [check-in-the-studio](../check-in-the-studio/SKILL.md) apply on top of these levels.

## Choose the rule owner

Do not load every reference by default.

| Decision | Home |
|---|---|
| Shared axes, text starts, centring, tree indentation, icon boxes | [Alignment](references/alignment.md) |
| Semantic groups, inner and outer gaps, rhythm, section separation | [Spacing and grouping](references/spacing.md) |
| Icon choice and artwork, icon buttons, tooltips, informational hover content, labels, focus | [Icons](references/icons.md) |
| Narrow layouts, truncation, touch and hover, mobile tooltips and keyboard | [Responsive UI](references/responsive.md) |
| Colour, typography, tokens and materials | [Visual foundation](#visual-foundation); [web styling](../../../docs/web-styling.md) |
| Geometry, nested contours, state fills | [Geometry and feedback](references/geometry-and-feedback.md#component-geometry); [radius standard](../../../docs/ui-radius.md) |
| Feedback, loading, overlays, scrolling, window chrome | [Geometry and feedback](references/geometry-and-feedback.md#interaction-and-feedback); [error-handling](../error-handling/SKILL.md) owns failure guarantees |
| Copy and locale ownership | [write-docs](../write-docs/SKILL.md), [locale ownership](../../notes/implemented/architecture/2026-08-23-locale-owned-client-ui-copy.md), [primitives catalogue](../../../packages/client/ui-primitives/README.md#component-catalog) |
| Density, hierarchy, combined control states | [Review cases](../../../docs/ui-design-review-cases.md#density), sections 3 to 6 |

## Reuse before adding

Extend existing components, containers and interactions when the capability fits. Register right-sidebar content through a slot in the existing sidebar; do not create another sidebar. Follow [icon reuse](references/icons.md#reuse-existing-icons-first). Before restructuring, read the [client instructions](../../../packages/client/AGENTS.md) and the [client defensive patterns](../../../docs/defensive-patterns/client-components.md).

## Visual foundation

- Reuse tokens, values and complete treatments from the target page or its nearest established sibling before adding a literal; Plugins is the usual full-page reference.
- Delorun CSS uses tokens only: no literal colours, radii or static values, which a check rejects. Reuse upstream's role names (`--dsw-alias-*`) and add a role only when none fits.
- Colours are OKLCH seed values that generate light and dark; the accent is a separate layer of a few tokens over them. Text contrast is at least 4.5:1, which the theme's gate test checks. Check ink and background pairs in both themes, dimmed text especially.
- Feature CSS uses font weight 500 or less; emphasise with size or ink. Use the theme's type roles, then the page's scale; peers share sizes, and 13 px is the established row and detail size.
- Apply [alignment](references/alignment.md) and the [same-foreground rule](references/icons.md#placement-and-use) to icon and text pairs, value chevrons and search prompts.

## Check the rules together

Inspect the composition, then the affected relationships inside and across groups, distant peers and expanded content. Match both endpoints of each axis, and compare complete icon boxes before any optical adjustment. Keep popup and focus visibility, field feedback, narrow-layout actions and drafts intact. Check the theme materials and platform backdrops the change touches. A claim about the full interface covers every region; a fixture or crop shows only what it renders.

## Review by a person

A change with extensive UI changes, or any clearly perceivable change to the studio or an interaction, waits for the maintainer's review of the screens, with the side-by-side comparison attached.
