# Timing data (Study 1 panel) — `timing-1`

All clock times are UTC ISO 8601 (`2026-12-12T06:11:00.830Z`) from the participant's browser clock.
All durations are integer milliseconds (`_ms`) from the browser's monotonic clock (`performance.now()`),
so they are not affected by clock changes. Responses collected before `timing-1` have none of the fields marked *new*.

## Per checkpoint: `__js_cp1` … `__js_cp3` → `metrics`

| Field | Meaning |
|---|---|
| `timing_schema_version` | *new* — `timing-1` |
| `opened_at` | The robot stopped at this checkpoint (the panel received it). |
| `next_clicked_at` | *new* — Start / Next pressed; the instruction popup opens. |
| `editing_started_at` | Instruction dismissed; prediction editing starts (= `t0`). |
| `submitted_at` | *new* — "Yes, submit" pressed. |
| `instructions_ms` | `next_clicked_at` → `editing_started_at`. |
| `response_time_ms` (= `total_ms`) | `editing_started_at` → `submitted_at`. |
| `checkpoint_total_ms` | `instructions_ms + response_time_ms`. |
| `first_drag_ms`, `first_edit_ms` | `t0` → first drag / first change of the prediction. |
| `writing_wall_ms`, `writing_visible_ms` | Editing time; the latter only while the tab was visible. |
| `card_times[]` | *new* — one entry per submitted card, same order as `response`: `slot`, `added_ms`, `last_edit_ms` (ms after `t0`), `origin` (`added` = made with + Add step here; `restored` = brought back from an earlier prediction). Undo/redo restores a card's stamps with the card. |
| `tutorial` | *new* — `{started_at, ended_at, duration_ms, skipped, tutorial_kind}` or `null` (no practice in this browser, or storage blocked). Same object in every checkpoint. |

## Tutorial (practice)

- `started_at`: the first practice popup appears (a reload during the practice keeps the first value).
- `ended_at`: "I am ready — start experiment" after the practice, or **Skip tutorial**.
- Kept in the panel's browser storage under `hri-tutorial-times:<pid>` because the practice reloads into the main study.

## Whole run: `__js_run_log` → `panel_timing`

| Field | Meaning |
|---|---|
| `run_completed_at` | *new* — the panel received Unity's run-complete message. |

Qualtrics adds `StartDate`, `EndDate`, `Duration (in seconds)` and `RecordedDate` for the whole survey.
