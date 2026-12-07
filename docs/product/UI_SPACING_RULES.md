# UI spacing and alignment rules

Use these rules when adding or adjusting Oppserve controls, action rows, cards, and compact panels.

## Rules

1. **Use a small, repeatable spacing scale.** Prefer 4, 8, 12, 16, 24, and 32 px. Use 4 px for fine adjustments and 8 px multiples for larger separation; avoid one-off values without a visible reason.
2. **Keep related actions together.** Put actions on one horizontal row when they fit. Use an 8–12 px gap, align them to the same center line, and wrap only when the available width requires it.
3. **Keep the container proportional to its contents.** A compact action strip usually needs 8–12 px of vertical padding. Do not add generous panel padding around buttons that already have their own padding.
4. **Make controls consistent and easy to hit.** Keep buttons in a group the same height and preserve a 44 px minimum hit area. Avoid making a button look larger just because it has a stronger color.
5. **Use short, verb-first action labels.** Prefer “Edit” or “Publish” over descriptions of the destination. Use one clear primary action and quieter styling for secondary actions.
6. **Decorate only the text that is a link or action label.** Keep adjacent arrows and icons outside the underline and aligned with the label.
7. **Check the layout at wide and narrow widths.** At narrow widths, remove surplus container padding before stacking controls; keep short action buttons side by side when they still fit.
8. **Keep controls reachable in long open sections.** Pin an expanded section heading below the workspace and editor toolbars so its collapse control stays visible while the section content scrolls; give it an opaque background so text does not show through.
9. **Use one consistent chevron for disclosure controls.** Draw it as a small SVG or CSS chevron with a 2 px stroke; point it down when closed and up when open. Do not use text glyphs such as `^` or `⌄`. Keep 12 px between the action label and chevron, align both on the same center line, and use 16 px side insets so the control feels balanced and remains easy to hit.
10. **Separate consecutive sections clearly.** When a padded card or section ends and another section heading follows, add at least 24 px of outer separation beyond the previous section's internal padding. Keep this gap on the spacing scale so the next heading reads as a new section instead of part of the preceding card.

## Basis

- The [U.S. Web Design System spacing units](https://designsystem.digital.gov/design-tokens/spacing-units/) use a consistent spacing scale centered on 8 px with smaller increments for detail work.
- [Carbon Design System spacing](https://www.carbondesignsystem.com/building-blocks/foundations/spacing/overview) combines 2, 4, and 8 px increments for component and layout relationships.
- [Apple Human Interface Guidelines for buttons](https://developer.apple.com/design/human-interface-guidelines/buttons) recommend at least a 44 × 44 pt hit region and enough surrounding space to distinguish controls.
- The [USWDS button guidance](https://designsystem.digital.gov/components/buttons/) recommends short, sentence-case, verb-first labels and reserving prominent styles for important actions.

These sources inform the scale and interaction guidance; the exact spacing values above are Oppserve’s implementation defaults, not requirements imposed by those systems.
