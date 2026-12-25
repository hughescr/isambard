/** The Discord channels that Izzy knows: their settings, names and roles, and where a response goes. */

// Errors
export {
    WellKnownChannelNotFoundError
} from '@/errors';

// Backend
export { ChannelRegistryBackend } from './backend';

// Manager
export { ChannelRegistryManager } from './manager';

// DM tracker
export { DMTracker } from './dm-tracker';

// Response router
export { ResponseRouter, type EnvelopeDeliveryTarget } from './response-router';
export type { EnvelopeRoutingResult, RoutingResult } from './response-router';

// Discovery
export { discoverAllChannels, setupChannelEventHandlers } from './discovery';
