# Contact type chip + sheet (v0.2)

Chip on the toast / lead header: **the type's icon only**, 56 × 56 dp, neutral `surface-sunken` fill, 2 px
`border-strong`. No letter: letters collided with the A/B/C rating next to it and differed between EN and DE
phones (a test asserts no type carries a letter). Words appear only inside the sheet and in the a11y
label ("Contact type: Customer. Change"). Icons: person (prospect), briefcase (customer), flag (competitor),
school (applicant), newspaper (press), ⋯ (other). In a toast the chip holds the toast while its sheet is open.

Tap → `TypeSheet` (a `BottomSheet`): six rows, 56 each, icon + word, selected = `brand-subtle` + check.
Haptic `feedback.type`. Non-sales types (`sales: false`) collapse the questionnaire.
