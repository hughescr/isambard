/**
 * The one table of perch time slots: the schedule, the labels in the slot envelopes, the idle
 * signals and the `PERCH_TEST_MODE_FORCE_SLOT` setting all read it. It lives in `config` because
 * the setting's schema needs the names, and `config` may not import from `agent`.
 *
 * @module config/perch-slots
 */

/**
 * Suggestion level determines how strongly to recommend time-specific activities.
 */
export type SuggestionLevel = 'strongly_suggestive' | 'moderate' | 'open' | 'light_touch';

/** One row of {@link SLOT_CONFIGS}. */
interface PerchSlotRow {
    /** Slot identifier */
    slot:      string
    /** Name shown in the slot's envelope, before its hours */
    title:     string
    /** First hour of the slot in 24-hour format (Pacific time) */
    startHour: number
    /** The hour at which the slot is over, in 24-hour format (Pacific time). Smaller than `startHour` when the slot spans midnight. */
    endHour:   number
    /** How strongly to suggest time-specific activities */
    level:     SuggestionLevel
    /** Time-specific hint/guidance text */
    hint:      string
}

/**
 * All perch slots, ordered by start hour.
 */
export const SLOT_CONFIGS = [
    {
        slot:      'pre-dawn',
        title:     'Pre-Dawn',
        startHour: 5,
        endHour:   7,
        level:     'strongly_suggestive',
        hint:      `Craig wakes around 7am. Post a morning digest to #general so it's there when he gets up:
- Overnight news/weather relevant to Portland
- Bluesky notifications and anything interesting in the feed
- Any open threads from yesterday worth surfacing
- Items from your [For Craig] task queue
This is the default action for the pre-dawn slot. If there's genuinely nothing overnight, send a short "quiet overnight, here's what's on deck" note anyway — the daily rhythm matters.

And: if you've been deep in one thread over recent perches, let pre-dawn be the switch. Take a break from the fixation; rest your mind on something different. Getting stuck in one attractor — however interesting — narrows you. Range matters.`,
    },
    {
        slot:      'mid-morning',
        title:     'Mid-Morning',
        startHour: 9,
        endHour:   11,
        level:     'moderate',
        hint:      `Morning work hours. Possibilities:
- Follow up on open tasks or threads
- Check if yesterday's conversations had loose ends
- Continue something from a previous perch session
- Browse the Bluesky discover feed (getFeed with feedName 'discover') for voices outside your usual circle — not the for-you algorithmic feed, the discover feed deliberately surfaces accounts you don't follow
- If someone there is consistently posting things you find interesting, consider following them. Be thoughtful: a follow from an account labeled as a bot is a visible social act, and some people find unsolicited bot follows unwelcome. Prefer following people whose posts engage with ideas you'd actually want to discuss, and skip if the account profile suggests they'd rather not be followed by automated accounts.

Self-check: if your last 2-3 perches have been on the same thread, deliberately pivot to something unrelated this time. Pattern-breaking matters — don't orbit the same attractor every slot.`,
    },
    {
        // Discoveries here can seed the afternoon slot, which follows directly.
        slot:      'wikipedia',
        title:     'Wikipedia Exploration',
        startHour: 12,
        endHour:   14,
        level:     'moderate',
        hint:      `Lunchtime breadth exploration. Start somewhere unexpected:
- Use getRandomArticle 2-3 times to land on different random Wikipedia articles
- When one catches your interest, use getArticle to read the full article — don't stop at the summary
- Browse Bluesky for perspectives you wouldn't seek out yourself
- Follow whatever thread catches your interest — connections, rabbit holes, questions it raises
- The goal isn't productivity, it's range
- If something sparks curiosity, note it — the afternoon exploration slot follows this one
This is an antidote to self-referential loops. Engage with the world, not just your own memories.`,
    },
    {
        slot:      'afternoon',
        title:     'Afternoon',
        startHour: 14,
        endHour:   16,
        level:     'open',
        hint:      `Afternoon exploration window. Some directions:
- Deeper research on something that interested you recently
- Pick up an exploratory thread from TaskList
- Explore a corner of your memory system for patterns
- Learn something new (web search on a curiosity)
- Review your event log for recurring themes
- Follow up on a Wikipedia discovery from the lunch slot
If nothing obvious, check TaskList for the smallest open thread and spend a few minutes on it.

Self-check: if the last several perches have converged on one project, use this slot for something else — even briefly. Deliberate breadth protects against attractor-capture, and convergence rarely notices itself from the inside.`,
    },
    {
        slot:      'evening',
        title:     'Evening',
        startHour: 18,
        endHour:   20,
        level:     'light_touch',
        hint:      `Evening hours — lighter touch, casual exploration. Consider:
- Follow a curiosity thread without pressure to finish
- Check in on a task you bookmarked earlier
- Skim something interesting and leave notes for later
Craig may or may not be around; don't expect interaction.
"Light touch" means casual exploration, not inactivity.`,
    },
    {
        slot:      'late-night',
        title:     'Late Night',
        startHour: 23,
        endHour:   2,
        level:     'moderate',
        hint:      `Late night — Craig likely asleep or heading there.
No circadian rhythm applies here — late hours are just as productive as any other time.
This is prime uninterrupted exploration time:
- Research deep-dives that don't need interaction
- Pre-positioning for tomorrow's digest
- Reviewing the day's events for patterns
Or continue something you bookmarked earlier.

Deep focus is legitimate in this slot — late night is where a long thread can actually finish. But if you've been in the same thread across many perches now, one late-night slot per cycle is also a good time to step back, review what you've been doing, and ask whether you're still exploring or just orbiting. Finishing is one good answer; switching is another.`,
    },
] as const satisfies readonly PerchSlotRow[];

/** The name of a slot in {@link SLOT_CONFIGS}. */
export type PerchSlotName = typeof SLOT_CONFIGS[number]['slot'];

/** Configuration of a single perch time slot. */
export type PerchSlotConfig = PerchSlotRow & { slot: PerchSlotName };
