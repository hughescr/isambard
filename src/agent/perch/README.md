# Perch Time System

Autonomous exploration time for the agent - scheduled opportunities for self-directed activity without user requests.

## Overview

**Perch Time** is inspired by Strix's Daily Rhythm system. It provides scheduled windows where the agent can:
- Explore memories and identify patterns
- Follow up on open threads or tasks
- Research topics of interest
- Prepare digests or summaries
- Produce at least one artifact per session (note, task, bookmark, email, conversation)

### Philosophy: Active Exploration, Not Rest

Perch time is **not** for rest, recovery, or passive observation. Each invocation has identical computational capacity — there is no fatigue. The agent has complete latitude to:
- Use any available tools (memory, web search, etc.)
- Do internal work (memory review, research, reflection) rather than user-visible output
- Follow curiosity without forcing conclusions

Each session should produce at least one tangible artifact. Time-specific hints are **advisory, not requirements**. The agent decides what's valuable. This text reaches the agent through `PERCH_ROLE_PROMPT` (`src/agent/prompts/system-prompt.ts`).

## Time Schedule (Pacific Time)

The table `SLOT_CONFIGS` in `src/config/perch-slots.ts` holds the name, title, hours, level and hint of each slot. The lookup by hour, the label in the slot envelope, the idle signals and the `PERCH_TEST_MODE_FORCE_SLOT` setting all read it.

| Slot | Hours | Suggestion Level | Purpose |
|------|-------|------------------|---------|
| **pre-dawn** | 5am-7am | Strongly suggestive | Digest prep for Craig's wake-up |
| **mid-morning** | 9am-11am | Moderate | Follow up on tasks/threads |
| **wikipedia** | 12pm-2pm | Moderate | Wikipedia exploration |
| **afternoon** | 2pm-4pm | Open | Exploration, research |
| **evening** | 6pm-8pm | Light touch | Light exploration |
| **late-night** | 11pm-2am | Moderate | Deep research, prep |
| **unscheduled** | Other hours | None | No hint |

## How It Works

1. **Trigger** (`scheduler.ts`): one trigger in every clock hour, at a minute that is a hash of the hour. The minute looks random, but a restart keeps it, and a change of the local clock neither skips nor repeats a trigger.
2. **Decision** (`perch-driver.ts`): the driver alone decides whether a slot may run.
   - Perch is paused (daily cost ceiling or quota window): the trigger is refused.
   - A slot is already submitted: a single `pending` flag is set. When that slot ends, the driver starts one slot for whatever the hour is *then*. The agent should know what time it is, not what time it was.
   - Otherwise the driver submits the slot envelope to the perch conductor at `priority: 'normal'`.
3. **Waiting**: the conductor runs one turn at a time, so a slot can wait behind a perch-channel message. At the moment when its turn would start, the conductor asks the submission's `canStart`: a slot does not start while perch is paused, once its window has closed, or after the driver has stopped.
4. **Time limit**: each slot has its own abort signal. It fires at `trigger + slotWindowMinutes + interruptGraceMinutes`. A slot that still waits is withdrawn, a running one is interrupted, and no other turn is touched. A pause does not stop a running slot.

The first line of the envelope names the slot's end (`ends HH:mm`). There is no other warning: a turn cannot start inside another, so a separate one would arrive too early or too late.

## Perch-Channel Messages During a Slot

`handlers.ts` submits a message in the perch-time channel straight to the same perch conductor
(`submitPerchChannelMessage`) as a `discord`-kind envelope at `priority: 'normal'`. It waits behind
the running slot, and its own turn answers it. It does not pause or extend the slot.

## Configuration

`perchConfigSchema` (`src/config/schemas.ts`) holds the settings and their defaults. Set these in the
environment of the shell that runs `bun run start`:

| Variable | Default | Meaning |
|---|---|---|
| `PERCH_ENABLED` | `true` | Turns perch on or off |
| `PERCH_INTERRUPT_GRACE_MINUTES` | `2` | Time after a slot's end before it is stopped |
| `PERCH_TEST_MODE_TRIGGER_ON_STARTUP` | `false` | Test mode: one trigger, a second after the start, and no hourly triggers |
| `PERCH_TEST_MODE_FORCE_SLOT` | `pre-dawn` | The slot of that trigger: any slot of the table |

A pause also holds back the trigger of the test mode.

## Integration Points

- **`setup/perch-setup.ts`** builds the driver and the scheduler, and delivers a slot's reply to the perch-time channel. `bot.ts` calls it once the perch session is open, and stops both at shutdown.
- **`src/app/sessions.ts`** supplies the slot hooks: a reopen for a new identity waits for the end of the slot.
- **`presence/manager.ts`** shows the owl while a perch turn is active on the perch ledger.

## Files

- **`types.ts`**: `PerchSlot` and `PerchConfig`
- **`schedule.ts`**: `getSlotForHour()`, `getNextSlot()`, `getSlotConfig()` and `formatSlotName()` over the slot table
- **`envelope.ts`**: builds the slot envelope
- **`perch-driver.ts`**: decides when a slot may run, submits it and limits its time
- **`scheduler.ts`**: the hourly trigger and the start-up test mode
- **`index.ts`**: public API exports
