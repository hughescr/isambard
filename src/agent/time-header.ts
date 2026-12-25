/**
 * The one place that gives the time header the name "Izzy", which `src/utils/` must not know. Use
 * {@link formatTimeHeader} from here, never `createTimeHeaderFormatter` directly.
 *
 * @module agent/time-header
 */
import { createTimeHeaderFormatter } from '@/utils';

/**
 * Formats a time header with UTC, Izzy's timezone, and optionally the user's timezone. See
 * `createTimeHeaderFormatter`'s doc for the exact shape.
 */
export const formatTimeHeader = createTimeHeaderFormatter({ selfLabel: 'Izzy' });
